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
import {
  createRepository,
  decodeBase64,
  gitBlobOid,
} from "../src/providers/index";

/**
 * GitLab blank-repository adapter: `detectEmpty` and `initialize`.
 *
 * The fragile parts are (1) what counts as positive proof of emptiness, (2) the
 * exact shape of the one first-commit request, and (3) that a refused write is
 * never retried or forced. Every assertion below is about one of those.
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
    const recorded: Recorded = { request, url, method: request.method ?? "GET", body: request.body, headers };
    this.calls.push(recorded);
    return this.responder(recorded, this.calls.length - 1);
  }

  paths(): string[] {
    return this.calls.map((call) => call.url.pathname);
  }

  /** Requests that could have written anything. */
  writes(): Recorded[] {
    return this.calls.filter((call) => call.method !== "GET" && call.method !== "HEAD");
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { "content-type": "application/json", ...headers },
    bytes: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function bytes(status: number, text: string, headers: Record<string, string> = {}): HttpResponse {
  return { status, headers: { "content-type": "application/json", ...headers }, bytes: new TextEncoder().encode(text) };
}

const TOKEN = "tkn-super-secret-value";
async function token(): Promise<string> {
  return TOKEN;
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

const PROJECT_PATH = "/api/v4/projects/group%2Fsub%2Fvault";
const BRANCHES_PATH = "/api/v4/projects/777/repository/branches";
const COMMITS_PATH = "/api/v4/projects/777/repository/commits";

const ROOT_COMMIT = "c".repeat(40);

/** Project metadata as GitLab renders it for a repository with no commits. */
function emptyProject(overrides: Record<string, unknown> = {}): HttpResponse {
  return json(200, {
    id: 777,
    path_with_namespace: "group/sub/vault",
    visibility: "private",
    web_url: "https://gitlab.com/group/sub/vault",
    empty_repo: true,
    default_branch: "main",
    ...overrides,
  });
}

/** Project metadata for a repository that already has branch history. */
function filledProject(overrides: Record<string, unknown> = {}): HttpResponse {
  return json(200, {
    id: 777,
    path_with_namespace: "group/sub/vault",
    visibility: "private",
    web_url: "https://gitlab.com/group/sub/vault",
    empty_repo: false,
    default_branch: "main",
    ...overrides,
  });
}

/** A successful first commit, exactly as the commits API renders one. */
function rootCommitResponse(overrides: Record<string, unknown> = {}): HttpResponse {
  return json(201, {
    id: ROOT_COMMIT,
    short_id: ROOT_COMMIT.slice(0, 11),
    title: INITIALIZATION_MESSAGE,
    message: INITIALIZATION_MESSAGE,
    parent_ids: [],
    ...overrides,
  });
}

/**
 * Serves the whole flow for a project whose metadata answers with `project`
 * and whose branch list answers with `branches`.
 */
function serve(options: {
  readonly project: HttpResponse | (() => HttpResponse);
  readonly branches?: HttpResponse;
  readonly commit?: HttpResponse | (() => HttpResponse);
}): FakeTransport {
  const projectBody = options.project;
  return new FakeTransport((recorded) => {
    const path = recorded.url.pathname;
    if (path === PROJECT_PATH) {
      return typeof projectBody === "function" ? projectBody() : projectBody;
    }
    if (path === BRANCHES_PATH) return options.branches ?? json(200, []);
    if (path === COMMITS_PATH) {
      const commit = options.commit ?? rootCommitResponse();
      return typeof commit === "function" ? commit() : commit;
    }
    return json(404, { message: "404 Not Found" });
  });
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
  throw new Error(`expected a SyncError with code ${code}`);
}

function emptyRemote(overrides: Partial<EmptyRemote> = {}): EmptyRemote {
  return {
    repository: { id: "777", path: "group/sub/vault", private: true, webUrl: "https://gitlab.com/group/sub/vault" },
    branch: "main",
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* detectEmpty: positive proof only                                    */
/* ------------------------------------------------------------------ */

describe("GitLab detectEmpty proof", () => {
  it("proves emptiness from empty_repo plus an empty branch page", async () => {
    const transport = serve({ project: emptyProject() });
    const repository = createRepository(gitlabConnection(), transport, token);

    const empty = await repository.detectEmpty?.();

    expect(empty).not.toBeNull();
    expect(empty?.repository.id).toBe("777");
    expect(empty?.repository.private).toBe(true);
    expect(empty?.branch).toBe("main");
    // The proof reads metadata and one branch page; it never assumes a head.
    expect(transport.paths()).toEqual([PROJECT_PATH, BRANCHES_PATH]);
    expect(transport.calls[1]?.url.searchParams.get("per_page")).toBe("1");
  });

  it("keeps the deployment subpath in every proof request", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === "/gitlab/api/v4/projects/group%2Fsub%2Fvault") {
        return json(200, { ...JSON.parse(new TextDecoder().decode(emptyProject().bytes)) });
      }
      if (path === "/gitlab/api/v4/projects/777/repository/branches") return json(200, []);
      return json(404, {});
    });
    const repository = createRepository(
      gitlabConnection({ baseUrl: "https://git.example.com/gitlab" }),
      transport,
      token,
    );

    await expect(repository.detectEmpty?.()).resolves.toMatchObject({ branch: "main" });
    expect(transport.calls.every((call) => call.url.origin === "https://git.example.com")).toBe(true);
    expect(transport.paths().every((path) => path.startsWith("/gitlab/api/v4/"))).toBe(true);
  });

  it("never reports empty when empty_repo is false", async () => {
    const transport = serve({ project: filledProject() });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expect(repository.detectEmpty?.()).resolves.toBeNull();
    // A filled repository stops at the metadata; no branch page is needed.
    expect(transport.paths()).toEqual([PROJECT_PATH]);
  });

  it("does not treat a missing empty_repo field as proof", async () => {
    const transport = serve({ project: emptyProject({ empty_repo: undefined }) });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expect(repository.detectEmpty?.()).resolves.toBeNull();
  });

  it("does not treat a non-boolean empty_repo as proof", async () => {
    const transport = serve({ project: emptyProject({ empty_repo: "true" }) });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expect(repository.detectEmpty?.()).resolves.toBeNull();
  });

  it("refuses when a 404 on the project suggests but does not prove emptiness", async () => {
    const transport = serve({ project: json(404, { message: "404 Project Not Found" }) });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(repository.detectEmpty?.() as Promise<unknown>, "not-found");
    // A 404 is a read failure, never an empty repository.
    expect(transport.writes()).toHaveLength(0);
  });

  it("does not treat a null default_branch alone as emptiness", async () => {
    const transport = serve({ project: emptyProject({ default_branch: null }) });
    const repository = createRepository(gitlabConnection(), transport, token);

    // `default_branch: null` with `empty_repo: false` is the ordinary shape of a
    // repository whose default branch was deleted, so it proves nothing.
    const filled = serve({ project: filledProject({ default_branch: null }) });
    const other = createRepository(gitlabConnection(), filled, token);
    await expect(other.detectEmpty?.()).resolves.toBeNull();

    // Even an empty repo needs a provider-confirmed initial branch.
    await expectSyncError(repository.detectEmpty?.() as Promise<unknown>, "conflict");
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses contradictory metadata instead of guessing", async () => {
    const transport = serve({
      project: emptyProject(),
      branches: json(200, [{ name: "main", commit: { id: ROOT_COMMIT } }]),
    });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(repository.detectEmpty?.() as Promise<unknown>, "protocol");
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses a malformed branch listing rather than reading it as empty", async () => {
    const transport = serve({ project: emptyProject(), branches: json(200, { name: "main" }) });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.detectEmpty?.() as Promise<unknown>, "protocol");
  });

  it("refuses an empty repository whose initial branch is not the configured one", async () => {
    const transport = serve({ project: emptyProject({ default_branch: "trunk" }) });
    const repository = createRepository(gitlabConnection(), transport, token);

    const error = await expectSyncError(repository.detectEmpty?.() as Promise<unknown>, "conflict");
    expect(error.message).toContain("初始分支");
    expect(transport.writes()).toHaveLength(0);
  });

  it("does not guess main or master when the provider omits the default branch", async () => {
    const transport = serve({ project: emptyProject({ default_branch: undefined }) });
    for (const branch of ["main", "master"]) {
      const repo = createRepository(gitlabConnection({ branch }), transport, token);
      await expectSyncError(repo.detectEmpty?.() as Promise<unknown>, "conflict");
    }
    expect(transport.writes()).toHaveLength(0);
  });

  it("still reports emptiness for a public repository so the caller can explain", async () => {
    const transport = serve({ project: emptyProject({ visibility: "public" }) });
    const repository = createRepository(gitlabConnection(), transport, token);

    const empty = await repository.detectEmpty?.();
    expect(empty?.repository.private).toBe(false);
    // The refusal belongs to the only writing path.
    expect(transport.writes()).toHaveLength(0);
  });

  it("still reports emptiness for a read-only connection", async () => {
    const transport = serve({ project: emptyProject() });
    const repository = createRepository(gitlabConnection({ access: "read" }), transport, token);

    await expect(repository.detectEmpty?.()).resolves.toMatchObject({ branch: "main" });
    expect(transport.writes()).toHaveLength(0);
  });

  it("re-reads the metadata on every proof instead of caching it", async () => {
    let call = 0;
    const transport = serve({
      project: () => {
        call += 1;
        return call === 1 ? emptyProject() : filledProject();
      },
    });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expect(repository.detectEmpty?.()).resolves.toMatchObject({ branch: "main" });
    await expect(repository.detectEmpty?.()).resolves.toBeNull();
    expect(transport.calls.filter((entry) => entry.url.pathname === PROJECT_PATH)).toHaveLength(2);
  });

  it("never reads a tree or a branch head while proving emptiness", async () => {
    const transport = serve({ project: emptyProject() });
    const repository = createRepository(gitlabConnection(), transport, token);
    await repository.detectEmpty?.();

    expect(transport.paths().some((path) => path.includes("/repository/tree"))).toBe(false);
    expect(transport.paths().some((path) => path.includes("/repository/branches/"))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* initialize: the one narrow first-commit request                     */
/* ------------------------------------------------------------------ */

describe("GitLab initialize request shape", () => {
  it("sends exactly one create action with no start ref and force:false", async () => {
    const transport = serve({ project: emptyProject() });
    const repository = createRepository(gitlabConnection(), transport, token);

    const oid = await repository.initialize?.(emptyRemote());

    expect(oid).toBe(ROOT_COMMIT);
    const writes = transport.writes();
    expect(writes).toHaveLength(1);
    const [write] = writes;
    expect(write?.method).toBe("POST");
    expect(write?.url.pathname).toBe(COMMITS_PATH);
    expect(write?.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(write?.body ?? "{}") as Record<string, unknown>;
    expect(body["branch"]).toBe("main");
    expect(body["commit_message"]).toBe(INITIALIZATION_MESSAGE);
    expect(body["force"]).toBe(false);
    // A start ref would turn the root commit into a child of an existing commit.
    expect(body).not.toHaveProperty("start_sha");
    expect(body).not.toHaveProperty("start_branch");
    expect(body).not.toHaveProperty("start_project");
    // The exception is a single fixed file, never a batch and never a note.
    expect(body["allow_empty"]).toBeUndefined();
    expect(body).not.toHaveProperty("note");
    expect(body).not.toHaveProperty("author_email");

    const actions = body["actions"] as Record<string, unknown>[];
    expect(actions).toHaveLength(1);
    const [action] = actions;
    expect(action?.["action"]).toBe("create");
    expect(action?.["file_path"]).toBe(INITIALIZATION_PATH);
    expect(action?.["encoding"]).toBe("base64");
    expect(action).not.toHaveProperty("last_commit_id");
    expect(action).not.toHaveProperty("execute_filemode");

    const content = decodeBase64(String(action?.["content"]));
    expect(new TextDecoder().decode(content)).toBe(INITIALIZATION_CONTENT);
  });

  it("writes the marker at the repository root, ignoring the sync prefix", async () => {
    const transport = serve({ project: emptyProject() });
    // A configured prefix must not move the fixed marker.
    const repository = createRepository(gitlabConnection({ prefix: "notes/deep" }), transport, token);

    await repository.initialize?.(emptyRemote());
    const body = JSON.parse(transport.writes()[0]?.body ?? "{}") as Record<string, unknown>;
    const actions = body["actions"] as Record<string, unknown>[];
    expect(actions[0]?.["file_path"]).toBe(INITIALIZATION_PATH);
    expect(actions[0]?.["file_path"]).not.toContain("notes");
  });

  it("sends base64 bytes whose blob id matches the fixed content", async () => {
    const transport = serve({ project: emptyProject() });
    const repository = createRepository(gitlabConnection(), transport, token);
    await repository.initialize?.(emptyRemote());

    const body = JSON.parse(transport.writes()[0]?.body ?? "{}") as Record<string, unknown>;
    const actions = body["actions"] as Record<string, unknown>[];
    const content = decodeBase64(String(actions[0]?.["content"]));
    expect(gitBlobOid(content)).toBe(gitBlobOid(new TextEncoder().encode(INITIALIZATION_CONTENT)));
  });

  it("re-proves emptiness and repository identity before the write", async () => {
    const transport = serve({ project: emptyProject() });
    const repository = createRepository(gitlabConnection(), transport, token);
    await repository.initialize?.(emptyRemote());

    const writeIndex = transport.calls.findIndex((call) => call.url.pathname === COMMITS_PATH);
    const before = transport.calls.slice(0, writeIndex).map((call) => call.url.pathname);
    // A fresh metadata read and a fresh branch proof precede the single write.
    expect(before.filter((path) => path === PROJECT_PATH)).toHaveLength(1);
    expect(before.filter((path) => path === BRANCHES_PATH)).toHaveLength(1);
  });
});

describe("GitLab initialize refusals", () => {
  it("refuses a read-only connection without any request", async () => {
    const transport = serve({ project: emptyProject() });
    const repository = createRepository(gitlabConnection({ access: "read" }), transport, token);

    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "permission");
    expect(transport.calls).toHaveLength(0);
  });

  it("refuses a public repository before writing", async () => {
    const transport = serve({ project: emptyProject({ visibility: "public" }) });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "permission");
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses an internal repository too", async () => {
    const transport = serve({ project: emptyProject({ visibility: "internal" }) });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "permission");
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses when the repository id changed under the target", async () => {
    const transport = serve({ project: emptyProject({ id: 888 }) });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(
      repository.initialize?.(emptyRemote({
        repository: { id: "777", path: "group/sub/vault", private: true, webUrl: "https://gitlab.com/group/sub/vault" },
      })) as Promise<unknown>,
      "conflict",
    );
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses when the repository is no longer empty", async () => {
    const transport = serve({ project: filledProject() });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "conflict");
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses when a branch exists even though metadata still claims empty", async () => {
    const transport = serve({
      project: emptyProject(),
      branches: json(200, [{ name: "main", commit: { id: ROOT_COMMIT } }]),
    });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "conflict");
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses a target branch that differs from the connection", async () => {
    const transport = serve({ project: emptyProject() });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(
      repository.initialize?.(emptyRemote({ branch: "release" })) as Promise<unknown>,
      "conflict",
    );
    expect(transport.calls).toHaveLength(0);
  });

  it("refuses when the refreshed metadata names a different initial branch", async () => {
    let call = 0;
    const transport = serve({
      project: () => {
        call += 1;
        // The target was probed while the project still said `main`.
        return call === 1 ? emptyProject() : emptyProject({ default_branch: "trunk" });
      },
    });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expect(repository.detectEmpty?.()).resolves.toMatchObject({ branch: "main" });
    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "conflict");
    expect(transport.writes()).toHaveLength(0);
  });

  it("refuses a renamed repository as a rebind conflict", async () => {
    const transport = serve({ project: emptyProject({ path_with_namespace: "group/sub/renamed" }) });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "conflict");
    expect(transport.writes()).toHaveLength(0);
  });
});

describe("GitLab initialize result validation", () => {
  it("accepts a root commit carrying the initialization message", async () => {
    const transport = serve({ project: emptyProject() });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expect(repository.initialize?.(emptyRemote())).resolves.toBe(ROOT_COMMIT);
  });

  it("accepts the standard trailing newline in the recorded Git message", async () => {
    const transport = serve({ project: emptyProject(), commit: rootCommitResponse({ message: INITIALIZATION_MESSAGE + "\n" }) });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expect(repository.initialize?.(emptyRemote())).resolves.toBe(ROOT_COMMIT);
  });

  it("reports a commit with a parent as an unknown write", async () => {
    const transport = serve({
      project: emptyProject(),
      commit: rootCommitResponse({ parent_ids: ["a".repeat(40)] }),
    });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "unknown-write");
    // The write was sent once and is never replayed.
    expect(transport.writes()).toHaveLength(1);
  });

  it("reports a different commit message as an unknown write", async () => {
    const transport = serve({
      project: emptyProject(),
      commit: rootCommitResponse({ message: "chore: something else" }),
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "unknown-write");
  });

  it("reports a 2xx without a usable commit id as an unknown write", async () => {
    const transport = serve({ project: emptyProject(), commit: json(201, { message: INITIALIZATION_MESSAGE }) });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "unknown-write");
  });

  it("reports a 2xx that is not JSON as an unknown write", async () => {
    const transport = serve({ project: emptyProject(), commit: bytes(201, "<html>ok</html>") });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "unknown-write");
  });

  it("reports a 2xx with a malformed parent list as an unknown write", async () => {
    const transport = serve({ project: emptyProject(), commit: rootCommitResponse({ parent_ids: "none" }) });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "unknown-write");
  });

  it("passes a server rejection through without retrying", async () => {
    const transport = serve({
      project: emptyProject(),
      commit: json(400, { message: "You are not allowed to push into this branch" }),
    });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "conflict");
    expect(transport.writes()).toHaveLength(1);
  });

  it("reports a 5xx during the write as an unknown write", async () => {
    const transport = serve({ project: emptyProject(), commit: json(500, {}) });
    const repository = createRepository(gitlabConnection(), transport, token);

    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "unknown-write");
    expect(transport.writes()).toHaveLength(1);
  });

  it("reports a transport failure during the write as an unknown write", async () => {
    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === PROJECT_PATH) return emptyProject();
      if (path === BRANCHES_PATH) return json(200, []);
      throw new Error("socket hang up");
    });
    const repository = createRepository(gitlabConnection(), transport, token);
    await expectSyncError(repository.initialize?.(emptyRemote()) as Promise<unknown>, "unknown-write");
  });

  it("does not send credentials in the request body or URL", async () => {
    const transport = serve({ project: emptyProject() });
    const repository = createRepository(gitlabConnection(), transport, token);
    await repository.initialize?.(emptyRemote());

    const write = transport.writes()[0];
    expect(write?.request.url).not.toContain(TOKEN);
    expect(write?.body ?? "").not.toContain(TOKEN);
    expect(write?.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
  });
});

/* ------------------------------------------------------------------ */
/* Regular staging semantics stay untouched                            */
/* ------------------------------------------------------------------ */

describe("GitLab staging is unaffected by the empty-repository path", () => {
  it("still publishes through a deterministic staging branch", async () => {
    const head = "1".repeat(40);
    const transaction = "11111111-2222-3333-4444-555555555555";
    const staged = `ugs-sync/${transaction}`;
    const stagedCommit = "d".repeat(40);

    const transport = new FakeTransport((recorded) => {
      const path = recorded.url.pathname;
      if (path === PROJECT_PATH) return filledProject();
      if (path === `${BRANCHES_PATH}/${staged}`) return json(404, {});
      if (path === `${BRANCHES_PATH}/${staged}` && recorded.method === "POST") return json(201, {});
      if (path === COMMITS_PATH) {
        return json(201, {
          id: stagedCommit,
          parent_ids: [head],
          message: `Universal Gitless Sync\n\nUGS-Transaction: ${transaction}`,
        });
      }
      return json(404, {});
    });
    const repository = createRepository(gitlabConnection(), transport, token);

    const publication = await repository.publish(
      {
        repository: { id: "777", path: "group/sub/vault", private: true, webUrl: "https://gitlab.com/group/sub/vault" },
        head,
        entries: new Map(),
      },
      [{ path: "a.md", bytes: new TextEncoder().encode("hi") }],
      transaction,
    );

    expect(publication.mode).toBe("review");
    expect(publication.oid).toBe(stagedCommit);
    const body = JSON.parse(transport.writes()[0]?.body ?? "{}") as Record<string, unknown>;
    // The regular path still pins the parent through start_sha.
    expect(body["start_sha"]).toBe(head);
    expect(body["branch"]).toBe(staged);
    expect(body["force"]).toBe(false);
    // The marker is not part of a regular batch.
    const actions = body["actions"] as Record<string, unknown>[];
    expect(actions.map((action) => action["file_path"])).toEqual(["a.md"]);
  });
});
