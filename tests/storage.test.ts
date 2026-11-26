import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import type { Connection } from "../src/model";
import { bindingKeys, ObsidianState } from "../src/storage";

const connection: Connection = { provider: "github", baseUrl: "https://github.com", repository: "owner/repo",
  branch: "main", prefix: "vault", clientId: "PublicClientId", access: "write" };

function setup() {
  const storage = new Map<string, string>();
  const app = { vault: { configDir: ".obsidian" },
    loadLocalStorage: (name: string) => JSON.parse(storage.get(name) ?? "null") as unknown,
    saveLocalStorage: (name: string, value: unknown) => { storage.set(name, JSON.stringify(value)); },
  } as unknown as App;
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