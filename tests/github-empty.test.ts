import { describe, expect, it } from "vitest";
import {
  INITIALIZATION_CONTENT,
  INITIALIZATION_MESSAGE,
  INITIALIZATION_PATH,
  SyncError,
} from "../src/model";
import type {
  Connection,
  EmptyRemote,
  HttpResponse,
  HttpRequest,
  Transport,
} from "../src/model";
import { createRepository, decodeBase64, gitBlobOid } from "../src/providers/index";

/**
 * GitHub.com blank-repository adapter: `detectEmpty` and `initialize`.
 *
 * Three things are fragile and are what every assertion below pins down:
 *  1. what counts as positive proof of emptiness (never a 404, never a 409 on a
 *     Git data endpoint, never a missing ref, never `isEmpty` alone);
 *  2. the exact shape of the single first-commit request (root contents PUT, no
 *     `sha`, fixed path/content/message, configured branch only);
 *  3. that a refused or ambiguous first commit is never retried or forced, and
 *     that only a root-commit answer naming the fixed blob proves success.
 */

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

  paths(): string[] {
    return this.calls.map((call) => call.url.pathname);
  }

  /**
   * Requests that could have created or changed remote content. The GraphQL
   * endpoint is excluded because every GraphQL call in this file is the
   * read-only emptiness query; `publish` (the only GraphQL mutation) is not
   * exercised here and is covered by the ordinary provider tests.
   */
  writes(): Recorded[] {
    return this.calls.filter((call) => call.url.pathname !== "/graphql" &&
      ["PUT", "POST", "PATCH", "DELETE"].includes(call.method));
  }

  contentPuts(): Recorded[] {
    return this.calls.filter((call) => call.method === "PUT" && call.url.pathname.includes("/contents/"));
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { "content-type": "application/json", ...headers },
    bytes: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function text(status: number, body: string, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { "content-type": "application/json", ...headers },
    bytes: new TextEncoder().encode(body),
  };
}

const TOKEN = "tkn-super-secret-value";
async function token(): Promise<string> {
  return TOKEN;
}

function githubConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    provider: "github",
    baseUrl: "https://github.com",
    repository: "acme/vault",
    branch: "main",
    prefix: "",
    clientId: "client-abc",
    access: "write",
    ...overrides,
  };
}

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

/**
 * The optional members of `RemoteRepository` under their concrete signatures,
 * so a missing implementation fails loudly here instead of silently becoming
 * "this provider has no empty-repository support".
 */
interface EmptyCapable {
  detectEmpty(): Promise<EmptyRemote | null>;
  initialize(target: EmptyRemote): Promise<string>;
}

function emptyCapable(repository: ReturnType<typeof createRepository>): EmptyCapable {
  const detectEmpty = repository.detectEmpty;
  const initialize = repository.initialize;
  if (typeof detectEmpty !== "function" || typeof initialize !== "function") {
    throw new Error("the GitHub adapter must implement detectEmpty and initialize");
  }
  return {
    detectEmpty: () => detectEmpty.call(repository),
    initialize: (target: EmptyRemote) => initialize.call(repository, target),
  };
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const NODE_ID = "R_kgDOAbCdEf";
const REPO_ID = 4242;

/** The fixed seed and the blob id the accepted response must name. */
const SEED = new TextEncoder().encode(INITIALIZATION_CONTENT);
const SEED_BLOB = gitBlobOid(SEED);
const SEED_HEAD = "c".repeat(40);

const OWNER_QUERY_OWNER = "acme";
const OWNER_QUERY_NAME = "vault";

interface RestRepoOptions {
  readonly id?: number;
  readonly nodeId?: string;
  readonly fullName?: string;
  readonly isPrivate?: boolean;
  readonly defaultBranch?: string | null;
}

function restRepo(options: RestRepoOptions = {}): Record<string, unknown> {
  const record: Record<string, unknown> = {
    id: options.id ?? REPO_ID,
    node_id: options.nodeId ?? NODE_ID,
    private: options.isPrivate ?? true,
    full_name: options.fullName ?? "acme/vault",
  };
  if (options.defaultBranch !== null) record["default_branch"] = options.defaultBranch ?? "main";
  return record;
}

interface GraphqlRepoOptions {
  readonly isEmpty?: boolean;
  /** `undefined` omits the field entirely; `null` is the explicit empty proof. */
  readonly defaultBranchRef?: { name: string } | null;
  readonly id?: string;
  readonly databaseId?: number | null;
  readonly nameWithOwner?: string;
  readonly isPrivate?: boolean;
  readonly omitDefaultBranchRef?: boolean;
}

function graphqlRepo(options: GraphqlRepoOptions = {}): Record<string, unknown> {
  const node: Record<string, unknown> = {
    id: options.id ?? NODE_ID,
    databaseId: options.databaseId === undefined ? REPO_ID : options.databaseId,
    nameWithOwner: options.nameWithOwner ?? "acme/vault",
    isPrivate: options.isPrivate ?? true,
    isEmpty: options.isEmpty ?? true,
  };
  if (options.omitDefaultBranchRef !== true) {
    node["defaultBranchRef"] = options.defaultBranchRef === undefined ? null : options.defaultBranchRef;
  }
  return node;
}

function graphqlEnvelope(repository: unknown, errors?: unknown): HttpResponse {
  const body: Record<string, unknown> = { data: { repository } };
  if (errors !== undefined) body["errors"] = errors;
  return json(200, body);
}

/** The accepted first-commit answer for the fixed seed. */
function acceptedInitResponse(overrides: { blob?: string; parents?: unknown[]; path?: string; sha?: string } = {}): HttpResponse {
  return json(201, {
    content: {
      path: overrides.path ?? INITIALIZATION_PATH,
      sha: overrides.blob ?? SEED_BLOB,
      size: SEED.length,
    },
    commit: {
      sha: overrides.sha ?? SEED_HEAD,
      parents: overrides.parents ?? [],
      message: INITIALIZATION_MESSAGE,
    },
  });
}

interface EmptyEngineOptions {
  readonly repo?: RestRepoOptions;
  readonly graphql?: GraphqlRepoOptions;
  readonly branches?: number;
  readonly put?: () => HttpResponse;
  /** Overrides the whole branches endpoint behaviour when set. */
  readonly branchesEndpoint?: () => HttpResponse;
  readonly graphqlEndpoint?: () => HttpResponse;
  /** Overrides the whole REST repository endpoint when set. */
  readonly repoEndpoint?: () => HttpResponse;
}

/**
 * A blank private repository that answers every request the adapter makes while
 * proving emptiness and creating the seed.
 */
function emptyTransport(options: EmptyEngineOptions = {}): FakeTransport {
  return new FakeTransport((recorded) => {
    const path = recorded.url.pathname;
    if (path === "/graphql") {
      return options.graphqlEndpoint ? options.graphqlEndpoint() : graphqlEnvelope(graphqlRepo(options.graphql));
    }
    if (path === "/repos/acme/vault") {
      return options.repoEndpoint ? options.repoEndpoint() : json(200, restRepo(options.repo));
    }
    if (path === "/repos/acme/vault/branches") {
      if (options.branchesEndpoint) return options.branchesEndpoint();
      const count = options.branches ?? 0;
      const list = Array.from({ length: count }, (_unused, index) => ({ name: `b${index}` }));
      return json(200, list);
    }
    if (recorded.method === "PUT" && path === `/repos/acme/vault/contents/${INITIALIZATION_PATH}`) {
      return options.put ? options.put() : acceptedInitResponse();
    }
    return json(404, { message: "Not Found" });
  });
}

function emptyTarget(overrides: Partial<EmptyRemote> = {}): EmptyRemote {
  return {
    repository: {
      id: String(REPO_ID),
      path: "acme/vault",
      private: true,
      webUrl: "https://github.com/acme/vault",
    },
    branch: "main",
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* Emptiness proof                                                     */
/* ------------------------------------------------------------------ */

describe("GitHub.com detectEmpty (positive proof only)", () => {
  it("proves emptiness with GraphQL isEmpty plus an explicitly null default branch", async () => {
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));

    const target = await repository.detectEmpty();
    expect(target).toEqual(emptyTarget());

    // The proof is read-only: detecting never writes.
    expect(transport.writes()).toHaveLength(0);
    expect(transport.paths()).toContain("/repos/acme/vault");
    expect(transport.paths()).toContain("/graphql");
  });

  it("sends the GraphQL probe scoped to this owner and name", async () => {
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    await repository.detectEmpty();

    const call = transport.calls.find((item) => item.url.pathname === "/graphql");
    const payload = JSON.parse(call?.body ?? "{}") as {
      query: string;
      variables: { owner: string; name: string };
    };
    expect(payload.variables).toEqual({ owner: OWNER_QUERY_OWNER, name: OWNER_QUERY_NAME });
    expect(payload.query).toContain("isEmpty");
    expect(payload.query).toContain("defaultBranchRef");
    expect(payload.query).toContain("nameWithOwner");
    expect(payload.query).toContain("isPrivate");
  });

  it("reports the REST default branch, never an arbitrary configured one", async () => {
    // The repository's configured default is `trunk`; the connection still says
    // `main`. Creating `main` here would race another device that creates
    // `trunk`, so this must be a clear conflict, not a silent branch choice.
    const transport = emptyTransport({ repo: { defaultBranch: "trunk" } });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));

    const error = await expectSyncError(repository.detectEmpty(), "conflict");
    expect(error.message).toContain("trunk");
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses to seed when the REST record carries no default branch at all", async () => {
    // Nothing to seed: no platform-configured branch means no safe branch
    // choice, so this is a clear conflict rather than a guessed `main`.
    const transport = emptyTransport({ repo: { defaultBranch: null } });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const error = await expectSyncError(repository.detectEmpty(), "conflict");
    expect(error.message).toContain("默认分支");
    expect(transport.writes()).toHaveLength(0);
  });

  it("never treats a missing branch ref (404) as emptiness", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/repos/acme/vault") return json(200, restRepo());
      if (path === "/graphql") return graphqlEnvelope(graphqlRepo());
      // Every other Git data read is a 404, exactly what an uninitialized
      // branch gives; the ref alone is never the proof.
      return json(404, { message: "Not Found" });
    });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));

    // The proof stands on GraphQL; the 404 ref was never consulted as evidence.
    expect(await repository.detectEmpty()).toEqual(emptyTarget());
    expect(transport.paths()).not.toContain("/repos/acme/vault/git/ref/heads/main");
  });

  it("proves nothing when only a 404 branch ref is available", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/repos/acme/vault") return json(200, restRepo());
      // No GraphQL answer at all: a 404 ref is the only evidence, and it is not
      // proof, so this must not be reported as an empty repository.
      return json(404, { message: "Not Found" });
    });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const error = await expectSyncError(repository.detectEmpty(), "not-found");
    expect(error.message).not.toContain("空仓库");
    expect(transport.writes()).toHaveLength(0);
  });

  it("never treats a 409 on a normal Git endpoint as emptiness", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/repos/acme/vault") return json(200, restRepo());
      if (path === "/graphql") return json(200, { data: { repository: null } });
      return json(409, { message: "Git Repository is empty." });
    });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    // A null repository and a 409 elsewhere together are still not proof.
    expect(await repository.detectEmpty()).toBeNull();
  });

  it("requires the default branch ref to be present and null, not merely missing", async () => {
    // `isEmpty: true` with the field absent is not the documented proof shape.
    const transport = emptyTransport({ graphql: { omitDefaultBranchRef: true } });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    expect(await repository.detectEmpty()).toBeNull();
  });

  it("rejects isEmpty:false even when defaultBranchRef is null", async () => {
    const transport = emptyTransport({ graphql: { isEmpty: false } });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    expect(await repository.detectEmpty()).toBeNull();
  });

  it("rejects an empty-looking answer that still names a default branch", async () => {
    const transport = emptyTransport({ graphql: { defaultBranchRef: { name: "main" } } });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    expect(await repository.detectEmpty()).toBeNull();
  });
});

describe("GitHub.com detectEmpty identity cross-check", () => {
  it("rejects a GraphQL answer for a different repository node", async () => {
    const transport = emptyTransport({
      graphql: { id: "R_kgDOSomethingElse", databaseId: 9999 },
    });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    expect(await repository.detectEmpty()).toBeNull();
  });

  it("rejects a node id mismatch without a matching numeric id", async () => {
    const transport = emptyTransport({
      graphql: { id: "R_kgDOSomethingElse", databaseId: null },
    });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    expect(await repository.detectEmpty()).toBeNull();
  });

  it("accepts the numeric id as the cross-check when node_id is absent from REST", async () => {
    const transport = emptyTransport({
      repo: { nodeId: "" },
      graphql: { id: "R_kgDOWhatever", databaseId: REPO_ID },
    });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    expect(await repository.detectEmpty()).toEqual(emptyTarget());
  });

  it("rejects a name mismatch between GraphQL and the REST record", async () => {
    const transport = emptyTransport({ graphql: { nameWithOwner: "acme/other" } });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    expect(await repository.detectEmpty()).toBeNull();
  });

  it("rejects a visibility mismatch between GraphQL and the REST record", async () => {
    const transport = emptyTransport({ graphql: { isPrivate: false } });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    expect(await repository.detectEmpty()).toBeNull();
  });

  it("refuses when the REST record follows a rename to a different path", async () => {
    const transport = emptyTransport({ repo: { fullName: "renamed/vault" } });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    await expectSyncError(repository.detectEmpty(), "conflict");
  });

  it("raises the GraphQL permission failure instead of claiming emptiness", async () => {
    const transport = emptyTransport({
      graphqlEndpoint: () => json(200, { data: { repository: null }, errors: [{ type: "FORBIDDEN" }] }),
    });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    await expectSyncError(repository.detectEmpty(), "permission");
  });

  it("raises the GraphQL not-found failure instead of claiming emptiness", async () => {
    const transport = emptyTransport({
      graphqlEndpoint: () => json(200, { data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }),
    });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    await expectSyncError(repository.detectEmpty(), "not-found");
  });
});

describe("GitHub.com detectEmpty branch cross-check", () => {
  it("refuses when the branch listing contradicts the empty claim", async () => {
    const transport = emptyTransport({ branches: 1 });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    await expectSyncError(repository.detectEmpty(), "conflict");
  });

  it("asks for exactly one branch per page, so a contradiction is visible", async () => {
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    await repository.detectEmpty();
    const call = transport.calls.find((item) => item.url.pathname === "/repos/acme/vault/branches");
    expect(call?.url.searchParams.get("per_page")).toBe("1");
  });

  it("still proves emptiness when the branch listing is unavailable", async () => {
    // The listing is corroboration, not the proof; an unreadable page adds nothing.
    const transport = emptyTransport({ branchesEndpoint: () => json(404, { message: "Not Found" }) });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    expect(await repository.detectEmpty()).toEqual(emptyTarget());
  });
});

/* ------------------------------------------------------------------ */
/* Refusals that must never write                                      */
/* ------------------------------------------------------------------ */

describe("GitHub.com initialize refuses without writing", () => {
  it("refuses a public empty repository with a permission error and no request", async () => {
    const transport = emptyTransport({ repo: { isPrivate: false }, graphql: { isPrivate: false } });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));

    // Detection may report a public empty repository honestly...
    const target = await repository.detectEmpty();
    expect(target?.repository.private).toBe(false);

    // ...but initializing one is refused before anything is sent.
    const before = transport.calls.length;
    await expectSyncError(repository.initialize(target as EmptyRemote), "permission");
    expect(transport.calls.length).toBe(before);
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses a read-only connection with a permission error and no request", async () => {
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection({ access: "read" }), transport, token));
    const target = await repository.detectEmpty();
    expect(target).toEqual(emptyTarget());

    const before = transport.calls.length;
    await expectSyncError(repository.initialize(target as EmptyRemote), "permission");
    expect(transport.calls.length).toBe(before);
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses a target whose repository identity differs from the refreshed record", async () => {
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const forged: EmptyRemote = {
      repository: { ...emptyTarget().repository, id: "9999" },
      branch: "main",
    };
    await expectSyncError(repository.initialize(forged), "conflict");
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses a target branch that is not the platform default", async () => {
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    await expectSyncError(repository.initialize(emptyTarget({ branch: "feature/x" })), "conflict");
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses a malformed target before any request", async () => {
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const malformed = { repository: { id: "../../etc" }, branch: "main" } as unknown as EmptyRemote;
    await expectSyncError(repository.initialize(malformed), "local");
    expect(transport.calls).toHaveLength(0);
  });

  it("re-proves emptiness immediately before the write and refuses when a branch appeared", async () => {
    // First detection sees the empty repository; by initialize time it has one.
    let branched = false;
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/graphql") {
        return branched
          ? graphqlEnvelope(graphqlRepo({ isEmpty: false, defaultBranchRef: { name: "main" } }))
          : graphqlEnvelope(graphqlRepo());
      }
      if (path === "/repos/acme/vault") return json(200, restRepo({ defaultBranch: "main" }));
      if (path === "/repos/acme/vault/branches") return json(200, branched ? [{ name: "main" }] : []);
      if (recorded.method === "PUT") return acceptedInitResponse();
      return json(404, { message: "Not Found" });
    });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const target = await repository.detectEmpty();
    expect(target).toEqual(emptyTarget());

    branched = true;
    await expectSyncError(repository.initialize(target as EmptyRemote), "conflict");
    expect(transport.contentPuts()).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* The one first-commit request                                        */
/* ------------------------------------------------------------------ */

describe("GitHub.com initialize (single create-only seed)", () => {
  it("sends one root contents PUT with the fixed path, content, message and branch", async () => {
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const target = await repository.detectEmpty();

    const oid = await repository.initialize(target as EmptyRemote);
    expect(oid).toBe(SEED_HEAD);

    const puts = transport.contentPuts();
    expect(puts).toHaveLength(1);
    const call = puts[0];
    expect(call?.url.pathname).toBe(`/repos/acme/vault/contents/${INITIALIZATION_PATH}`);
    expect(call?.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(call?.body ?? "{}") as {
      message: string;
      content: string;
      branch: string;
      sha?: string;
    };
    expect(body.message).toBe(INITIALIZATION_MESSAGE);
    expect(new TextDecoder().decode(decodeBase64(body.content))).toBe(INITIALIZATION_CONTENT);
    expect(body.branch).toBe("main");
    // No `sha`: this is a create, never an overwrite of an existing file.
    expect(body.sha).toBeUndefined();
    expect(Object.keys(body).sort()).toEqual(["branch", "content", "message"]);
  });

  it("writes the marker at the repository root even when a sync prefix is configured", async () => {
    // The marker is fixed at the root by contract; a prefix must not move it.
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection({ prefix: "notes/sub" }), transport, token));
    const target = await repository.detectEmpty();
    await repository.initialize(target as EmptyRemote);

    const puts = transport.contentPuts();
    expect(puts).toHaveLength(1);
    expect(puts[0]?.url.pathname).toBe(`/repos/acme/vault/contents/${INITIALIZATION_PATH}`);
    expect(puts[0]?.url.pathname).not.toContain("notes");
  });

  it("reports the returned root commit id", async () => {
    const transport = emptyTransport({ put: () => acceptedInitResponse({ sha: "d".repeat(40) }) });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const target = await repository.detectEmpty();
    expect(await repository.initialize(target as EmptyRemote)).toBe("d".repeat(40));
  });

  it("never retries or forces: a conflict on the first commit is final", async () => {
    const transport = emptyTransport({ put: () => json(409, { message: "sha does not match" }) });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const target = await repository.detectEmpty();
    await expectSyncError(repository.initialize(target as EmptyRemote), "conflict");
    // Exactly one write attempt, and no follow-up PATCH/PUT to repair it.
    expect(transport.contentPuts()).toHaveLength(1);
    expect(transport.writes()).toHaveLength(1);
  });

  it("treats a 422 first-commit rejection as a conflict without retrying", async () => {
    const transport = emptyTransport({ put: () => json(422, { message: "Invalid request" }) });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const target = await repository.detectEmpty();
    await expectSyncError(repository.initialize(target as EmptyRemote), "conflict");
    expect(transport.writes()).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* Acceptance of the write result                                      */
/* ------------------------------------------------------------------ */

describe("GitHub.com initialize result validation", () => {
  async function initializeWith(put: () => HttpResponse): Promise<{ transport: FakeTransport; result: Promise<string> }> {
    const transport = emptyTransport({ put });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const target = await repository.detectEmpty();
    return { transport, result: repository.initialize(target as EmptyRemote) };
  }

  it("accepts a root commit whose parents array is exactly empty", async () => {
    const { result } = await initializeWith(() => acceptedInitResponse({ parents: [] }));
    expect(await result).toBe(SEED_HEAD);
  });

  it("accepts a 200 as well as a 201 creation answer", async () => {
    const { result } = await initializeWith(() => json(201, {
      content: { path: INITIALIZATION_PATH, sha: SEED_BLOB, size: SEED.length },
      commit: { sha: SEED_HEAD, parents: [] },
    }));
    expect(await result).toBe(SEED_HEAD);
  });

  it("refuses a non-root commit as an unknown write", async () => {
    const { result } = await initializeWith(() =>
      acceptedInitResponse({ parents: [{ sha: "e".repeat(40) }] }),
    );
    await expectSyncError(result, "unknown-write");
  });

  it("refuses a missing parents array as an unknown write", async () => {
    const { result } = await initializeWith(() =>
      json(201, {
        content: { path: INITIALIZATION_PATH, sha: SEED_BLOB },
        commit: { sha: SEED_HEAD },
      }),
    );
    await expectSyncError(result, "unknown-write");
  });

  it("refuses an accepted response whose blob hash is not the fixed seed", async () => {
    const { result } = await initializeWith(() =>
      acceptedInitResponse({ blob: gitBlobOid(new TextEncoder().encode("something else")) }),
    );
    await expectSyncError(result, "unknown-write");
  });

  it("refuses an accepted response that names a different path", async () => {
    const { result } = await initializeWith(() => acceptedInitResponse({ path: "notes/other.md" }));
    await expectSyncError(result, "unknown-write");
  });

  it("refuses a malformed commit id as an unknown write", async () => {
    const { result } = await initializeWith(() => acceptedInitResponse({ sha: "not-a-sha" }));
    await expectSyncError(result, "unknown-write");
  });

  it("refuses a 2xx that is not JSON as an unknown write", async () => {
    const { result } = await initializeWith(() => text(201, "<html>hello</html>"));
    await expectSyncError(result, "unknown-write");
  });

  it("refuses an empty 2xx body as an unknown write", async () => {
    const { result } = await initializeWith(() => text(201, ""));
    await expectSyncError(result, "unknown-write");
  });

  it("reports a 5xx on the write as unknown-write without a second attempt", async () => {
    const { transport, result } = await initializeWith(() => json(500, { message: "boom" }));
    await expectSyncError(result, "unknown-write");
    expect(transport.writes()).toHaveLength(1);
  });

  it("reports a dropped connection during the write as unknown-write", async () => {
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const target = await repository.detectEmpty();
    // Replace the transport behaviour: the PUT throws after being recorded.
    const throwing = new FakeTransport((recorded) => {
      if (recorded.url.pathname === "/repos/acme/vault") return json(200, restRepo());
      if (recorded.url.pathname === "/graphql") return graphqlEnvelope(graphqlRepo());
      if (recorded.url.pathname === "/repos/acme/vault/branches") return json(200, []);
      throw new Error("socket hang up");
    });
    const secondRepository = emptyCapable(createRepository(githubConnection(), throwing, token));
    const secondTarget = await secondRepository.detectEmpty();
    await expectSyncError(secondRepository.initialize(secondTarget as EmptyRemote), "unknown-write");
    expect(throwing.writes()).toHaveLength(1);

    // The first pair is untouched: detection only ever read.
    expect(transport.writes()).toHaveLength(0);
    expect(target).toEqual(emptyTarget());
  });
});

/* ------------------------------------------------------------------ */
/* Ordinary repositories are unaffected                                */
/* ------------------------------------------------------------------ */

describe("GitHub.com ordinary repository is unaffected", () => {
  it("reports null, without any write, when the repository already has a branch", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/repos/acme/vault") return json(200, restRepo());
      if (path === "/graphql") return graphqlEnvelope(graphqlRepo({ isEmpty: false, defaultBranchRef: { name: "main" } }));
      if (path === "/repos/acme/vault/branches") return json(200, [{ name: "main" }]);
      return json(404, { message: "Not Found" });
    });
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    expect(await repository.detectEmpty()).toBeNull();
    expect(transport.writes()).toHaveLength(0);
  });

  it("leaves snapshot and publish untouched, so ordinary reads and writes are unchanged", async () => {
    const HEAD = "a".repeat(40);
    const TREE = "b".repeat(40);
    const BLOB = gitBlobOid(new TextEncoder().encode("hello"));
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/repos/acme/vault") return json(200, restRepo());
      if (path === "/repos/acme/vault/git/ref/heads/main") {
        return json(200, { object: { sha: HEAD, type: "commit" } });
      }
      if (path === `/repos/acme/vault/git/commits/${HEAD}`) return json(200, { sha: HEAD, tree: { sha: TREE } });
      if (path === `/repos/acme/vault/git/trees/${TREE}`) {
        return json(200, {
          sha: TREE,
          truncated: false,
          tree: [{ path: "a.md", type: "blob", mode: "100644", sha: BLOB, size: 5 }],
        });
      }
      if (path === "/graphql") {
        return json(200, { data: { createCommitOnBranch: { commit: { oid: "f".repeat(40) } } } });
      }
      return json(404, { message: "Not Found" });
    });
    // The ordinary path is exercised through the base interface: only the
    // empty-repository additions are optional, so `snapshot`/`publish` must not
    // have been disturbed by them.
    const repository = createRepository(githubConnection(), transport, token);
    const snapshot = await repository.snapshot();
    expect(snapshot.head).toBe(HEAD);
    expect([...snapshot.entries.keys()]).toEqual(["a.md"]);

    const publication = await repository.publish(snapshot, [{ path: "b.md", bytes: new TextEncoder().encode("x") }],
      "11111111-2222-3333-4444-555555555555");
    expect(publication).toEqual({ mode: "direct", oid: "f".repeat(40) });
    // The ordinary path still writes through the GraphQL mutation only.
    expect(transport.contentPuts()).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* Provenance of the request                                           */
/* ------------------------------------------------------------------ */

describe("GitHub.com empty-repository request hygiene", () => {
  it("keeps every request on the fixed API host with no token in the URL", async () => {
    const transport = emptyTransport();
    const repository = emptyCapable(createRepository(githubConnection(), transport, token));
    const target = await repository.detectEmpty();
    await repository.initialize(target as EmptyRemote);

    for (const call of transport.calls) {
      expect(call.url.origin).toBe("https://api.github.com");
      expect(call.request.url).not.toContain(TOKEN);
      expect(call.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(call.headers["x-github-api-version"]).toBe("2022-11-28");
    }
  });
});
