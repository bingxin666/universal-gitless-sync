import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { isForegroundApproved } from "../src/engine";
import type { Connection } from "../src/model";
import { sha256Text } from "../src/safety";
import { bindingKeys, ObsidianCredentials, ObsidianState } from "../src/storage";

const connection: Connection = { provider: "github", baseUrl: "https://github.com", repository: "owner/repo",
  branch: "main", prefix: "vault", clientId: "PublicClientId", access: "write" };

function host(): App {
  const storage = new Map<string, string>();
  const credentials = new Map<string, string>();
  return { vault: { configDir: ".obsidian" },
    loadLocalStorage: (name: string) => JSON.parse(storage.get(name) ?? "null") as unknown,
    saveLocalStorage: (name: string, value: unknown) => { storage.set(name, JSON.stringify(value)); },
    secretStorage: {
      getSecret: (id: string) => credentials.get(id) ?? null,
      setSecret: (id: string, value: string) => { credentials.set(id, value); },
    },
  } as unknown as App;
}

function setup() {
  const app = host();
  return () => new ObsidianState(app, connection, "test-binding");
}

describe("first-sync approval", () => {
  it("round-trips approval but keeps the journal key stable across OAuth clients and modes", async () => {
    const open = setup();
    const keys = await bindingKeys(connection);
    await open().save({ version: 1, anchors: [], head: "1".repeat(40), repositoryId: "42", foregroundApproval: keys.auth });
    expect((await open().load()).foregroundApproval).toBe(keys.auth);
    for (const changed of [{ ...connection, clientId: "OtherClientId" }, { ...connection, access: "read" as const }]) {
      const next = await bindingKeys(changed);
      expect(next.state).toBe(keys.state);
      expect(next.auth).not.toBe(keys.auth);
    }
  });

  it("fails closed on malformed or unbound approvals", async () => {
    const open = setup();
    await open().save({ version: 1, anchors: [], head: "1".repeat(40), repositoryId: "42", foregroundApproval: "invalid" });
    await expect(open().load()).rejects.toMatchObject({ code: "local" });
    await open().save({ version: 1, anchors: [], foregroundApproval: "e".repeat(64) });
    await expect(open().load()).rejects.toMatchObject({ code: "local" });
  });
});

describe("GitLab conditional-push upgrade", () => {
  const gitlab: Connection = { ...connection, provider: "gitlab", baseUrl: "https://gitlab.com" };
  const parent = "1".repeat(40);
  const candidate = "2".repeat(40);
  const after = "3".repeat(40);
  const pending = { id: "11111111-2222-4333-8444-555555555555", repositoryId: "42", parent,
    effects: [{ path: "vault/note.md", after }] };
  const state = { version: 1 as const, repositoryId: "42", head: parent, anchors: [["note.md", parent]] as [string, string][] };
  const publication = { mode: "review" as const, oid: candidate, reviewUrl: "https://gitlab.com/owner/repo/-/merge_requests/new" };

  it("requires a new OAuth session and approval without changing the state key", async () => {
    const app = host();
    const oldBinding = [gitlab.provider, gitlab.baseUrl, gitlab.repository.toLowerCase(), gitlab.branch, gitlab.prefix];
    const oldState = await sha256Text(JSON.stringify(oldBinding));
    const oldAuth = await sha256Text(JSON.stringify([...oldBinding, gitlab.clientId, "write"]));
    const credential = (key: string) => new ObsidianCredentials(app, `universal-gitless-sync-${key}`);
    await credential(oldAuth).save({ accessToken: "old-scope-fixture" });
    await new ObsidianState(app, gitlab, oldState).save({ ...state, pending: { ...pending, publication }, foregroundApproval: oldAuth });

    const keys = await bindingKeys(gitlab);
    expect(keys.state).toBe(oldState);
    expect(keys.auth).not.toBe(oldAuth);
    expect(await credential(keys.auth).load()).toBeNull();
    const restored = await new ObsidianState(app, gitlab, keys.state).load();
    expect(restored.anchors).toEqual(state.anchors);
    expect(restored.pending).toMatchObject({ ...pending, publication });
    expect(isForegroundApproved(restored, keys.auth)).toBe(false);

    const read = await bindingKeys({ ...gitlab, access: "read" });
    expect(read).toEqual({ state: oldState, auth: await sha256Text(JSON.stringify([...oldBinding, gitlab.clientId, "read"])) });
    expect((await new ObsidianState(app, { ...gitlab, access: "read" }, read.state).load()).pending).toEqual(restored.pending);
  });

  it("round-trips the exact candidate, including when reopened in read-only mode", async () => {
    const app = host();
    const keys = await bindingKeys(gitlab);
    await new ObsidianState(app, gitlab, keys.state).save({ ...state, pending: { ...pending, expectedOid: candidate } });
    const read = new ObsidianState(app, { ...gitlab, access: "read" }, keys.state);
    expect((await read.load()).pending).toMatchObject({ ...pending, expectedOid: candidate });
  });

  it.each([parent, "0".repeat(40), "a".repeat(64), "invalid-candidate"])("rejects impossible journal candidate %s", async expectedOid => {
    const open = new ObsidianState(host(), gitlab, "fixture-binding");
    await open.save({ ...state, pending: { ...pending, expectedOid } });
    await expect(open.load()).rejects.toMatchObject({ code: "local" });
  });

  it("rejects a candidate that is mixed with a legacy review or a GitHub binding", async () => {
    const review = new ObsidianState(host(), gitlab, "fixture-binding");
    await review.save({ ...state, pending: { ...pending, publication, expectedOid: candidate } });
    await expect(review.load()).rejects.toMatchObject({ code: "local" });
    const open = setup();
    await open().save({ ...state, pending: { ...pending, expectedOid: candidate } });
    await expect(open().load()).rejects.toMatchObject({ code: "local" });
  });
});

describe("persistent initialization state", () => {
  it("retains the empty-repository write intent across reconstruction", async () => {
    const open = setup();
    await open().save({ version: 1, anchors: [], initialization: { repositoryId: "42" } });
    expect((await open().load()).initialization).toEqual({ repositoryId: "42" });
  });

  it("refuses to combine an initialization intent and an existing content baseline", async () => {
    const open = setup();
    await open().save({ version: 1, anchors: [], head: "1".repeat(40), repositoryId: "42", initialization: { repositoryId: "42" } });
    await expect(open().load()).rejects.toMatchObject({ code: "local" });
  });
});