import { describe, expect, it } from "vitest";
import type { Connection, HttpRequest, HttpResponse, Transport } from "../src/model";
import { SyncError } from "../src/model";
import { createRepository } from "../src/providers";
import { gitObjectId } from "../src/providers/git-objects";
import { encodeBase64, gitBlobOid, sha1Hex } from "../src/providers/support";
// @ts-expect-error The test runtime provides Node; no Node typings in the plugin target.
import { deflateSync } from "node:zlib";

const utf8 = (text: string) => new TextEncoder().encode(text);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const ref = "refs/heads/main";
const repoPath = "group/sub/notes";
const root = "/lab";
const gitRoot = `${root}/${repoPath}.git`;
const apiRoot = `${root}/api/v4`;
const project = `${apiRoot}/projects/42`;
const token = "device-oauth-test-only";
const txn = "11111111-2222-4333-8444-555555555555";
const connection: Connection = { provider: "gitlab", baseUrl: `https://git.example.test${root}`,
  repository: repoPath, branch: "main", clientId: "PublicClientId", prefix: "vault", access: "write" };

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}
function oidBytes(oid: string): Uint8Array {
  return Uint8Array.from(oid.match(/../g) ?? [], pair => Number.parseInt(pair, 16));
}
function pkt(line: string): Uint8Array {
  const body = utf8(line);
  return concat(utf8((body.length + 4).toString(16).padStart(4, "0")), body);
}
function advertise(service: string, head: string, caps: string): Uint8Array {
  // Real upload-pack starts with HEAD, followed by the target branch.
  const first = service === "git-upload-pack" ? "HEAD" : ref;
  return concat(pkt(`# service=${service}\n`), utf8("0000"), pkt(`${head} ${first}\0${caps}\n`),
    ...(first === ref ? [] : [pkt(`${head} ${ref}\n`)]), utf8("0000"));
}
function treeItem(mode: string, name: string, oid: string): Uint8Array {
  return concat(utf8(`${mode} ${name}\0`), oidBytes(oid));
}
function json(status: number, value: unknown, headers: Record<string, string> = {}): HttpResponse {
  return { status, headers: { "content-type": "application/json", ...headers }, bytes: utf8(JSON.stringify(value)) };
}
function wire(service: string, suffix: string, bytes: Uint8Array): HttpResponse {
  return { status: 200, headers: { "content-type": `application/x-${service}-${suffix}` }, bytes };
}

const original = gitBlobOid(utf8("original\n"));
const executable = gitBlobOid(utf8("#!/bin/sh\n"));
const subtree = gitObjectId("tree", treeItem("100644", "note.md", original));
const baseTree = gitObjectId("tree", concat(treeItem("100755", "run.sh", executable), treeItem("40000", "vault", subtree)));
const commit = utf8(`tree ${baseTree}\nauthor Fixture <test@example.test> 1700000000 +0000\n` +
  "committer Fixture <test@example.test> 1700000000 +0000\n\ninitial\n");
const head = gitObjectId("commit", commit);
const other = "1".repeat(40);
const records = [
  { id: executable, type: "blob", mode: "100755", path: "run.sh" },
  { id: subtree, type: "tree", mode: "040000", path: "vault" },
  { id: original, type: "blob", mode: "100644", path: "vault/note.md" },
];
function baseData(): Uint8Array {
  let n = commit.length >>> 4;
  const header = [(n ? 128 : 0) | 16 | (commit.length & 15)];
  while (n) {
    const next = n & 127;
    n >>>= 7;
    header.push((n ? 128 : 0) | next);
  }
  const pack = concat(utf8("PACK"), new Uint8Array([0, 0, 0, 2, 0, 0, 0, 1]), Uint8Array.from(header),
    new Uint8Array(deflateSync(commit)));
  return concat(utf8("0000"), pkt("NAK\n"), pack, oidBytes(sha1Hex(pack)));
}
function pushResult(status = `ok ${ref}`): HttpResponse {
  return wire("git-receive-pack", "result", concat(pkt("unpack ok\n"), pkt(`${status}\n`), utf8("0000")));
}

class Fixture implements Transport {
  readonly calls: HttpRequest[] = [];
  listing: readonly unknown[] = records;
  visibility = "private";
  repositoryId = 42;
  uploadHead = head;
  receiveHead = head;
  visibleHead = head;
  user: unknown = { name: "测试用户", commit_email: "private@example.test", email: "do-not-use@example.test" };
  onReceiveAdvertisement?: () => void;
  onPush = (_: HttpRequest): HttpResponse => pushResult();

  async send(request: HttpRequest): Promise<HttpResponse> {
    this.calls.push(request);
    const url = new URL(request.url);
    expect(url.origin).toBe("https://git.example.test");
    expect(request.url).not.toContain(token);
    switch (url.pathname) {
      case `${apiRoot}/projects/${encodeURIComponent(repoPath)}`:
        return json(200, { id: this.repositoryId, visibility: this.visibility, path_with_namespace: repoPath,
          web_url: "https://unrelated.example.test/do-not-use", default_branch: "main" });
      case `${project}/repository/branches/main`: return json(200, { commit: { id: this.visibleHead } });
      case `${project}/repository/merge_base`: return json(200, { id: head });
      case `${project}/repository/tree`:
        expect(url.searchParams.get("ref")).toBe(head);
        expect(url.searchParams.get("recursive")).toBe("true");
        return json(200, this.listing, { "x-next-page": "" });
      case `${apiRoot}/user`: return json(200, this.user);
      case `${gitRoot}/info/refs`: {
        const service = url.searchParams.get("service");
        expect(request.method).toBe("GET");
        expect(request.binaryBody).toBeUndefined();
        if (service === "git-upload-pack") return wire(service, "advertisement", advertise(service, this.uploadHead, "shallow filter object-format=sha1"));
        if (service !== "git-receive-pack") throw new Error("Unexpected Git service");
        this.onReceiveAdvertisement?.();
        return wire(service, "advertisement", advertise(service, this.receiveHead, "report-status object-format=sha1"));
      }
      case `${gitRoot}/git-upload-pack`:
        expect(request.method).toBe("POST");
        expect(text(request.binaryBody!)).toContain(`want ${head} shallow filter\n`);
        return wire("git-upload-pack", "result", baseData());
      case `${gitRoot}/git-receive-pack`:
        expect(request.method).toBe("POST");
        expect(request.body).toBeUndefined();
        return this.onPush(request);
      default: throw new Error("An unlisted route was used");
    }
  }
  pushes(): HttpRequest[] { return this.calls.filter(request => new URL(request.url).pathname.endsWith("/git-receive-pack")); }
  repo(overrides: Partial<Connection> = {}) { return createRepository({ ...connection, ...overrides }, this, async () => token); }
}

const addition = { path: "new.md", bytes: utf8("new note\n") };

describe("GitLab OAuth conditional push", () => {
  it("passes one exact candidate to the journal, then sends one binary ref command to the bound instance", async () => {
    const fake = new Fixture();
    const repo = fake.repo();
    expect(repo.mode).toBe("direct");
    const snapshot = await repo.snapshot();
    expect([...snapshot.entries.keys()]).toEqual(["note.md"]);
    let journal: string | undefined;
    let candidateAtSend: string | undefined;
    fake.onPush = () => { candidateAtSend = journal; fake.visibleHead = journal ?? head; return pushResult(); };
    const result = await repo.publish(snapshot, [addition, { path: "note.md", before: snapshot.entries.get("note.md"), bytes: utf8("edited") }],
      txn, oid => { journal = oid; });
    expect(result).toEqual({ mode: "direct", oid: journal });
    expect(candidateAtSend).toMatch(/^[0-9a-f]{40}$/);
    expect(fake.pushes()).toHaveLength(1);
    const request = fake.pushes()[0]!;
    const bytes = request.binaryBody!;
    const length = Number.parseInt(text(bytes.slice(0, 4)), 16);
    expect(text(bytes.slice(4, length))).toBe(`${head} ${candidateAtSend} ${ref}\0 report-status\n`);
    expect(text(bytes.slice(length, length + 8))).toBe("0000PACK");
    expect(request.headers?.authorization).toBe(`Basic ${encodeBase64(utf8(`oauth2:${token}`))}`);
    expect(request.url).toBe(`https://git.example.test${gitRoot}/git-receive-pack`);
    expect(fake.calls.filter(request => request.method === "POST").map(request => new URL(request.url).pathname))
      .toEqual([`${gitRoot}/git-upload-pack`, `${gitRoot}/git-receive-pack`]);
  });

  it.each(["uploadHead", "receiveHead"] as const)("stops before sending when the %s advertisement is stale", async field => {
    const fake = new Fixture();
    fake[field] = other;
    const repo = fake.repo();
    await expect(repo.publish(await repo.snapshot(), [addition], txn, () => { throw new Error("Unexpected journal"); }))
      .rejects.toMatchObject({ code: "conflict" });
    expect(fake.pushes()).toHaveLength(0);
  });

  it("rejects even a missing unmanaged root entry, rather than dropping it", async () => {
    const fake = new Fixture();
    fake.listing = records.slice(1);
    const repo = fake.repo();
    await expect(repo.publish(await repo.snapshot(), [addition], txn)).rejects.toMatchObject({ code: "conflict" });
    expect(fake.pushes()).toHaveLength(0);
  });

  it("rejects attempts to modify unmanaged modes even with a root binding", async () => {
    const fake = new Fixture();
    const repo = fake.repo({ prefix: "" });
    await expect(repo.publish(await repo.snapshot(), [{ ...addition, path: "run.sh" }], txn)).rejects.toMatchObject({ code: "local" });
    expect(fake.pushes()).toHaveLength(0);
  });

  it("requires a real snapshot from this adapter instance", async () => {
    const fake = new Fixture();
    const repo = fake.repo();
    await expect(repo.publish({ ...await repo.snapshot() }, [addition], txn)).rejects.toMatchObject({ code: "local" });
    expect(fake.pushes()).toHaveLength(0);
  });

  it.each(["public", "internal"])("refuses %s repositories", async visibility => {
    const fake = new Fixture();
    fake.visibility = visibility;
    const repo = fake.repo();
    await expect(repo.publish(await repo.snapshot(), [addition], txn)).rejects.toMatchObject({ code: "permission" });
    expect(fake.pushes()).toHaveLength(0);
  });

  it("refuses writes with a read-only OAuth binding", async () => {
    const fake = new Fixture();
    const repo = fake.repo({ access: "read" });
    await expect(repo.publish(await repo.snapshot(), [addition], txn)).rejects.toMatchObject({ code: "permission" });
    expect(fake.pushes()).toHaveLength(0);
  });

  it.each(["visibility", "repositoryId"] as const)("rechecks %s after the Git advertisement", async field => {
    const fake = new Fixture();
    fake.onReceiveAdvertisement = () => { if (field === "visibility") fake.visibility = "public"; else fake.repositoryId = 43; };
    const repo = fake.repo();
    await expect(repo.publish(await repo.snapshot(), [addition], txn)).rejects.toMatchObject({ code: field === "visibility" ? "permission" : "conflict" });
    expect(fake.pushes()).toHaveLength(0);
  });

  it("does not guess an email from a separate account field", async () => {
    const fake = new Fixture();
    fake.user = { name: "Person", email: "private-field@example.test" };
    const repo = fake.repo();
    await expect(repo.publish(await repo.snapshot(), [addition], txn)).rejects.toMatchObject({ code: "config" });
    expect(fake.pushes()).toHaveLength(0);
  });

  it("does not send a write if the pre-send guard cancels", async () => {
    const fake = new Fixture();
    const repo = fake.repo();
    await expect(repo.publish(await repo.snapshot(), [addition], txn, () => { throw new SyncError("cancelled", "cancelled"); }))
      .rejects.toMatchObject({ code: "cancelled" });
    expect(fake.pushes()).toHaveLength(0);
  });

  for (const [name, response, code] of [
    ["protected branch", () => pushResult(`ng ${ref} pre-receive hook declined`), "permission"],
    ["server-side race", () => pushResult(`ng ${ref} incorrect old value provided`), "conflict"],
    ["unconfirmed HTTP 200", () => wire("git-receive-pack", "result", utf8("0000")), "unknown-write"],
    ["acknowledgement without a branch update", () => pushResult(), "unknown-write"],
    ["gateway error", () => json(502, {}), "unknown-write"],
    ["lost response", () => { throw new Error("connection closed"); }, "unknown-write"],
  ] as const) {
    it(`handles ${name} without retry or MR fallback`, async () => {
      const fake = new Fixture();
      fake.onPush = response;
      const repo = fake.repo();
      await expect(repo.publish(await repo.snapshot(), [addition], txn)).rejects.toMatchObject({ code });
      expect(fake.pushes()).toHaveLength(1);
      expect(fake.calls.some(request => /ugs-sync|merge_requests/.test(request.url))).toBe(false);
    });
  }
});
