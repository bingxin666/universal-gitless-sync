import { describe, expect, it } from "vitest";
import {
  MAX_BATCH_FILES,
  MAX_FILE_BYTES,
  SyncError,
  header,
} from "../src/model";
import type {
  Connection,
  HttpResponse,
  HttpRequest,
  RemoteChange,
  RemoteEntry,
  RemoteSnapshot,
  Transport,
} from "../src/model";
import {
  createRepository,
  decodeBase64,
  encodeBase64,
  gitBlobOid,
  gitlabStagingBranchName,
  hasExactTransactionTrailer,
  normalizeConnection,
  parseNextPageFromLink,
  sha1Hex,
  transactionTrailer,
} from "../src/providers/index";

/* ------------------------------------------------------------------ */
/* Test doubles                                                        */
/* ------------------------------------------------------------------ */

interface Recorded {
  readonly request: HttpRequest;
  readonly url: URL;
  readonly method: string;
  readonly body: string | undefined;
  readonly headers: Record<string, string>;
}

type Responder = (recorded: Recorded, index: number) => HttpResponse | Promise<HttpResponse>;

class FakeTransport implements Transport {
  readonly calls: Recorded[] = [];

  constructor(private readonly responder: Responder) {}

  async send(request: HttpRequest): Promise<HttpResponse> {
    const url = new URL(request.url);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers ?? {})) headers[key.toLowerCase()] = value;
    const recorded: Recorded = {
      request,
      url,
      method: request.method ?? "GET",
      body: request.body,
      headers,
    };
    this.calls.push(recorded);
    return this.responder(recorded, this.calls.length - 1);
  }

  urls(): string[] {
    return this.calls.map((call) => call.request.url);
  }

  paths(): string[] {
    return this.calls.map((call) => call.url.pathname);
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { "content-type": "application/json", ...headers },
    bytes: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function raw(status: number, bytes: Uint8Array, headers: Record<string, string> = {}): HttpResponse {
  return { status, headers: { "content-type": "application/octet-stream", ...headers }, bytes };
}

const TOKEN = "tkn-super-secret-value";

function githubConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    provider: "github",
    baseUrl: "https://github.com",
    repository: "acme/vault",
    branch: "main",
    prefix: "notes",
    clientId: "client-abc",
    access: "write",
    ...overrides,
  };
}

function gitlabConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    provider: "gitlab",
    baseUrl: "https://gitlab.com",
    repository: "group/sub/vault",
    branch: "main",
    prefix: "",
    clientId: "client-abc",
    access: "write",
    ...overrides,
  };
}

async function token(): Promise<string> {
  return TOKEN;
}

function githubRepo(overrides: Record<string, unknown> = {}) {
  return { id: 4242, private: true, full_name: "acme/vault", default_branch: "main", ...overrides };
}

const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);
/** Real blob ids: the adapters verify downloaded bytes against these. */
const BLOB_A = gitBlobOid(new TextEncoder().encode("hello"));
const BLOB_B = gitBlobOid(new TextEncoder().encode("abc"));

const TXN = "11111111-2222-3333-4444-555555555555";
const TXN2 = "99999999-8888-7777-6666-555555555555";

async function expectSyncError(promise: Promise<unknown>, code: string): Promise<SyncError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SyncError);
    const syncError = error as SyncError;
    expect(syncError.code).toBe(code);
    return syncError;
  }
  throw new Error(`expected SyncError(${code})`);
}

/* ------------------------------------------------------------------ */
/* Shared encoding primitives                                          */
/* ------------------------------------------------------------------ */

describe("support primitives", () => {
  it("round-trips bytes through base64 including padding cases", () => {
    for (const size of [0, 1, 2, 3, 4, 5, 17, 64, 255]) {
      const bytes = new Uint8Array(size);
      for (let index = 0; index < size; index += 1) bytes[index] = (index * 37 + 11) & 255;
      expect(Array.from(decodeBase64(encodeBase64(bytes)))).toEqual(Array.from(bytes));
    }
  });

  it("matches known git blob ids", () => {
    // `printf 'hello' | git hash-object --stdin`
    expect(gitBlobOid(new TextEncoder().encode("hello"))).toBe("b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0");
    expect(gitBlobOid(new Uint8Array(0))).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  });

  it("hashes sha1 correctly", () => {
    expect(sha1Hex(new TextEncoder().encode("abc"))).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
    expect(sha1Hex(new TextEncoder().encode(""))).toBe("da39a3ee5e6b4b0d3255bfef95601890afd80709");
  });

  it("requires the transaction trailer to be exact and last", () => {
    // Hex letters make case-sensitivity observable.
    const id = "abcdef01-2222-3333-4444-555555555555";
    expect(hasExactTransactionTrailer(`Sync\n\n${transactionTrailer(id)}`, id)).toBe(true);
    expect(hasExactTransactionTrailer(`Sync\n\n${transactionTrailer(id)}\n`, id)).toBe(true);
    expect(hasExactTransactionTrailer(`Sync\n\n${transactionTrailer(id)}-extra`, id)).toBe(false);
    expect(hasExactTransactionTrailer(`Sync\n\nUGS-Transaction: ${id.toUpperCase()}`, id)).toBe(false);
    expect(hasExactTransactionTrailer(`UGS-Transaction: ${id}\n\ntrailing note`, id)).toBe(false);
    expect(hasExactTransactionTrailer("Sync", id)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

describe("connection normalisation", () => {
  it("pins the GitHub.com hosts regardless of harmless input differences", () => {
    const config = normalizeConnection(githubConnection({ baseUrl: "https://github.com/" }));
    expect(config.apiBase).toBe("https://api.github.com");
    expect(config.webRoot).toBe("https://github.com");
  });

  it("rejects non-com GitHub hosts instead of silently retargeting", () => {
    expect(() => normalizeConnection(githubConnection({ baseUrl: "https://github.example.com" })))
      .toThrowError(SyncError);
    try {
      normalizeConnection(githubConnection({ baseUrl: "https://ghe.corp.example" }));
    } catch (error) {
      expect((error as SyncError).code).toBe("config");
    }
  });

  it("keeps a GitLab deployment subpath and derives the api base from it", () => {
    const config = normalizeConnection(
      gitlabConnection({ baseUrl: "https://git.example.com/gitlab/" }),
    );
    expect(config.webRoot).toBe("https://git.example.com/gitlab");
    expect(config.apiBase).toBe("https://git.example.com/gitlab/api/v4");
  });

  it("refuses credentials, http and api paths in the base url", () => {
    for (const baseUrl of [
      "http://gitlab.com",
      "https://user:pass@gitlab.com",
      "https://gitlab.com/api/v4",
      "https://gitlab.com/?x=1",
    ]) {
      expect(() => normalizeConnection(gitlabConnection({ baseUrl }))).toThrowError(SyncError);
    }
  });

  it("encodes the whole namespaced GitLab repository path for the first lookup", () => {
    const config = normalizeConnection(gitlabConnection());
    expect(config.repositoryEncoded).toBe("group%2Fsub%2Fvault");
  });

  it("treats a trailing slash prefix as the repository root", () => {
    expect(normalizeConnection(githubConnection({ prefix: "/" })).prefix).toBe("");
    expect(normalizeConnection(githubConnection({ prefix: "notes/" })).prefix).toBe("notes");
  });

  it("rejects traversing prefixes and odd branch names", () => {
    expect(() => normalizeConnection(githubConnection({ prefix: "../escape" }))).toThrowError(SyncError);
    expect(() => normalizeConnection(githubConnection({ branch: "bad..branch" }))).toThrowError(SyncError);
    expect(() => normalizeConnection(githubConnection({ branch: "" }))).toThrowError(SyncError);
  });

  it("reports unsupported providers as a config error from the factory", () => {
    const transport = new FakeTransport(() => json(200, {}));
    expect(() =>
      createRepository(
        { ...githubConnection(), provider: "gitea" as unknown as Connection["provider"] },
        transport,
        token,
      ),
    ).toThrowError(SyncError);
  });
});

/* ------------------------------------------------------------------ */
/* GitHub reads                                                        */
/* ------------------------------------------------------------------ */

interface GithubReadOptions {
  readonly tree?: unknown;
  readonly truncated?: boolean;
  readonly repository?: Record<string, unknown>;
  readonly subtree?: unknown;
}

function githubReadTransport(options: GithubReadOptions = {}): FakeTransport {
  const treeItems = (options.tree ?? [
    { path: "notes/a.md", type: "blob", mode: "100644", sha: BLOB_A, size: 5 },
    { path: "other/b.md", type: "blob", mode: "100644", sha: BLOB_B, size: 3 },
    { path: "notes", type: "tree", mode: "040000", sha: TREE },
  ]) as unknown;
  return new FakeTransport((recorded) => {
    const path = recorded.url.pathname;
    if (path === "/repos/acme/vault") return json(200, options.repository ?? githubRepo());
    if (path === "/repos/acme/vault/git/ref/heads/main") {
      return json(200, { ref: "refs/heads/main", object: { sha: HEAD, type: "commit" } });
    }
    if (path === `/repos/acme/vault/git/commits/${HEAD}`) {
      return json(200, { sha: HEAD, tree: { sha: TREE }, parents: [] });
    }
    if (path === `/repos/acme/vault/git/trees/${TREE}`) {
      return json(200, { sha: TREE, tree: treeItems, truncated: options.truncated ?? false });
    }
    if (path.startsWith(`/repos/acme/vault/git/trees/`)) {
      return json(200, { sha: path.split("/").pop(), tree: options.subtree ?? [], truncated: false });
    }
    const blob = path.match(/^\/repos\/acme\/vault\/git\/blobs\/([0-9a-f]{40})$/);
    if (blob) {
      if (blob[1] === BLOB_A) return raw(200, new TextEncoder().encode("hello"));
      return raw(200, new TextEncoder().encode("abc"));
    }
    return json(404, { message: "Not Found" });
  });
}

describe("GitHub.com snapshot", () => {
  it("resolves head, then commit tree, then blobs on the fixed API host", async () => {
    const transport = githubReadTransport();
    const repository = createRepository(githubConnection(), transport, token);
    const snapshot = await repository.snapshot();

    expect(snapshot.head).toBe(HEAD);
    expect(snapshot.repository.id).toBe("4242");
    expect(snapshot.repository.private).toBe(true);
    expect(snapshot.repository.webUrl).toBe("https://github.com/acme/vault");
    expect(transport.calls.every((call) => call.url.origin === "https://api.github.com")).toBe(true);

    // Every read is pinned: the ref is read once, then only immutable ids.
    expect(transport.paths()).toContain("/repos/acme/vault/git/ref/heads/main");
    expect(transport.urls().some((url) => url.includes(`?recursive=1`))).toBe(true);
    expect(transport.urls().some((url) => url.includes("/git/trees/"))).toBe(true);

    // Prefix filtering keeps only files under `notes/`.
    expect([...snapshot.entries.keys()]).toEqual(["a.md"]);
    expect(snapshot.entries.get("a.md")).toEqual({
      path: "a.md",
      oid: BLOB_A,
      kind: "file",
      size: 5,
    });
  });

  it("sends the pinned API version and a bearer token, never a token in the URL", async () => {
    const transport = githubReadTransport();
    const repository = createRepository(githubConnection(), transport, token);
    await repository.snapshot();
    for (const call of transport.calls) {
      expect(call.url.search).not.toContain(TOKEN);
      expect(call.request.url).not.toContain(TOKEN);
      expect(call.headers["x-github-api-version"]).toBe("2022-11-28");
      expect(call.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("reads a snapshot pinned to an explicit commit without touching the branch ref", async () => {
    const transport = githubReadTransport();
    const repository = createRepository(githubConnection(), transport, token);
    const snapshot = await repository.snapshot(HEAD);
    expect(snapshot.head).toBe(HEAD);
    expect(transport.paths()).not.toContain("/repos/acme/vault/git/ref/heads/main");
  });

  it("maps a missing branch to not-found rather than an empty snapshot", async () => {
    const transport = new FakeTransport((recorded) => {
      if (recorded.url.pathname === "/repos/acme/vault") return json(200, githubRepo());
      return json(404, { message: "Not Found" });
    });
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.snapshot(), "not-found");
  });

  it("rejects a repository whose identity is not owner/repo shaped", async () => {
    const transport = githubReadTransport({ repository: githubRepo({ full_name: "a/b/c" }) });
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.snapshot(), "protocol");
  });
});

describe("GitHub.com recursive truncation", () => {
  it("walks subtrees non-recursively when the recursive listing is truncated", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/repos/acme/vault") return json(200, githubRepo());
      if (path === "/repos/acme/vault/git/ref/heads/main") {
        return json(200, { object: { sha: HEAD, type: "commit" } });
      }
      if (path === `/repos/acme/vault/git/commits/${HEAD}`) return json(200, { sha: HEAD, tree: { sha: TREE } });
      if (path === `/repos/acme/vault/git/trees/${TREE}` && recorded.url.search === "?recursive=1") {
        // Only the top-level entries came back; the reply admits truncation.
        return json(200, {
          sha: TREE,
          truncated: true,
          tree: [{ path: "docs", type: "tree", mode: "040000", sha: "1".repeat(40) }],
        });
      }
      if (path === `/repos/acme/vault/git/trees/${TREE}` && recorded.url.search === "") {
        return json(200, {
          sha: TREE,
          truncated: false,
          tree: [
            { path: "a.md", type: "blob", mode: "100644", sha: BLOB_A, size: 5 },
            { path: "docs", type: "tree", mode: "040000", sha: "1".repeat(40) },
          ],
        });
      }
      if (path === `/repos/acme/vault/git/trees/${"1".repeat(40)}`) {
        return json(200, {
          sha: "1".repeat(40),
          truncated: false,
          tree: [
            { path: "deep.md", type: "blob", mode: "100644", sha: BLOB_B, size: 3 },
            { path: "nested", type: "tree", mode: "040000", sha: "2".repeat(40) },
          ],
        });
      }
      if (path === `/repos/acme/vault/git/trees/${"2".repeat(40)}`) {
        return json(200, {
          sha: "2".repeat(40),
          truncated: false,
          tree: [{ path: "leaf.md", type: "blob", mode: "100644", sha: BLOB_B, size: 3 }],
        });
      }
      return json(404, { message: "Not Found" });
    });

    const repository = createRepository(githubConnection({ prefix: "" }), transport, token);
    const snapshot = await repository.snapshot();

    expect([...snapshot.entries.keys()].sort()).toEqual(["a.md", "docs/deep.md", "docs/nested/leaf.md"]);
    // The fallback must not ask for recursive listings again.
    const recursiveCalls = transport.calls.filter((call) => call.url.search === "?recursive=1");
    expect(recursiveCalls).toHaveLength(1);
  });

  it("accepts a truncated walk where two directories share one tree id", async () => {
    // Identical directory contents produce the same tree object; that is valid
    // git, not a cycle, so the walk must not reject it.
    const shared = "3".repeat(40);
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/repos/acme/vault") return json(200, githubRepo());
      if (path === "/repos/acme/vault/git/ref/heads/main") {
        return json(200, { object: { sha: HEAD, type: "commit" } });
      }
      if (path === `/repos/acme/vault/git/commits/${HEAD}`) return json(200, { sha: HEAD, tree: { sha: TREE } });
      if (path === `/repos/acme/vault/git/trees/${TREE}`) {
        return json(200, {
          sha: TREE,
          // Only the recursive listing is partial; the non-recursive walk of
          // the root is complete.
          truncated: recorded.url.search === "?recursive=1",
          tree: [
            { path: "one", type: "tree", mode: "040000", sha: shared },
            { path: "two", type: "tree", mode: "040000", sha: shared },
          ],
        });
      }
      if (path === `/repos/acme/vault/git/trees/${shared}`) {
        // The recursive probe returns a truncated, empty listing; only the
        // non-recursive walk yields the real entries.
        if (recorded.url.search === "?recursive=1") {
          return json(200, { sha: shared, truncated: true, tree: [] });
        }
        return json(200, {
          sha: shared,
          truncated: false,
          tree: [{ path: "same.md", type: "blob", mode: "100644", sha: BLOB_A, size: 5 }],
        });
      }
      return json(404, {});
    });
    const repository = createRepository(githubConnection({ prefix: "" }), transport, token);
    const snapshot = await repository.snapshot();
    expect([...snapshot.entries.keys()].sort()).toEqual(["one/same.md", "two/same.md"]);
  });

  it("records an oversize declared size so reads fail fast rather than downloading", async () => {
    const transport = githubReadTransport({
      tree: [{ path: "notes/big.bin", type: "blob", mode: "100644", sha: BLOB_A, size: MAX_FILE_BYTES + 10 }],
    });
    const repository = createRepository(githubConnection(), transport, token);
    const snapshot = await repository.snapshot();
    expect(snapshot.entries.get("big.bin")?.size).toBe(MAX_FILE_BYTES + 10);
    await expectSyncError(repository.read(snapshot.entries.get("big.bin") as RemoteEntry), "limit");
  });

  it("fails instead of returning a partial tree when a subtree is also truncated", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/repos/acme/vault") return json(200, githubRepo());
      if (path === "/repos/acme/vault/git/ref/heads/main") {
        return json(200, { object: { sha: HEAD, type: "commit" } });
      }
      if (path === `/repos/acme/vault/git/commits/${HEAD}`) return json(200, { sha: HEAD, tree: { sha: TREE } });
      if (path === `/repos/acme/vault/git/trees/${TREE}`) {
        return json(200, {
          sha: TREE,
          truncated: true,
          tree: [{ path: "docs", type: "tree", mode: "040000", sha: "1".repeat(40) }],
        });
      }
      // The non-recursive walk is still truncated.
      return json(200, { sha: "1".repeat(40), truncated: true, tree: [] });
    });

    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.snapshot(), "limit");
  });

  it("never reports truncation as an empty repository", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/repos/acme/vault") return json(200, githubRepo());
      if (path === "/repos/acme/vault/git/ref/heads/main") {
        return json(200, { object: { sha: HEAD, type: "commit" } });
      }
      if (path === `/repos/acme/vault/git/commits/${HEAD}`) return json(200, { sha: HEAD, tree: { sha: TREE } });
      if (path === `/repos/acme/vault/git/trees/${TREE}`) {
        return json(200, { sha: TREE, truncated: true, tree: [] });
      }
      return json(500, {});
    });

    const repository = createRepository(githubConnection(), transport, token);
    // The non-recursive walk is truncated too, so this must refuse rather than
    // hand the engine an empty inventory.
    await expectSyncError(repository.snapshot(), "limit");
  });

  it("marks executable files and non-blob entries unsupported without inventing sizes", async () => {
    const transport = githubReadTransport({
      tree: [
        { path: "notes/run.sh", type: "blob", mode: "100755", sha: BLOB_A, size: 5 },
        { path: "notes/link", type: "blob", mode: "120000", sha: BLOB_B, size: 3 },
        { path: "notes/sub", type: "commit", mode: "160000", sha: BLOB_A },
        { path: "notes/plain.md", type: "blob", mode: "100644", sha: BLOB_B },
      ],
    });
    const repository = createRepository(githubConnection(), transport, token);
    const snapshot = await repository.snapshot();
    expect(snapshot.entries.get("run.sh")?.kind).toBe("unsupported");
    expect(snapshot.entries.get("link")?.kind).toBe("unsupported");
    expect(snapshot.entries.get("sub")?.kind).toBe("unsupported");
    expect(snapshot.entries.get("plain.md")).toEqual({
      path: "plain.md",
      oid: BLOB_B,
      kind: "file",
      size: undefined,
    });
  });
});

describe("GitHub.com blob reads", () => {
  it("requests raw bytes by object id and verifies the blob hash and size", async () => {
    const transport = githubReadTransport();
    const repository = createRepository(githubConnection(), transport, token);
    const snapshot = await repository.snapshot();
    const entry = snapshot.entries.get("a.md");
    expect(entry).toBeDefined();

    const bytes = await repository.read(entry as RemoteEntry);
    expect(new TextDecoder().decode(bytes)).toBe("hello");

    const blobCall = transport.calls[transport.calls.length - 1];
    expect(blobCall?.url.pathname).toBe(`/repos/acme/vault/git/blobs/${BLOB_A}`);
    expect(blobCall?.headers["accept"]).toBe("application/vnd.github.raw");
  });

  it("accepts a base64 JSON envelope only when it verifies", async () => {
    const bytes = new TextEncoder().encode("hello");
    const transport = new FakeTransport(() =>
      json(200, {
        sha: gitBlobOid(bytes),
        size: bytes.length,
        encoding: "base64",
        content: encodeBase64(bytes),
      }),
    );
    const repository = createRepository(githubConnection(), transport, token);
    const entry: RemoteEntry = { path: "a.md", oid: gitBlobOid(bytes), kind: "file", size: 5 };
    expect(new TextDecoder().decode(await repository.read(entry))).toBe("hello");
  });

  it("rejects a JSON envelope whose declared sha does not match the requested oid", async () => {
    const transport = new FakeTransport(() =>
      json(200, { sha: BLOB_B, size: 3, encoding: "base64", content: encodeBase64(new Uint8Array([1, 2, 3])) }),
    );
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(
      repository.read({ path: "a.md", oid: BLOB_A, kind: "file" }),
      "protocol",
    );
  });

  it("rejects bytes that do not hash to the recorded blob id", async () => {
    const transport = new FakeTransport(() => raw(200, new TextEncoder().encode("tampered")));
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(
      repository.read({ path: "a.md", oid: BLOB_A, kind: "file" }),
      "protocol",
    );
  });

  it("rejects a size mismatch against the tree metadata", async () => {
    const transport = new FakeTransport(() => raw(200, new TextEncoder().encode("hello")));
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(
      repository.read({ path: "a.md", oid: gitBlobOid(new TextEncoder().encode("hello")), kind: "file", size: 99 }),
      "protocol",
    );
  });

  it("refuses to read unsupported entries at all", async () => {
    const transport = new FakeTransport(() => raw(200, new Uint8Array()));
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(
      repository.read({ path: "run.sh", oid: BLOB_A, kind: "unsupported", size: 5 }),
      "local",
    );
  });

  it("rejects oversized blobs before decoding", async () => {
    const transport = new FakeTransport(() =>
      json(200, {
        sha: BLOB_A,
        size: MAX_FILE_BYTES + 1,
        encoding: "base64",
        content: "",
      }),
    );
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.read({ path: "big.md", oid: BLOB_A, kind: "file" }), "limit");
  });
});

/* ------------------------------------------------------------------ */
/* GitHub writes                                                      */
/* ------------------------------------------------------------------ */

function githubWriteTransport(
  options: {
    readonly head?: () => HttpResponse;
    readonly mutation?: (body: unknown) => HttpResponse;
    readonly repository?: Record<string, unknown>;
  } = {},
): FakeTransport {
  return new FakeTransport((recorded) => {
    const path = recorded.url.pathname;
    if (path === "/repos/acme/vault") return json(200, options.repository ?? githubRepo());
    if (path === "/graphql") {
      const parsed = JSON.parse(recorded.body ?? "{}") as unknown;
      return options.mutation ? options.mutation(parsed) : json(200, { data: { createCommitOnBranch: { commit: { oid: "f".repeat(40) } } } });
    }
    if (options.head && path.startsWith("/repos/acme/vault/commits")) return options.head();
    return json(404, { message: "Not Found" });
  });
}

function snapshotFixture(entries: Record<string, RemoteEntry> = {}): RemoteSnapshot {
  return {
    repository: { id: "4242", path: "acme/vault", private: true, webUrl: "https://github.com/acme/vault" },
    head: HEAD,
    entries: new Map(Object.entries(entries)),
  };
}

function changeWrite(path: string, text: string, before?: RemoteEntry): RemoteChange {
  return { path, bytes: new TextEncoder().encode(text), before };
}

describe("GitHub.com publish (CAS)", () => {
  it("sends createCommitOnBranch with expectedHeadOid and multi-file additions/deletions", async () => {
    const transport = githubWriteTransport();
    const repository = createRepository(githubConnection(), transport, token);
    const existing: RemoteEntry = { path: "old.md", oid: BLOB_A, kind: "file", size: 5 };
    const updated: RemoteEntry = { path: "keep.md", oid: BLOB_B, kind: "file", size: 3 };
    const snapshot = snapshotFixture({ "notes/old.md": existing, "notes/keep.md": updated });

    const publication = await repository.publish(
      snapshot,
      [changeWrite("new.md", "fresh"), changeWrite("keep.md", "edited", updated), { path: "old.md", before: existing }],
      TXN,
    );

    expect(publication).toEqual({ mode: "direct", oid: "f".repeat(40) });
    const call = transport.calls.find((item) => item.url.pathname === "/graphql");
    expect(call).toBeDefined();
    const payload = JSON.parse(call?.body ?? "{}") as {
      query: string;
      variables: { input: Record<string, unknown> };
    };
    expect(payload.query).toContain("createCommitOnBranch");
    const input = payload.variables.input as {
      expectedHeadOid: string;
      branch: { repositoryNameWithOwner: string; branchName: string };
      message: { headline: string; body: string };
      fileChanges: { additions: { path: string; contents: string }[]; deletions: { path: string }[] };
    };
    expect(input.expectedHeadOid).toBe(HEAD);
    expect(input.branch.repositoryNameWithOwner).toBe("acme/vault");
    expect(input.branch.branchName).toBe("main");
    expect(input.fileChanges.additions.map((item) => item.path).sort()).toEqual([
      "notes/keep.md",
      "notes/new.md",
    ]);
    const added = input.fileChanges.additions.find((item) => item.path === "notes/new.md");
    expect(decodeBase64(added?.contents ?? "")).toEqual(new TextEncoder().encode("fresh"));
    expect(input.fileChanges.deletions).toEqual([{ path: "notes/old.md" }]);
    expect(hasExactTransactionTrailer(`${input.message.headline}\n\n${input.message.body}`, TXN)).toBe(true);
  });

  it("keeps the transaction trailer in the body, not the headline", async () => {
    const transport = githubWriteTransport();
    const repository = createRepository(githubConnection(), transport, token);
    await repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN);
    const body = JSON.parse(transport.calls.find((c) => c.url.pathname === "/graphql")?.body ?? "{}") as {
      variables: { input: { message: { headline: string; body: string } } };
    };
    expect(body.variables.input.message.headline).toBe("chore(sync): apply vault changes");
    expect(body.variables.input.message.body).toBe(transactionTrailer(TXN));
  });

  it("never retries a write and reports 5xx as unknown-write", async () => {
    const transport = githubWriteTransport({ mutation: () => json(500, { message: "boom" }) });
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN), "unknown-write");
    expect(transport.calls.filter((call) => call.url.pathname === "/graphql")).toHaveLength(1);
  });

  it("reports a thrown transport error during publish as unknown-write without retrying", async () => {
    let mutations = 0;
    const transport = new FakeTransport((recorded) => {
      if (recorded.url.pathname === "/repos/acme/vault") return json(200, githubRepo());
      mutations += 1;
      throw new Error("socket hang up");
    });
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN), "unknown-write");
    expect(mutations).toBe(1);
  });

  it("maps GraphQL validation errors (stale head) to conflict, not unknown", async () => {
    const transport = githubWriteTransport({
      mutation: () => json(200, { errors: [{ type: "UNKNOWN", message: "expected head oid does not match" }] }),
    });
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN), "conflict");
  });

  it("treats a 2xx mutation without a commit and without errors as unknown", async () => {
    const transport = githubWriteTransport({ mutation: () => json(200, { data: null }) });
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN), "unknown-write");
  });

  it("maps auth failures on the mutation endpoint", async () => {
    const transport = githubWriteTransport({ mutation: () => json(401, { message: "Bad credentials" }) });
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN), "auth");
  });

  it("refuses to publish to a public repository", async () => {
    const transport = githubWriteTransport({ repository: githubRepo({ private: false }) });
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN), "permission");
    expect(transport.calls.some((call) => call.url.pathname === "/graphql")).toBe(false);
  });

  it("refuses to publish when the connection is read-only", async () => {
    const transport = githubWriteTransport();
    const repository = createRepository(githubConnection({ access: "read" }), transport, token);
    await expectSyncError(repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN), "permission");
    expect(transport.calls).toHaveLength(0);
  });

  it("refuses a snapshot from a different repository identity", async () => {
    const transport = githubWriteTransport();
    const repository = createRepository(githubConnection(), transport, token);
    const snapshot: RemoteSnapshot = {
      ...snapshotFixture(),
      repository: { id: "999", path: "acme/vault", private: true, webUrl: "https://github.com/acme/vault" },
    };
    await expectSyncError(repository.publish(snapshot, [changeWrite("a.md", "x")], TXN), "conflict");
  });

  it("rejects a stale before-entry and unsupported targets instead of deleting them", async () => {
    const transport = githubWriteTransport();
    const repository = createRepository(githubConnection(), transport, token);
    const snapshot = snapshotFixture({
      "notes/a.md": { path: "a.md", oid: BLOB_B, kind: "file", size: 3 },
      "notes/run.sh": { path: "run.sh", oid: BLOB_A, kind: "unsupported", size: 5 },
    });

    await expectSyncError(
      repository.publish(snapshot, [{ path: "a.md", before: { path: "a.md", oid: BLOB_A, kind: "file" } }], TXN),
      "conflict",
    );
    await expectSyncError(
      repository.publish(snapshot, [{ path: "run.sh", bytes: new Uint8Array([1]), before: snapshot.entries.get("run.sh") }], TXN),
      "local",
    );
    expect(transport.calls.some((call) => call.url.pathname === "/graphql")).toBe(false);
  });

  it("enforces batch and per-file limits before sending", async () => {
    const transport = githubWriteTransport();
    const repository = createRepository(githubConnection(), transport, token);
    const tooMany: RemoteChange[] = [];
    for (let index = 0; index <= MAX_BATCH_FILES; index += 1) tooMany.push(changeWrite(`f${index}.md`, "x"));
    await expectSyncError(repository.publish(snapshotFixture(), tooMany, TXN), "limit");

    const big = new Uint8Array(MAX_FILE_BYTES + 1);
    await expectSyncError(repository.publish(snapshotFixture(), [{ path: "big.md", bytes: big }], TXN), "limit");
    expect(transport.calls.some((call) => call.url.pathname === "/graphql")).toBe(false);
  });

  it("refuses a batch whose combined bytes exceed the request budget", async () => {
    const transport = githubWriteTransport();
    const repository = createRepository(githubConnection(), transport, token);
    // Three files near the per-file cap exceed the encoded request budget.
    const chunk = new Uint8Array(MAX_FILE_BYTES);
    const changes: RemoteChange[] = [
      { path: "a.md", bytes: chunk },
      { path: "b.md", bytes: chunk },
      { path: "c.md", bytes: chunk },
    ];
    await expectSyncError(repository.publish(snapshotFixture(), changes, TXN), "limit");
    expect(transport.calls.some((call) => call.url.pathname === "/graphql")).toBe(false);
  });

  it("rejects non-uuid transaction ids before any write", async () => {
    const transport = githubWriteTransport();
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], "../../evil"), "local");
    expect(transport.calls).toHaveLength(0);
  });

  it("does not leak tokens or bodies through error messages", async () => {
    const transport = githubWriteTransport({
      mutation: () => json(403, { message: `bad token ${TOKEN}` }),
    });
    const repository = createRepository(githubConnection(), transport, token);
    const error = await expectSyncError(repository.publish(snapshotFixture(), [changeWrite("a.md", "topsecret")], TXN), "permission");
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("topsecret");
    expect(error.message).not.toContain("bad token");
  });
});

describe("GitHub.com findPublication", () => {
  const commitOid = "e".repeat(40);

  function publicationTransport(
    commits: unknown[],
    commitLookup: (oid: string) => HttpResponse,
  ): FakeTransport {
    return new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/repos/acme/vault") return json(200, githubRepo());
      if (path === "/repos/acme/vault/commits") return json(200, commits);
      if (path.startsWith("/repos/acme/vault/git/commits/")) {
        return commitLookup(path.split("/").pop() ?? "");
      }
      return json(404, { message: "Not Found" });
    });
  }

  it("finds the commit with an exact trailer and matching parent", async () => {
    const transport = publicationTransport(
      [
        { sha: "d".repeat(40), commit: { message: `other\n\n${transactionTrailer(TXN2)}` }, parents: [{ sha: HEAD }] },
        { sha: commitOid, commit: { message: `Sync\n\n${transactionTrailer(TXN)}` }, parents: [{ sha: HEAD }] },
      ],
      (oid) =>
        json(200, {
          sha: oid,
          message: `Sync\n\n${transactionTrailer(TXN)}`,
          tree: { sha: TREE },
          parents: [{ sha: HEAD }],
        }),
    );

    const repository = createRepository(githubConnection(), transport, token);
    const found = await repository.findPublication(TXN, HEAD, "4242");
    expect(found).toEqual({ mode: "direct", oid: commitOid });
    const scan = transport.calls.find((call) => call.url.pathname === "/repos/acme/vault/commits");
    expect(scan?.url.searchParams.get("sha")).toBe("main");
  });

  it("returns null when the trailer matches but the parent does not", async () => {
    const transport = publicationTransport(
      [{ sha: commitOid, commit: { message: `Sync\n\n${transactionTrailer(TXN)}` }, parents: [{ sha: "9".repeat(40) }] }],
      () => json(200, { sha: commitOid, message: `Sync\n\n${transactionTrailer(TXN)}`, tree: { sha: TREE }, parents: [{ sha: "9".repeat(40) }] }),
    );
    const repository = createRepository(githubConnection(), transport, token);
    expect(await repository.findPublication(TXN, HEAD, "4242")).toBeNull();
  });

  it("returns null for a near-miss trailer (prefix or trailing text)", async () => {
    for (const message of [
      `Sync\n\n${transactionTrailer(TXN)} and more`,
      `Sync\n\nUGS-Transaction:${TXN}`,
      `Sync\n\nUGS-Transaction: ${TXN.replace("11111111", "AAAAAAAA")}`,
    ]) {
      const transport = publicationTransport(
        [{ sha: commitOid, commit: { message }, parents: [{ sha: HEAD }] }],
        () => json(200, { sha: commitOid, message, tree: { sha: TREE }, parents: [{ sha: HEAD }] }),
      );
      const repository = createRepository(githubConnection(), transport, token);
      expect(await repository.findPublication(TXN, HEAD, "4242")).toBeNull();
    }
  });

  it("stays silent when the repository identity changed", async () => {
    const transport = publicationTransport([], () => json(404, {}));
    const repository = createRepository(githubConnection(), transport, token);
    expect(await repository.findPublication(TXN, HEAD, "1234")).toBeNull();
    expect(transport.calls.some((call) => call.url.pathname.endsWith("/commits"))).toBe(false);
  });

  it("does not claim a publication when the branch history scan fails", async () => {
    const transport = new FakeTransport((recorded) => {
      if (recorded.url.pathname === "/repos/acme/vault") return json(200, githubRepo());
      return json(500, {});
    });
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.findPublication(TXN, HEAD, "4242"), "network");
  });
});

/* ------------------------------------------------------------------ */
/* GitLab reads                                                        */
/* ------------------------------------------------------------------ */

const GL_HEAD = "1".repeat(40);
const GL_PROJECT = {
  id: 777,
  path_with_namespace: "group/sub/vault",
  visibility: "private",
  web_url: "https://gitlab.com/group/sub/vault",
};

function gitlabIdentityResponse(overrides: Record<string, unknown> = {}): HttpResponse {
  return json(200, { ...GL_PROJECT, ...overrides });
}

describe("GitLab.com snapshot", () => {
  it("uses the exact namespaced encoding first and the numeric id afterwards", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/api/v4/projects/group%2Fsub%2Fvault") return gitlabIdentityResponse();
      if (path === "/api/v4/projects/777/repository/branches/main") {
        return json(200, { name: "main", commit: { id: GL_HEAD } });
      }
      if (path === "/api/v4/projects/777/repository/tree") {
        return json(200, [
          { path: "a.md", type: "blob", mode: "100644", id: BLOB_A, size: 5 },
          { path: "dir", type: "tree", mode: "040000", id: TREE },
        ], { "x-next-page": "" });
      }
      return json(404, { message: "404 Not Found" });
    });

    const repository = createRepository(gitlabConnection(), transport, token);
    const snapshot = await repository.snapshot();

    expect(snapshot.head).toBe(GL_HEAD);
    expect(snapshot.repository.id).toBe("777");
    expect(snapshot.repository.private).toBe(true);
    expect(snapshot.repository.webUrl).toBe("https://gitlab.com/group/sub/vault");
    expect(transport.calls[0]?.url.pathname).toBe("/api/v4/projects/group%2Fsub%2Fvault");
    expect(transport.paths().filter((path) => path.includes("/projects/"))).toEqual([
      "/api/v4/projects/group%2Fsub%2Fvault",
      "/api/v4/projects/777/repository/branches/main",
      "/api/v4/projects/777/repository/tree",
    ]);
  });

  it("keeps the deployment subpath in every request", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/gitlab/api/v4/projects/group%2Fsub%2Fvault") return gitlabIdentityResponse();
      if (path === "/gitlab/api/v4/projects/777/repository/branches/main") {
        return json(200, { commit: { id: GL_HEAD } });
      }
      if (path === "/gitlab/api/v4/projects/777/repository/tree") return json(200, []);
      return json(404, {});
    });
    const repository = createRepository(
      gitlabConnection({ baseUrl: "https://git.example.com/gitlab" }),
      transport,
      token,
    );
    const snapshot = await repository.snapshot();
    expect(snapshot.head).toBe(GL_HEAD);
    expect(transport.calls.every((call) => call.url.pathname.startsWith("/gitlab/api/v4/"))).toBe(true);
  });

  it("pins the tree to the full commit sha, never the branch name", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      if (path.endsWith("/repository/branches/main")) return json(200, { commit: { id: GL_HEAD } });
      if (path.endsWith("/repository/tree")) return json(200, []);
      return json(404, {});
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    await repository.snapshot();
    const tree = transport.calls.find((call) => call.url.pathname.endsWith("/repository/tree"));
    expect(tree?.url.searchParams.get("ref")).toBe(GL_HEAD);
    expect(tree?.url.searchParams.get("recursive")).toBe("true");
    expect(tree?.url.searchParams.get("per_page")).toBe("100");
  });

  it("treats a repository path mismatch as a rebind conflict", async () => {
    const transport = new FakeTransport(() =>
      gitlabIdentityResponse({ path_with_namespace: "group/sub/renamed" }),
    );
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.snapshot(), "conflict");
  });

  it("never reads visibility as private for internal projects", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) {
        return gitlabIdentityResponse({ visibility: "internal" });
      }
      if (path.endsWith("/repository/branches/main")) return json(200, { commit: { id: GL_HEAD } });
      if (path.endsWith("/repository/tree")) return json(200, []);
      return json(404, {});
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    const snapshot = await repository.snapshot();
    expect(snapshot.repository.private).toBe(false);
  });
});

describe("GitLab defensive pagination", () => {
  function pagedTransport(
    handler: (page: number, index: number) => HttpResponse,
    projectSeen = true,
  ): FakeTransport {
    return new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) {
        return projectSeen ? gitlabIdentityResponse() : json(404, {});
      }
      if (path.includes("/projects/777")) {
        if (path.endsWith("/repository/branches/main")) return json(200, { commit: { id: GL_HEAD } });
        if (path.endsWith("/repository/tree")) {
          const page = Number(recorded.url.searchParams.get("page") ?? "1");
          return handler(page, path.length);
        }
      }
      return json(404, {});
    });
  }

  function blobs(count: number, start: number): unknown[] {
    const items: unknown[] = [];
    for (let index = 0; index < count; index += 1) {
      const global = start + index;
      items.push({
        path: `f${global}.md`,
        type: "blob",
        mode: "100644",
        id: global.toString(16).padStart(40, "0"),
        size: 1,
      });
    }
    return items;
  }

  it("follows X-Next-Page until a short page", async () => {
    const pages: Record<number, unknown[]> = {
      1: blobs(100, 0),
      2: blobs(100, 100),
      3: blobs(7, 200),
    };
    const transport = pagedTransport((page) =>
      json(200, pages[page] ?? [], { "x-next-page": page < 3 ? String(page + 1) : "" }),
    );
    const repository = createRepository(gitlabConnection({ prefix: "" }), transport, token);
    const snapshot = await repository.snapshot();
    expect(snapshot.entries.size).toBe(207);
    expect(snapshot.entries.has("f206.md")).toBe(true);
  });

  it("follows a whitelisted Link header and ignores the unpinned page", async () => {
    const linkFor = (page: number, extra = "") =>
      `<https://gitlab.com/api/v4/projects/777/repository/tree?ref=${GL_HEAD}&recursive=true&per_page=100&page=${page}${extra}>; rel="next"`;

    const transport = pagedTransport((page) =>
      json(200, page === 1 ? blobs(100, 0) : page === 2 ? blobs(3, 100) : [], page === 1 ? { link: linkFor(2) } : {}),
    );
    const repository = createRepository(gitlabConnection({ prefix: "" }), transport, token);
    const snapshot = await repository.snapshot();
    expect(snapshot.entries.size).toBe(103);
  });

  it("refuses a Link header that leaves the configured origin or path", async () => {
    const hostile = `<https://evil.example.net/api/v4/projects/777/repository/tree?ref=${GL_HEAD}&page=2>; rel="next"`;
    const transport = pagedTransport((page) =>
      json(200, page === 1 ? blobs(100, 0) : page === 2 ? blobs(1, 100) : [], page === 1 ? { link: hostile } : {}),
    );
    const repository = createRepository(gitlabConnection({ prefix: "" }), transport, token);
    // The hostile hint is ignored, so the walk probes page 2 by itself.
    const snapshot = await repository.snapshot();
    expect(snapshot.entries.size).toBe(101);
    expect(transport.calls.every((call) => call.url.origin === "https://gitlab.com")).toBe(true);
  });

  it("refuses a Link header that is not pinned to the snapshot sha", async () => {
    const unpinned = `<https://gitlab.com/api/v4/projects/777/repository/tree?ref=main&page=2>; rel="next"`;
    const transport = pagedTransport((page) =>
      json(200, page === 1 ? blobs(100, 0) : page === 2 ? blobs(1, 100) : [], page === 1 ? { link: unpinned } : {}),
    );
    const repository = createRepository(gitlabConnection({ prefix: "" }), transport, token);
    const snapshot = await repository.snapshot();
    expect(snapshot.entries.size).toBe(101);
  });

  it("fails when a promised page arrives empty instead of shrinking the tree", async () => {
    const transport = pagedTransport((page) =>
      page === 1
        ? json(200, blobs(100, 0), { "x-next-page": "2" })
        : json(200, []),
    );
    const repository = createRepository(gitlabConnection({ prefix: "" }), transport, token);
    await expectSyncError(repository.snapshot(), "protocol");
  });

  it("fails when pagination repeats a page", async () => {
    const transport = pagedTransport(() => json(200, blobs(100, 0), { "x-next-page": "2" }));
    const repository = createRepository(gitlabConnection({ prefix: "" }), transport, token);
    await expectSyncError(repository.snapshot(), "protocol");
  });

  it("fails on a non-advancing cursor", async () => {
    const transport = pagedTransport((page) =>
      json(200, page === 1 ? blobs(100, 0) : blobs(1, 100), { "x-next-page": "1" }),
    );
    const repository = createRepository(gitlabConnection({ prefix: "" }), transport, token);
    await expectSyncError(repository.snapshot(), "protocol");
  });

  it("fails on a garbage cursor", async () => {
    const transport = pagedTransport((page) =>
      json(200, blobs(100, 0), { "x-next-page": "not-a-page" }),
    );
    const repository = createRepository(gitlabConnection({ prefix: "" }), transport, token);
    await expectSyncError(repository.snapshot(), "protocol");
  });

  it("stops with a limit error when pagination never ends", async () => {
    const transport = pagedTransport((page) => json(200, blobs(100, (page - 1) * 100), { "x-next-page": String(page + 1) }));
    const repository = createRepository(gitlabConnection({ prefix: "" }), transport, token);
    await expectSyncError(repository.snapshot(), "limit");
  });

  it("propagates a failed middle page as an error, not a short tree", async () => {
    const transport = pagedTransport((page) =>
      page === 1 ? json(200, blobs(100, 0), { "x-next-page": "2" }) : json(502, {}),
    );
    const repository = createRepository(gitlabConnection({ prefix: "" }), transport, token);
    await expectSyncError(repository.snapshot(), "network");
  });
});

describe("GitLab blob reads", () => {
  it("reads raw bytes by blob id on the numeric project path", async () => {
    const bytes = new TextEncoder().encode("hello");
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      if (path === `/api/v4/projects/777/repository/blobs/${gitBlobOid(bytes)}/raw`) {
        return raw(200, bytes);
      }
      return json(404, {});
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    const entry: RemoteEntry = { path: "a.md", oid: gitBlobOid(bytes), kind: "file", size: bytes.length };
    expect(new TextDecoder().decode(await repository.read(entry))).toBe("hello");
    expect(transport.calls[transport.calls.length - 1]?.url.pathname).toBe(
      `/api/v4/projects/777/repository/blobs/${gitBlobOid(bytes)}/raw`,
    );
  });

  it("refuses a JSON envelope from the raw endpoint (transcoded bytes)", async () => {
    const transport = new FakeTransport((recorded) => {
      if (recorded.url.pathname.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      return json(200, { content: "aGVsbG8=", encoding: "base64" });
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(
      repository.read({ path: "a.md", oid: BLOB_A, kind: "file" }),
      "protocol",
    );
  });

  it("rejects tampered blob bytes", async () => {
    const transport = new FakeTransport((recorded) => {
      if (recorded.url.pathname.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      return raw(200, new TextEncoder().encode("nope"));
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.read({ path: "a.md", oid: BLOB_A, kind: "file" }), "protocol");
  });
});

/* ------------------------------------------------------------------ */
/* GitLab writes                                                       */
/* ------------------------------------------------------------------ */

function gitlabSnapshot(entries: Record<string, RemoteEntry> = {}): RemoteSnapshot {
  return {
    repository: { id: "777", path: "group/sub/vault", private: true, webUrl: "https://gitlab.com/group/sub/vault" },
    head: GL_HEAD,
    entries: new Map(Object.entries(entries)),
  };
}

function gitlabWriteTransport(options: {
  readonly commit?: (body: unknown) => HttpResponse;
  readonly visibility?: string;
  readonly existingBranch?: () => HttpResponse;
  readonly commitLookup?: () => HttpResponse;
} = {}): FakeTransport {
  return new FakeTransport((recorded) => {
    const path = recorded.url.pathname;
    if (path.endsWith("/projects/group%2Fsub%2Fvault")) {
      return gitlabIdentityResponse(options.visibility ? { visibility: options.visibility } : {});
    }
    if (path.endsWith("/repository/branches/ugs-sync%2F" + TXN)) {
      return options.existingBranch ? options.existingBranch() : json(404, { message: "404 Branch Not Found" });
    }
    if (path.endsWith("/repository/commits") && recorded.method === "POST") {
      const parsed = JSON.parse(recorded.body ?? "{}") as unknown;
      return options.commit
        ? options.commit(parsed)
        : json(201, {
            id: "7".repeat(40),
            message: `Universal Gitless Sync\n\n${transactionTrailer(TXN)}`,
            parent_ids: [GL_HEAD],
          });
    }
    if (path.includes("/repository/commits/")) {
      return options.commitLookup ? options.commitLookup() : json(404, {});
    }
    if (path.endsWith("/repository/commits")) return json(200, []);
    return json(404, { message: "404 Not Found" });
  });
}

describe("GitLab staged publication", () => {
  it("creates a unique ugs-sync branch from the pinned head with force:false", async () => {
    const transport = gitlabWriteTransport();
    const repository = createRepository(gitlabConnection(), transport, token);
    const publication = await repository.publish(
      gitlabSnapshot(),
      [changeWrite("a.md", "fresh"), changeWrite("b.md", "more")],
      TXN,
    );

    expect(publication.mode).toBe("review");
    expect(publication.oid).toBe("7".repeat(40));

    const post = transport.calls.find((call) => call.method === "POST");
    expect(post).toBeDefined();
    const body = JSON.parse(post?.body ?? "{}") as {
      branch: string;
      start_sha: string;
      force: boolean;
      commit_message: string;
      actions: { action: string; file_path: string; content?: string; encoding?: string }[];
    };
    expect(body.branch).toBe(`ugs-sync/${TXN}`);
    expect(body.start_sha).toBe(GL_HEAD);
    expect(body.force).toBe(false);
    expect(body.actions).toHaveLength(2);
    expect(body.actions[0]?.action).toBe("create");
    expect(body.actions[0]?.encoding).toBe("base64");
    expect(decodeBase64(body.actions[0]?.content ?? "")).toEqual(new TextEncoder().encode("fresh"));
    expect(body.actions[0]?.file_path).toBe("a.md");
    expect(body.commit_message).toBe(`chore(sync): apply vault changes\n\n${transactionTrailer(TXN)}`);
  });

  it("prefixes staged action paths and emits update/delete actions from the snapshot", async () => {
    const transport = gitlabWriteTransport();
    const repository = createRepository(gitlabConnection({ prefix: "vault" }), transport, token);
    const kept: RemoteEntry = { path: "keep.md", oid: BLOB_A, kind: "file", size: 5 };
    const gone: RemoteEntry = { path: "gone.md", oid: BLOB_B, kind: "file", size: 3 };
    await repository.publish(
      gitlabSnapshot({ "vault/keep.md": kept, "vault/gone.md": gone }),
      [changeWrite("keep.md", "edited", kept), { path: "gone.md", before: gone }],
      TXN,
    );
    const body = JSON.parse(transport.calls.find((call) => call.method === "POST")?.body ?? "{}") as {
      actions: { action: string; file_path: string }[];
    };
    expect(body.actions).toEqual([
      { action: "update", file_path: "vault/keep.md", content: expect.any(String), encoding: "base64" },
      { action: "delete", file_path: "vault/gone.md" },
    ]);
  });

  it("never writes to the configured target branch", async () => {
    const transport = gitlabWriteTransport();
    const repository = createRepository(gitlabConnection(), transport, token);
    await repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN);
    for (const call of transport.calls) {
      if (call.method !== "POST") continue;
      const body = JSON.parse(call.body ?? "{}") as { branch?: string };
      expect(body.branch).not.toBe("main");
      expect(body.branch?.startsWith("ugs-sync/")).toBe(true);
    }
    expect(transport.paths().some((path) => /\/repository\/(files|commits)\/.*(main)/.test(path))).toBe(false);
  });

  it("offers a merge-request link on the configured instance", async () => {
    const transport = gitlabWriteTransport();
    const repository = createRepository(
      gitlabConnection({ baseUrl: "https://git.example.com/gitlab" }),
      new FakeTransport((recorded) => {
        const path = recorded.url.pathname;
        if (path === "/gitlab/api/v4/projects/group%2Fsub%2Fvault") return gitlabIdentityResponse();
        if (path.endsWith("/repository/branches/ugs-sync%2F" + TXN)) return json(404, { message: "404" });
        if (path === "/gitlab/api/v4/projects/777/repository/commits" && recorded.method === "POST") {
          return json(201, {
            id: "7".repeat(40),
            message: `Universal Gitless Sync\n\n${transactionTrailer(TXN)}`,
            parent_ids: [GL_HEAD],
          });
        }
        if (path.endsWith("/repository/commits")) return json(200, []);
        return json(404, {});
      }),
      token,
    );
    const publication = await repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN);
    expect(publication.reviewUrl).toBe(
      `https://git.example.com/gitlab/group/sub/vault/-/merge_requests/new` +
        `?merge_request%5Bsource_branch%5D=ugs-sync%2F${TXN}` +
        `&merge_request%5Btarget_branch%5D=main`,
    );
    void transport;
  });

  it("reports review mode for the repository adapter", () => {
    const repository = createRepository(gitlabConnection(), gitlabWriteTransport(), token);
    expect(repository.mode).toBe("review");
  });

  it("refuses to stage into a public repository", async () => {
    const transport = gitlabWriteTransport({ visibility: "public" });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN), "permission");
    expect(transport.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("refuses to stage in read-only mode", async () => {
    const transport = gitlabWriteTransport();
    const repository = createRepository(gitlabConnection({ access: "read" }), transport, token);
    await expectSyncError(repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN), "permission");
    expect(transport.calls).toHaveLength(0);
  });

  it("verifies the returned parent and refuses a mis-parented staging commit", async () => {
    const transport = gitlabWriteTransport({
      commit: () =>
        json(201, {
          id: "7".repeat(40),
          message: `Universal Gitless Sync\n\n${transactionTrailer(TXN)}`,
          parent_ids: ["3".repeat(40)],
        }),
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN), "unknown-write");
  });

  it("verifies the returned trailer and refuses a mismatched message", async () => {
    const transport = gitlabWriteTransport({
      commit: () => json(201, { id: "7".repeat(40), message: "unrelated", parent_ids: [GL_HEAD] }),
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN), "unknown-write");
  });

  it("reports 5xx during staging as unknown-write and does not retry", async () => {
    const transport = gitlabWriteTransport({ commit: () => json(502, {}) });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN), "unknown-write");
    expect(transport.calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("reports a thrown transport error during staging as unknown-write", async () => {
    let posts = 0;
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      if (path.includes("/repository/branches/")) return json(404, { message: "404" });
      if (recorded.method === "POST") {
        posts += 1;
        throw new Error("network down");
      }
      return json(404, {});
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN), "unknown-write");
    expect(posts).toBe(1);
  });

  it("returns the existing staging commit instead of forcing a duplicate branch", async () => {
    const oid = "5".repeat(40);
    const transport = gitlabWriteTransport({
      existingBranch: () => json(200, { name: `ugs-sync/${TXN}`, commit: { id: oid } }),
      commitLookup: () =>
        json(200, {
          id: oid,
          message: `Universal Gitless Sync\n\n${transactionTrailer(TXN)}`,
          parent_ids: [GL_HEAD],
        }),
      commit: () => {
        throw new Error("must not create a second commit");
      },
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    const publication = await repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN);
    expect(publication.oid).toBe(oid);
    expect(transport.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("refuses to treat a same-named branch with a different parent as its own", async () => {
    const oid = "5".repeat(40);
    const transport = gitlabWriteTransport({
      existingBranch: () => json(200, { name: `ugs-sync/${TXN}`, commit: { id: oid } }),
      commitLookup: () =>
        json(200, { id: oid, message: `Universal Gitless Sync\n\n${transactionTrailer(TXN)}`, parent_ids: ["8".repeat(40)] }),
      commit: () => json(409, { message: "branch already exists" }),
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN), "conflict");
  });

  it("offers the merge-request link on a self-managed instance and never cross-host", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/api/v4/projects/group%2Fsub%2Fvault") {
        return gitlabIdentityResponse({ web_url: "https://gitlab.com/group/sub/vault" });
      }
      if (path.includes("/repository/branches/")) return json(404, {});
      if (recorded.method === "POST") {
        return json(201, {
          id: "7".repeat(40),
          message: `Universal Gitless Sync\n\n${transactionTrailer(TXN)}`,
          parent_ids: [GL_HEAD],
        });
      }
      return json(200, []);
    });
    const repository = createRepository(gitlabConnection({ baseUrl: "https://git.example.com" }), transport, token);
    const publication = await repository.publish(gitlabSnapshot(), [changeWrite("a.md", "x")], TXN);
    // The configured instance wins; the server-supplied gitlab.com url is not used.
    expect(publication.reviewUrl?.startsWith("https://git.example.com/group/sub/vault/-/merge_requests/new")).toBe(true);
  });
});

describe("GitLab findPublication", () => {
  it("finds the deterministic staging branch commit with an exact id and parent", async () => {
    const oid = "6".repeat(40);
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      if (path.endsWith(`/repository/branches/ugs-sync%2F${TXN}`)) {
        return json(200, { name: `ugs-sync/${TXN}`, commit: { id: oid } });
      }
      if (path === `/api/v4/projects/777/repository/commits/${oid}`) {
        return json(200, {
          id: oid,
          message: `Universal Gitless Sync\n\n${transactionTrailer(TXN)}`,
          parent_ids: [GL_HEAD],
        });
      }
      return json(404, {});
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    const publication = await repository.findPublication(TXN, GL_HEAD, "777");
    expect(publication?.oid).toBe(oid);
    expect(publication?.mode).toBe("review");
    expect(publication?.reviewUrl).toContain("/-/merge_requests/new");
  });

  it("returns null when the deterministic branch does not exist", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      return json(404, {});
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    expect(await repository.findPublication(TXN, GL_HEAD, "777")).toBeNull();
  });

  it("returns null when the parent differs even though the id matches", async () => {
    const oid = "6".repeat(40);
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      if (path.endsWith(`/repository/branches/ugs-sync%2F${TXN}`)) return json(200, { commit: { id: oid } });
      if (path.endsWith("/repository/commits")) return json(200, []);
      return json(200, { id: oid, message: `Sync\n\n${transactionTrailer(TXN)}`, parent_ids: ["0".repeat(40)] });
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    expect(await repository.findPublication(TXN, GL_HEAD, "777")).toBeNull();
  });

  it("returns null for a different repository id", async () => {
    const transport = new FakeTransport((recorded) =>
      recorded.url.pathname.endsWith("/projects/group%2Fsub%2Fvault")
        ? gitlabIdentityResponse()
        : json(404, {}),
    );
    const repository = createRepository(gitlabConnection(), transport, token);
    expect(await repository.findPublication(TXN, GL_HEAD, "123")).toBeNull();
  });

  it("scans history when the branch tip is a later commit", async () => {
    const tip = "8".repeat(40);
    const target = "6".repeat(40);
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      if (path.endsWith(`/repository/branches/ugs-sync%2F${TXN}`)) return json(200, { commit: { id: tip } });
      if (path === `/api/v4/projects/777/repository/commits/${tip}`) {
        return json(200, { id: tip, message: `later\n\n${transactionTrailer(TXN2)}`, parent_ids: [GL_HEAD] });
      }
      if (path.endsWith("/repository/commits") && recorded.method === "GET") {
        return json(200, [
          { id: tip, message: `later\n\n${transactionTrailer(TXN2)}`, parent_ids: [GL_HEAD] },
          { id: target, message: `Sync\n\n${transactionTrailer(TXN)}`, parent_ids: [GL_HEAD] },
        ]);
      }
      if (path === `/api/v4/projects/777/repository/commits/${target}`) {
        return json(200, { id: target, message: `Sync\n\n${transactionTrailer(TXN)}`, parent_ids: [GL_HEAD] });
      }
      return json(404, {});
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    const publication = await repository.findPublication(TXN, GL_HEAD, "777");
    expect(publication?.oid).toBe(target);
  });
});

/* ------------------------------------------------------------------ */
/* Read-only access and link safety                                    */
/* ------------------------------------------------------------------ */

describe("read-only access", () => {
  it("allows a public GitHub repository to be read but never published", async () => {
    const transport = githubReadTransport({ repository: githubRepo({ private: false }) });
    const repository = createRepository(githubConnection({ access: "read" }), transport, token);
    const snapshot = await repository.snapshot();
    expect(snapshot.repository.private).toBe(false);
    expect(snapshot.entries.size).toBe(1);

    await expectSyncError(repository.publish(snapshot, [changeWrite("new.md", "x")], TXN), "permission");
  });
});

describe("GitLab link parsing", () => {
  const expectedPath = "/api/v4/projects/777/repository/tree";

  it("accepts a well-formed same-origin next link", () => {
    const link = `<https://gitlab.com${expectedPath}?ref=${GL_HEAD}&recursive=true&per_page=100&page=2>; rel="next", ` +
      `<https://gitlab.com${expectedPath}?ref=${GL_HEAD}&page=9>; rel="last"`;
    expect(parseNextPageFromLink(link, "https://gitlab.com", expectedPath, GL_HEAD)).toBe(2);
  });

  it("rejects cross-origin, wrong-path, unpinned and extra-parameter links", () => {
    const cases = [
      `<https://evil.example${expectedPath}?ref=${GL_HEAD}&page=2>; rel="next"`,
      `<https://gitlab.com/api/v4/projects/888/repository/tree?ref=${GL_HEAD}&page=2>; rel="next"`,
      `<https://gitlab.com${expectedPath}?ref=main&page=2>; rel="next"`,
      `<https://gitlab.com${expectedPath}?ref=${GL_HEAD}&page=2&redirect=https://evil.example>; rel="next"`,
      `<http://gitlab.com${expectedPath}?ref=${GL_HEAD}&page=2>; rel="next"`,
      `<https://gitlab.com${expectedPath}?ref=${GL_HEAD}&page=0>; rel="next"`,
      `<https://gitlab.com${expectedPath}?ref=${GL_HEAD}&page=abc>; rel="next"`,
    ];
    for (const link of cases) {
      expect(parseNextPageFromLink(link, "https://gitlab.com", expectedPath, GL_HEAD)).toBeUndefined();
    }
  });

  it("exposes the deterministic staging branch name", () => {
    expect(gitlabStagingBranchName(TXN)).toBe(`ugs-sync/${TXN}`);
  });
});

/* ------------------------------------------------------------------ */
/* Auth surface                                                        */
/* ------------------------------------------------------------------ */

describe("error typing and write safety", () => {
  it("maps a 408 during a read to network but during a write to unknown-write", async () => {
    const readTransport = new FakeTransport(() => json(408, {}));
    const reader = createRepository(githubConnection(), readTransport, token);
    await expectSyncError(reader.snapshot(), "network");

    const writeTransport = githubWriteTransport({ mutation: () => json(408, {}) });
    const writer = createRepository(githubConnection(), writeTransport, token);
    await expectSyncError(writer.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN), "unknown-write");
  });

  it("maps 429 on a write without retrying", async () => {
    const transport = githubWriteTransport({ mutation: () => json(429, {}, { "retry-after": "2" }) });
    const repository = createRepository(githubConnection(), transport, token);
    const error = await expectSyncError(
      repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN),
      "rate-limit",
    );
    expect(error.retryAfterMs).toBe(2000);
    expect(transport.calls.filter((call) => call.url.pathname === "/graphql")).toHaveLength(1);
  });

  it("maps 404 on a write to not-found and 422 to conflict", async () => {
    for (const [status, code] of [[404, "not-found"], [422, "conflict"], [409, "conflict"]] as const) {
      const transport = githubWriteTransport({ mutation: () => json(status, {}) });
      const repository = createRepository(githubConnection(), transport, token);
      await expectSyncError(repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN), code);
    }
  });

  it("refuses a client-side redirect signal instead of following it", async () => {
    const transport = new FakeTransport(() =>
      json(302, {}, { location: "https://evil.example/steal" }),
    );
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.snapshot(), "protocol");
    expect(transport.calls.every((call) => call.url.origin === "https://api.github.com")).toBe(true);
  });

  it("rejects a non-JSON success body on a read", async () => {
    const transport = new FakeTransport(() => ({
      status: 200,
      headers: { "content-type": "text/html" },
      bytes: new TextEncoder().encode("<html>proxy error</html>"),
    }));
    const repository = createRepository(githubConnection(), transport, token);
    await expectSyncError(repository.snapshot(), "protocol");
  });

  it("keeps the transaction id out of the branch name on GitHub", async () => {
    const transport = githubWriteTransport();
    const repository = createRepository(githubConnection(), transport, token);
    await repository.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN);
    const body = JSON.parse(transport.calls.find((c) => c.url.pathname === "/graphql")?.body ?? "{}") as {
      variables: { input: { branch: { branchName: string } } };
    };
    expect(body.variables.input.branch.branchName).toBe("main");
  });

  it("never sends a body on read requests", async () => {
    const transport = githubReadTransport();
    const repository = createRepository(githubConnection(), transport, token);
    await repository.snapshot();
    for (const call of transport.calls) expect(call.method).toBe("GET");
  });
});

describe("engine integration boundary", () => {
  // The engine owns the vault<->repository prefix and passes full repository
  // paths in RemoteChange.path (see src/repository.ts, which pins prefix:"").
  // These tests lock that convention down so a future prefix change cannot
  // double-apply the directory.
  it("writes full repository paths unchanged when the adapter is bound with an empty prefix", async () => {
    const transport = githubWriteTransport();
    const repository = createRepository(githubConnection({ prefix: "" }), transport, token);
    await repository.publish(
      snapshotFixture(),
      [changeWrite("notes/deep/a.md", "x")],
      TXN,
    );
    const body = JSON.parse(transport.calls.find((c) => c.url.pathname === "/graphql")?.body ?? "{}") as {
      variables: { input: { fileChanges: { additions: { path: string }[] } } };
    };
    expect(body.variables.input.fileChanges.additions.map((item) => item.path)).toEqual(["notes/deep/a.md"]);
  });

  it("applies the prefix exactly once when the adapter is bound to a directory", async () => {
    // When a prefix is bound, snapshot entries and RemoteChange paths are BOTH
    // relative to that directory; the adapter re-applies the prefix on write.
    const transport = gitlabWriteTransport();
    const repository = createRepository(gitlabConnection({ prefix: "vault" }), transport, token);
    const entry: RemoteEntry = { path: "a.md", oid: BLOB_A, kind: "file", size: 5 };
    await repository.publish(
      gitlabSnapshot({ "vault/a.md": entry }),
      [{ path: "a.md", before: entry, bytes: new TextEncoder().encode("hello") }],
      TXN,
    );
    const body = JSON.parse(transport.calls.find((call) => call.method === "POST")?.body ?? "{}") as {
      actions: { file_path: string }[];
    };
    expect(body.actions[0]?.file_path).toBe("vault/a.md");
  });

  it("projects an empty-prefix snapshot with repository-relative paths intact", async () => {
    const transport = githubReadTransport({
      tree: [
        { path: "notes/a.md", type: "blob", mode: "100644", sha: BLOB_A, size: 5 },
        { path: "root.md", type: "blob", mode: "100644", sha: BLOB_B, size: 3 },
      ],
    });
    const repository = createRepository(githubConnection({ prefix: "" }), transport, token);
    const snapshot = await repository.snapshot();
    expect([...snapshot.entries.keys()].sort()).toEqual(["notes/a.md", "root.md"]);
  });
});

describe("remote history and publication integration", () => {
  it("requires an identical merge-base OID for GitHub fast-forward history", async () => {
    let status = "ahead";
    const newer = "7".repeat(40);
    const transport = new FakeTransport((recorded) => {
      if (recorded.url.pathname === "/repos/acme/vault") return json(200, githubRepo());
      expect(recorded.url.pathname).toBe(`/repos/acme/vault/compare/${HEAD}...${newer}`);
      return json(200, { status, merge_base_commit: { sha: HEAD } });
    });
    const repo = createRepository(githubConnection(), transport, token);
    expect(await repo.isAncestor?.(HEAD, newer, "4242")).toBe(true);
    status = "diverged";
    expect(await repo.isAncestor?.(HEAD, newer, "4242")).toBe(false);
  });

  it("sends only pinned OIDs to the numeric GitLab project merge-base endpoint", async () => {
    const newer = "7".repeat(40);
    let base = GL_HEAD;
    const transport = new FakeTransport(recorded => {
      if (recorded.url.pathname.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      expect(recorded.url.pathname).toBe("/api/v4/projects/777/repository/merge_base");
      expect(recorded.url.searchParams.getAll("refs[]")).toEqual([GL_HEAD, newer]);
      return json(200, { id: base });
    });
    const repo = createRepository(gitlabConnection(), transport, token);
    expect(await repo.isAncestor?.(GL_HEAD, newer, "777")).toBe(true);
    base = "8".repeat(40);
    expect(await repo.isAncestor?.(GL_HEAD, newer, "777")).toBe(false);
  });

  it("never treats a generic GraphQL execution error as proof of a rejected write", async () => {
    const transport = githubWriteTransport({ mutation: () => json(200, { data: null, errors: [{ type: "INTERNAL", message: "execution failed" }] }) });
    const repo = createRepository(githubConnection(), transport, token);
    await expectSyncError(repo.publish(snapshotFixture(), [changeWrite("a.md", "x")], TXN), "unknown-write");
  });

  it("walks short GitLab pages with identical blob IDs when a proxy drops headers", async () => {
    const transport = new FakeTransport(recorded => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse();
      if (path.endsWith("/branches/main")) return json(200, { commit: { id: GL_HEAD } });
      const page = Number(recorded.url.searchParams.get("page"));
      const entry = { id: BLOB_A, path: `path-${page}.md`, type: "blob", mode: "100644" };
      return json(200, page < 3 ? [entry] : []);
    });
    const repo = createRepository(gitlabConnection(), transport, token);
    expect([...(await repo.snapshot()).entries.keys()]).toEqual(["path-1.md", "path-2.md"]);
    expect(transport.calls.filter(call => call.url.pathname.endsWith("/tree"))).toHaveLength(3);
  });

  it("rechecks GitLab visibility before sending a staging write", async () => {
    let visibility = "private";
    const transport = new FakeTransport(recorded => {
      const path = recorded.url.pathname;
      if (path.endsWith("/projects/group%2Fsub%2Fvault")) return gitlabIdentityResponse({ visibility });
      if (path.endsWith("/branches/main")) return json(200, { commit: { id: GL_HEAD } });
      return json(200, []);
    });
    const repo = createRepository(gitlabConnection(), transport, token);
    const snapshot = await repo.snapshot();
    visibility = "public";
    await expectSyncError(repo.publish(snapshot, [changeWrite("a.md", "x")], TXN), "permission");
    expect(transport.calls.filter(call => call.method === "POST")).toHaveLength(0);
  });
});

describe("token handling", () => {
  it("maps a token provider failure to auth before any request", async () => {
    const transport = githubReadTransport();
    const repository = createRepository(githubConnection(), transport, async () => {
      throw new Error("refresh failed");
    });
    await expectSyncError(repository.snapshot(), "auth");
    expect(transport.calls).toHaveLength(0);
  });

  it("maps an empty token to auth", async () => {
    const transport = githubReadTransport();
    const repository = createRepository(githubConnection(), transport, async () => "   ");
    await expectSyncError(repository.snapshot(), "auth");
    expect(transport.calls).toHaveLength(0);
  });

  it("maps 401 to auth and 403 to permission", async () => {
    for (const [status, code] of [[401, "auth"], [403, "permission"]] as const) {
      const transport = new FakeTransport(() => json(status, { message: "nope" }));
      const repository = createRepository(githubConnection(), transport, token);
      await expectSyncError(repository.snapshot(), code);
    }
  });

  it("maps rate limiting with retry metadata", async () => {
    const transport = new FakeTransport(() =>
      json(429, { message: "slow down" }, { "retry-after": "5" }),
    );
    const repository = createRepository(githubConnection(), transport, token);
    const error = await expectSyncError(repository.snapshot(), "rate-limit");
    expect(error.retryAfterMs).toBe(5000);
    expect(header({ status: 429, headers: { "Retry-After": "5" }, bytes: new Uint8Array() }, "retry-after")).toBe("5");
  });
});
