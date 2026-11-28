import { beforeEach, describe, expect, it } from "vitest";
import { SyncEngine, emptyState, nextBatch } from "../src/engine";
import type { LocalVault, Pending, StateStore, SyncPlan, SyncState } from "../src/engine";
import { INITIALIZATION_CONTENT, INITIALIZATION_PATH, MAX_BATCH_CONTENT_BYTES, MAX_BATCH_FILES, SyncError } from "../src/model";
import type {
  BeforePublish, Connection, EmptyRemote, ErrorCode, Publication, RemoteChange, RemoteEntry, RemoteRepository, RemoteSnapshot, RepoIdentity,
} from "../src/model";
import { blobOid, equalBytes } from "../src/safety";

/**
 * Engine-only tests. Provider/auth adapters own their own suite; everything the engine sees is a
 * stub built from the declared contracts in src/model.ts, src/engine.ts and src/safety.ts.
 */

const HEAD0 = "1".repeat(40);
const HEAD1 = "2".repeat(40);
const MERGED = "3".repeat(40);
const REWRITTEN = "4".repeat(40);
const UNRELATED = "5".repeat(40);
const HASH_REF = HEAD0;
const REVIEW_URL = "https://gitlab.com/acme/notes/-/merge_requests/7";
const REPO: RepoIdentity = { id: "42", path: "acme/notes", private: true, webUrl: "https://github.com/acme/notes" };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function utf8(value: string): Uint8Array {
  return new Uint8Array(encoder.encode(value));
}

/** Content oid exactly as the engine derives it: git blob hash, algorithm picked by the pinned head length. */
async function contentOid(value: string | Uint8Array): Promise<string> {
  return blobOid(typeof value === "string" ? utf8(value) : value, HASH_REF);
}

interface BlobFixture { readonly bytes: Uint8Array; readonly oid: string; readonly size: number }

async function blobFixture(value: string | Uint8Array): Promise<BlobFixture> {
  const bytes = typeof value === "string" ? utf8(value) : value;
  return { bytes, oid: await contentOid(bytes), size: bytes.length };
}

function connection(overrides: Partial<Connection> = {}): Connection {
  return {
    provider: "github",
    baseUrl: "https://github.com",
    repository: "acme/notes",
    branch: "main",
    prefix: "vault",
    clientId: "Iv1.public-client-id",
    access: "write",
    ...overrides,
  };
}

let commitSeq = 0;

/**
 * Distinct, valid commit ids for commits the fake forge creates during publish. The id matches the
 * repository's object format, so a SHA-256 repo gets 64 hex characters like the real forge.
 */
function nextCommitOid(reference = HEAD0): string {
  commitSeq += 1;
  const width = reference.length === 64 ? 64 : 40;
  const suffix = commitSeq.toString(16).padStart(4, "0");
  return "9".repeat(width - suffix.length) + suffix;
}

/**
 * Fixed-commit remote. Every snapshot is an immutable pin looked up by oid; `publish` is the only
 * thing that creates new commits, and it never touches the target head while `mode === "review"`.
 */
class FakeRemote implements RemoteRepository {
  mode: "direct" | "review";
  repository: RepoIdentity;
  head: string;
  readonly commits = new Map<string, Map<string, RemoteEntry>>();
  readonly blobs = new Map<string, Uint8Array>();
  readonly snapshotCalls: Array<string | undefined> = [];
  readonly readPaths: string[] = [];
  readonly publishes: Array<{ readonly id: string; readonly parent: string; readonly changes: readonly RemoteChange[] }> = [];
  readonly ancestryChecks: Array<[string, string, string]> = [];
  readonly evidenceChecks: Array<[string, string, string]> = [];
  readonly ancestors = new Set<string>();
  evidence: Publication | null = null;
  publishError?: unknown;
  /** Optional exact id passed to the engine before sending a direct push. */
  expectedOid?: string;
  /** Return a publication that contradicts the adapter contract, to exercise the post-publish check. */
  publicationFault?: "mode" | "oid" | "different-oid";
  /** Commit the change and then fail, modelling a lost response for a write that did land. */
  landBeforeThrow = false;
  /** Holds every snapshot call until opened; used for the concurrency guard. */
  gate?: Promise<void>;
  onRead?: (entry: RemoteEntry) => void;
  onPublishPreflight?: () => void;
  onPublish?: () => void;
  isAncestor?: (ancestor: string, head: string, repositoryId: string) => Promise<boolean>;

  constructor(options: { mode?: "direct" | "review"; head?: string; repository?: Partial<RepoIdentity> } = {}) {
    this.mode = options.mode ?? "direct";
    this.head = options.head ?? HEAD0;
    this.repository = { ...REPO, ...options.repository };
    this.commits.set(this.head, new Map());
    this.isAncestor = async (ancestor, head, repositoryId) => {
      this.ancestryChecks.push([ancestor, head, repositoryId]);
      return this.ancestors.has(`${ancestor}->${head}`);
    };
  }

  async snapshot(oid?: string): Promise<RemoteSnapshot> {
    if (this.gate) await this.gate;
    this.snapshotCalls.push(oid);
    const head = oid ?? this.head;
    const entries = this.commits.get(head);
    if (entries === undefined) throw new SyncError("not-found", `no fixture commit ${head}`);
    return { repository: this.repository, head, entries };
  }

  async read(entry: RemoteEntry): Promise<Uint8Array> {
    this.readPaths.push(entry.path);
    this.onRead?.(entry);
    const bytes = this.blobs.get(entry.oid);
    if (bytes === undefined) throw new SyncError("not-found", `no blob ${entry.oid}`);
    return bytes;
  }

  async publish(snapshot: RemoteSnapshot, changes: readonly RemoteChange[], id: string, beforeSend?: BeforePublish): Promise<Publication> {
    this.onPublishPreflight?.();
    await beforeSend?.(this.expectedOid);
    this.publishes.push({ id, parent: snapshot.head, changes });
    this.onPublish?.();
    const error = this.publishError;
    if (error !== undefined && !this.landBeforeThrow) throw error;
    const head = this.expectedOid ?? nextCommitOid(snapshot.head);
    const entries = new Map(snapshot.entries);
    for (const change of changes) {
      if (change.bytes === undefined) { entries.delete(change.path); continue; }
      // Hash against the pinned head so a SHA-256 repository is modelled faithfully too.
      const oid = await blobOid(change.bytes, snapshot.head);
      this.blobs.set(oid, change.bytes);
      entries.set(change.path, { path: change.path, oid, kind: "file", size: change.bytes.length });
    }
    this.commits.set(head, entries);
    if (this.mode === "direct") {
      this.ancestors.add(`${snapshot.head}->${head}`);
      this.head = head;
    }
    if (error !== undefined) throw error;
    const reported = this.mode === "review"
      ? { mode: "review" as const, oid: head, reviewUrl: REVIEW_URL }
      : { mode: "direct" as const, oid: head };
    if (this.publicationFault === "mode") return { ...reported, mode: this.mode === "review" ? "direct" : "review" };
    if (this.publicationFault === "oid") return { ...reported, oid: "not-a-commit" };
    if (this.publicationFault === "different-oid") return { ...reported, oid: UNRELATED };
    return reported;
  }

  async findPublication(id: string, parent: string, repositoryId: string): Promise<Publication | null> {
    this.evidenceChecks.push([id, parent, repositoryId]);
    return this.evidence;
  }

  async commit(head: string, files: Record<string, string | BlobFixture>): Promise<void> {
    const entries = new Map<string, RemoteEntry>();
    for (const [path, value] of Object.entries(files)) {
      const fixture = typeof value === "string" ? await blobFixture(value) : value;
      this.blobs.set(fixture.oid, fixture.bytes);
      entries.set(path, { path, oid: fixture.oid, kind: "file", size: fixture.size });
    }
    this.commits.set(head, entries);
  }

  setBlob(oid: string, bytes: Uint8Array): void {
    this.blobs.set(oid, bytes);
  }

  setEntry(head: string, entry: RemoteEntry): void {
    const entries = this.commits.get(head) ?? new Map<string, RemoteEntry>();
    entries.set(entry.path, entry);
    this.commits.set(head, entries);
  }
}

/** In-memory state store with a one-shot save hook so a test can act in the middle of an apply. */
class MemoryStore implements StateStore {
  state: SyncState;
  readonly saves: SyncState[] = [];
  onNextSave?: () => void;

  constructor(initial: SyncState = emptyState()) {
    this.state = structuredClone(initial);
  }

  load(): Promise<SyncState> {
    return Promise.resolve(structuredClone(this.state));
  }

  save(state: SyncState): Promise<void> {
    this.state = structuredClone(state);
    this.saves.push(structuredClone(state));
    const hook = this.onNextSave;
    this.onNextSave = undefined;
    hook?.();
    return Promise.resolve();
  }
}

/**
 * In-memory vault. `write` honours the expected-bytes contract and refuses instead of clobbering:
 * a different or concurrently edited file is never overwritten.
 */
class MemoryVault implements LocalVault {
  readonly configDir: string;
  readonly files = new Map<string, Uint8Array>();
  readonly writeLog: Array<{ readonly path: string; readonly expected: Uint8Array | null; readonly bytes: Uint8Array }> = [];
  refusedWrites = 0;
  private readonly armed = new Map<string, Uint8Array>();

  constructor(files: Record<string, string> = {}, configDir = ".obsidian") {
    this.configDir = configDir;
    for (const [path, value] of Object.entries(files)) this.files.set(path, utf8(value));
  }

  list(): readonly { readonly path: string; readonly size: number }[] {
    return [...this.files].map(([path, bytes]) => ({ path, size: bytes.length }));
  }

  read(path: string): Promise<Uint8Array | null> {
    const current = this.files.get(path) ?? null;
    const armed = this.armed.get(path);
    if (armed) {
      // Serve the bytes the caller expected, then install the concurrent edit behind its back.
      this.armed.delete(path);
      this.files.set(path, armed);
    }
    return Promise.resolve(current);
  }

  write(path: string, expected: Uint8Array | null, bytes: Uint8Array): Promise<boolean> {
    const current = this.files.get(path) ?? null;
    this.writeLog.push({ path, expected, bytes });
    const unchanged = expected === null ? current === null : current !== null && equalBytes(current, expected);
    if (!unchanged) {
      this.refusedWrites += 1;
      return Promise.resolve(false);
    }
    this.files.set(path, new Uint8Array(bytes));
    return Promise.resolve(true);
  }

  edit(path: string, value: string | null): void {
    if (value === null) this.files.delete(path); else this.files.set(path, utf8(value));
  }

  editOnNextRead(path: string, value: string): void {
    this.armed.set(path, utf8(value));
  }

  text(path: string): string | null {
    const bytes = this.files.get(path);
    return bytes === undefined ? null : decoder.decode(bytes);
  }
}

interface Harness {
  readonly engine: SyncEngine;
  readonly remote: FakeRemote;
  readonly vault: MemoryVault;
  readonly store: MemoryStore;
  readonly restart: () => SyncEngine;
}

function harness(options: {
  remote?: FakeRemote;
  vault?: MemoryVault;
  store?: MemoryStore;
  files?: Record<string, string>;
  connection?: Partial<Connection>;
} = {}): Harness {
  const remote = options.remote ?? new FakeRemote();
  const vault = options.vault ?? new MemoryVault(options.files);
  const store = options.store ?? new MemoryStore();
  const bound = connection(options.connection);
  return {
    engine: new SyncEngine(bound, remote, vault, store),
    remote,
    vault,
    store,
    restart: () => new SyncEngine(bound, remote, vault, store),
  };
}

function noteState(anchors: Record<string, string>, options: { repositoryId?: string; pending?: Pending } = {}): SyncState {
  const state: SyncState = {
    version: 1,
    repositoryId: options.repositoryId ?? REPO.id,
    head: HEAD0,
    anchors: Object.entries(anchors) as [string, string][],
  };
  if (options.pending) state.pending = options.pending;
  return state;
}

function actions(plan: SyncPlan): string[] {
  return plan.items.map(item => `${item.side}:${item.path}`);
}

function only<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  const item = items[0];
  if (item === undefined) throw new Error("expected exactly one item");
  return item;
}

function anchorMap(state: SyncState): Map<string, string> {
  return new Map(state.anchors);
}

function pendingOf(state: SyncState): Pending {
  const pending = state.pending;
  if (pending === undefined) throw new Error("expected a pending journal");
  return pending;
}

async function expectSyncError(run: Promise<unknown>, code: ErrorCode): Promise<SyncError> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(SyncError);
    const failure = error as SyncError;
    expect(failure.code).toBe(code);
    return failure;
  }
  throw new Error(`expected a SyncError with code ${code}`);
}

function gate(): { readonly promise: Promise<void>; readonly open: () => void } {
  let open = (): void => {};
  const promise = new Promise<void>(resolve => { open = () => resolve(); });
  return { promise, open };
}

/** Grow a target branch from a pinned head, keeping the recorded head reachable. */
function promote(remote: FakeRemote, staged: string, target: string, from: string): void {
  const entries = remote.commits.get(staged);
  if (entries === undefined) throw new Error(`no staged commit ${staged}`);
  remote.commits.set(target, entries);
  remote.head = target;
  remote.ancestors.add(`${from}->${target}`);
}

/** A note that exists as v1 on both sides and was edited locally to v2, so it must be pushed. */
async function pushSetup(overrides: Partial<Connection> = {}, mode: "direct" | "review" = "direct") {
  const base = await blobFixture("v1");
  const remote = new FakeRemote({ mode });
  await remote.commit(HEAD0, { "vault/Notes/Log.md": base });
  const vault = new MemoryVault({ "Notes/Log.md": "v2 local" });
  const store = new MemoryStore(noteState({ "Notes/Log.md": base.oid }));
  const harnessed = harness({ remote, vault, store, connection: overrides });
  return { ...harnessed, base };
}

beforeEach(() => { commitSeq = 0; });

describe("foreground synchronization", () => {
  const approval = "a".repeat(64);
  const job = { approval, mayUpload: () => true };

  it("requires explicit approval before reading a remote, even for an existing baseline", async () => {
    const h = await pushSetup();
    await expectSyncError(h.engine.syncForeground(job), "config");
    expect(h.remote.snapshotCalls).toEqual([]);
    h.vault.edit("Notes/Log.md", "v1");
    const plan = await h.engine.preview();
    expect(h.store.state.foregroundApproval).toBeUndefined();
    await h.engine.apply(plan, { confirmForeground: approval });
    expect(h.store.state.foregroundApproval).toBe(approval);
    await expectSyncError(h.engine.syncForeground({ ...job, approval: "b".repeat(64) }), "config");
    expect((await h.restart().syncForeground(job)).result.uploaded).toBe(0);
    expect(h.remote.publishes).toEqual([]);
  });

  it("pulls independently and uploads multiple saved changes in one commit when allowed", async () => {
    const h = await pushSetup();
    h.store.state.foregroundApproval = approval;
    h.vault.edit("Second.md", "another saved note");
    await h.remote.commit(HEAD1, { "vault/Notes/Log.md": h.base, "vault/Remote.md": "download" });
    h.remote.ancestors.add(`${HEAD0}->${HEAD1}`);
    h.remote.head = HEAD1;
    const pull = await h.engine.syncForeground({ ...job, mayUpload: () => false });
    expect(pull.result).toMatchObject({ pulled: 1, uploaded: 0, morePushes: false });
    expect(h.vault.text("Remote.md")).toBe("download");
    expect(h.remote.publishes).toEqual([]);
    const push = await h.engine.syncForeground(job);
    expect(push.result).toMatchObject({ uploaded: 2, morePushes: false });
    expect(only(h.remote.publishes).changes.map(change => change.path)).toEqual(["vault/Notes/Log.md", "vault/Second.md"]);
    expect((await h.engine.syncForeground(job)).result.uploaded).toBe(0);
    expect(h.remote.publishes).toHaveLength(1);
  });

  it("does not delete either side or continue polling blocked transfers in a tight loop", async () => {
    const h = await pushSetup();
    h.store.state.foregroundApproval = approval;
    h.vault.files.delete("Notes/Log.md");
    h.vault.edit("RemoteDeleted.md", "keep me");
    h.store.state.anchors.push(["RemoteDeleted.md", await contentOid("keep me")]);
    const { plan, result } = await h.engine.syncForeground(job);
    expect(plan.items).toMatchObject([{ path: "Notes/Log.md", side: "push", local: null }]);
    expect(plan.blocked.map(file => file.path)).toContain("RemoteDeleted.md");
    expect(result).toMatchObject({ uploaded: 0, morePushes: false, morePulls: false });
    expect(h.vault.text("RemoteDeleted.md")).toBe("keep me");
    expect(h.remote.publishes).toEqual([]);
  });

  it("abandons a preflight upload if an edit restarts the quiet period, without a pending record", async () => {
    const h = await pushSetup();
    h.store.state.foregroundApproval = approval;
    let quiet = true;
    h.remote.onPublishPreflight = () => { quiet = false; h.vault.edit("Notes/Log.md", "new save during preflight"); };
    const { result } = await h.engine.syncForeground({ approval, mayUpload: () => quiet });
    expect(result.uploaded).toBe(0);
    expect(h.remote.publishes).toEqual([]);
    expect(h.store.state.pending).toBeUndefined();
    expect(h.store.state.foregroundApproval).toBe(approval);
    h.remote.onPublishPreflight = undefined;
    expect((await h.engine.syncForeground(job)).result.uploaded).toBe(1);
    expect(only(h.remote.publishes).changes[0]?.bytes).toEqual(utf8("new save during preflight"));
  });

  it("checks the bytes immediately before send even when an edit event was missed", async () => {
    const h = await pushSetup();
    h.store.state.foregroundApproval = approval;
    h.remote.onPublishPreflight = () => h.vault.edit("Notes/Log.md", "external edit");
    await expectSyncError(h.engine.syncForeground(job), "conflict");
    expect(h.store.state.pending).toBeUndefined();
    expect(h.remote.publishes).toEqual([]);
  });

  it("stages only one GitLab batch until its merge is observed, while still downloading", async () => {
    const h = await pushSetup({ provider: "gitlab", baseUrl: "https://gitlab.com" }, "review");
    h.store.state.foregroundApproval = approval;
    const first = await h.engine.syncForeground(job);
    const staged = first.result.publication?.oid;
    if (!staged) throw new Error("expected review branch");
    expect(first.result.morePushes).toBe(false);
    h.vault.edit("Later.md", "later save");
    await h.remote.commit(HEAD1, { "vault/Notes/Log.md": h.base, "vault/Remote.md": "received while reviewing" });
    h.remote.head = HEAD1;
    h.remote.ancestors.add(`${HEAD0}->${HEAD1}`);
    const waiting = await h.engine.syncForeground(job);
    expect(waiting.plan.pending?.publication?.mode).toBe("review");
    expect(waiting.result).toMatchObject({ pulled: 1, uploaded: 0, morePushes: false });
    expect(h.remote.publishes).toHaveLength(1);
    await h.remote.commit(MERGED, { "vault/Notes/Log.md": "v2 local", "vault/Remote.md": "received while reviewing" });
    h.remote.head = MERGED;
    h.remote.ancestors.add(`${HEAD1}->${MERGED}`);
    expect((await h.engine.syncForeground({ ...job, mayUpload: () => false })).plan.pending).toBeUndefined();
    expect((await h.engine.syncForeground(job)).result.uploaded).toBe(1);
    expect(h.remote.publishes).toHaveLength(2);
  });

  it("does not resend an unresolved write in an automatic run or on restart", async () => {
    const h = await pushSetup();
    h.store.state.foregroundApproval = approval;
    h.remote.publishError = new SyncError("unknown-write", "lost response");
    await expectSyncError(h.engine.syncForeground(job), "unknown-write");
    const id = pendingOf(h.store.state).id;
    const next = await h.restart().syncForeground(job);
    expect(next.plan.pending?.id).toBe(id);
    expect(next.result).toMatchObject({ uploaded: 0, morePushes: false });
    expect(h.remote.publishes).toHaveLength(1);
  });

  it("leaves an unreadable local file alone and syncs another safe file", async () => {
    const h = await pushSetup();
    h.store.state.foregroundApproval = approval;
    h.vault.edit("Protected.md", "unreadable here");
    const read = h.vault.read.bind(h.vault);
    h.vault.read = path => path === "Protected.md" ? Promise.reject(new SyncError("local", "unsafe path")) : read(path);
    const { plan, result } = await h.engine.syncForeground(job);
    expect(result.uploaded).toBe(1);
    expect(plan.blocked.map(file => file.path)).toEqual(["Protected.md"]);
    expect(only(h.remote.publishes).changes).toHaveLength(1);
  });
});

describe("initial onboarding", () => {
  it("pulls new remote notes and pushes new local notes in one bounded apply", async () => {
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/Remote.md": "remote body", "vault/shared.md": "same body" });
    const h = harness({ remote, files: { "Local.md": "local body", "shared.md": "same body" } });

    const plan = await h.engine.preview();
    expect(plan.initial).toBe(true);
    expect(plan.previouslyTracked).toBe(0);
    expect(plan.blocked).toEqual([]);
    expect(actions(plan)).toEqual(["push:Local.md", "pull:Remote.md"]);
    expect(only(plan.items.filter(item => item.path === "Remote.md")).size).toBe(11);

    const result = await h.engine.apply(plan);
    expect(result.pulled).toBe(1);
    expect(result.uploaded).toBe(1);
    expect(result.skipped).toBe(0);
    expect(h.vault.text("Remote.md")).toBe("remote body");

    const publication = result.publication;
    expect(publication?.mode).toBe("direct");
    const attempt = only(h.remote.publishes);
    expect(attempt.parent).toBe(HEAD0);
    expect(attempt.changes.map(change => change.path)).toEqual(["vault/Local.md"]);
    expect(h.remote.head).toBe(publication?.oid);

    const saved = h.store.state;
    expect(saved.pending).toBeUndefined();
    expect(saved.head).toBe(publication?.oid);
    expect(saved.repositoryId).toBe(REPO.id);
    expect(anchorMap(saved).get("Local.md")).toBe(await contentOid("local body"));
    expect(anchorMap(saved).get("Remote.md")).toBe(await contentOid("remote body"));
    expect(anchorMap(saved).get("shared.md")).toBe(await contentOid("same body"));

    const published = await h.remote.snapshot();
    expect(published.entries.get("vault/Local.md")?.oid).toBe(await contentOid("local body"));

    const next = await h.engine.preview();
    expect(next.initial).toBe(false);
    expect(next.items).toEqual([]);
    expect(next.blocked).toEqual([]);
    expect(next.previouslyTracked).toBe(3);
  });

  it("keeps local notes local when the binding cannot upload", async () => {
    const readonlyBinding = harness({ files: { "New.md": "body" }, connection: { access: "read" } });
    const readPlan = await readonlyBinding.engine.preview();
    expect(readPlan.items).toEqual([]);
    expect(only(readPlan.blocked).reason).toContain("只读");
    await readonlyBinding.engine.apply(readPlan);
    expect(readonlyBinding.remote.publishes).toHaveLength(0);
    expect(readonlyBinding.vault.text("New.md")).toBe("body");

    const publicRepo = harness({ remote: new FakeRemote({ repository: { private: false } }), files: { "New.md": "body" } });
    const publicPlan = await publicRepo.engine.preview();
    expect(publicPlan.items).toEqual([]);
    expect(only(publicPlan.blocked).reason).toContain("只读");
    await publicRepo.engine.apply(publicPlan);
    expect(publicRepo.remote.publishes).toHaveLength(0);
  });

  it("ignores the config directory and file types outside the managed scope", async () => {
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/.trash/old.md": "gone", "vault/Notes/A.md": "remote a" });
    const h = harness({
      remote,
      files: {
        ".obsidian/app.json": "{}",
        ".obsidian/plugins/x/main.js": "x",
        "Notes/B.canvas": "{}",
        "Notes/C.md": "local c",
      },
    });
    const plan = await h.engine.preview();
    expect(plan.items.map(item => item.path).sort()).toEqual(["Notes/A.md", "Notes/C.md"]);
    expect(plan.blocked).toEqual([]);
  });
});

describe("bidirectional convergence and batch limits", () => {
  it.each(["direct", "review"] as const)("brings disjoint edits from two devices together in %s mode", async mode => {
    const remote = new FakeRemote({ mode });
    await remote.commit(HEAD0, { "vault/A.md": "original a", "vault/B.md": "original b" });
    const files = { "A.md": "original a", "B.md": "original b" };
    const binding = mode === "review" ? { provider: "gitlab", baseUrl: "https://gitlab.com" } as const : {};
    const a = harness({ remote, files, connection: binding });
    const b = harness({ remote, files, connection: binding });
    await a.engine.apply(await a.engine.preview());
    await b.engine.apply(await b.engine.preview());
    a.vault.edit("A.md", "edited on device a");
    b.vault.edit("B.md", "edited on device b");

    const first = await a.engine.apply(await a.engine.preview());
    expect(first.uploaded).toBe(1);
    if (mode === "review") {
      expect(remote.head).toBe(HEAD0);
      promote(remote, first.publication!.oid, HEAD1, HEAD0);
      expect((await a.engine.preview()).pending).toBeUndefined();
    }
    const baseBeforeSecond = remote.head;
    const second = await b.engine.apply(await b.engine.preview());
    expect(second).toMatchObject({ pulled: 1, uploaded: 1 });
    expect(b.vault.text("A.md")).toBe("edited on device a");
    if (mode === "review") {
      expect(remote.head).toBe(HEAD1);
      promote(remote, second.publication!.oid, MERGED, baseBeforeSecond);
    }
    expect((await a.engine.apply(await a.engine.preview())).pulled).toBe(1);
    expect(a.vault.text("B.md")).toBe("edited on device b");
    for (const device of [a, b]) {
      const plan = await device.engine.preview();
      expect(plan.items).toEqual([]);
      expect(plan.blocked).toEqual([]);
      expect(plan.pending).toBeUndefined();
    }
    expect(remote.publishes).toHaveLength(2);
  });

  it("caps a mixed pull/push plan at the promised total, with room for both directions", async () => {
    const remote = new FakeRemote();
    const local: Record<string, string> = {}, files: Record<string, string> = {};
    for (let i = 0; i < MAX_BATCH_FILES; i++) {
      local[`local-${i}.md`] = `local ${i}`;
      files[`vault/remote-${i}.md`] = `remote ${i}`;
    }
    await remote.commit(HEAD0, files);
    const h = harness({ remote, files: local });
    const result = await h.engine.apply(await h.engine.preview());
    expect(result.pulled + result.uploaded).toBe(MAX_BATCH_FILES);
    expect(result.pulled).toBeGreaterThan(0);
    expect(result.uploaded).toBeGreaterThan(0);
    expect(result.more).toBe(MAX_BATCH_FILES);
  });

  it("does not select two uploads that fit JSON but exceed the raw content budget", async () => {
    const h = harness({ files: { "A.pdf": "a".repeat(3_120_000), "B.pdf": "b".repeat(3_120_000) } });
    const plan = await h.engine.preview();
    expect(plan.items).toHaveLength(2);
    const batch = nextBatch(plan, "vault", false);
    expect(batch.pushes).toHaveLength(1);
    expect(batch.pushes.reduce((sum, item) => sum + item.size, 0)).toBeLessThanOrEqual(MAX_BATCH_CONTENT_BYTES);
    expect((await h.engine.apply(plan)).more).toBe(1);
  });
});

describe("divergence and deletions", () => {
  it("refuses to pick a winner when the same note changed on both sides", async () => {
    const base = await blobFixture("v1");
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/Notes/Plan.md": await blobFixture("v2 remote") });
    const h = harness({
      remote,
      files: { "Notes/Plan.md": "v2 local" },
      store: new MemoryStore(noteState({ "Notes/Plan.md": base.oid })),
    });

    const plan = await h.engine.preview();
    expect(plan.initial).toBe(false);
    expect(plan.items).toEqual([]);
    const blocked = only(plan.blocked);
    expect(blocked.path).toBe("Notes/Plan.md");
    expect(blocked.reason).toContain("本地和远端都改变");

    const result = await h.engine.apply(plan);
    expect(result.uploaded).toBe(0);
    expect(remote.publishes).toHaveLength(0);
    expect(remote.head).toBe(HEAD0);
    expect(h.vault.text("Notes/Plan.md")).toBe("v2 local");
    expect(anchorMap(h.store.state).get("Notes/Plan.md")).toBe(base.oid);
  });

  it("never deletes a local note because the remote deleted it", async () => {
    const base = await blobFixture("v1");
    const remote = new FakeRemote();
    await remote.commit(HEAD0, {});
    const h = harness({
      remote,
      files: { "Notes/Old.md": "v1" },
      store: new MemoryStore(noteState({ "Notes/Old.md": base.oid })),
    });

    const plan = await h.engine.preview();
    expect(plan.items).toEqual([]);
    expect(only(plan.blocked).reason).toContain("不会自动删除本地文件");

    await h.engine.apply(plan);
    expect(h.vault.text("Notes/Old.md")).toBe("v1");
    expect(remote.publishes).toHaveLength(0);
    expect(anchorMap(h.store.state).get("Notes/Old.md")).toBe(base.oid);
  });

  it("publishes a local deletion only when the caller approves it", async () => {
    const paths = ["a", "b", "c", "d", "e", "f"].map(name => `Notes/${name}.md`);
    const remote = new FakeRemote();
    const anchors: Record<string, string> = {};
    const files: Record<string, string> = {};
    for (const path of paths) {
      const fixture = await blobFixture(`${path} body`);
      remote.setBlob(fixture.oid, fixture.bytes);
      remote.setEntry(HEAD0, { path: `vault/${path}`, oid: fixture.oid, kind: "file", size: fixture.size });
      anchors[path] = fixture.oid;
      if (path !== paths[0]) files[path] = `${path} body`;
    }
    const h = harness({ remote, files, store: new MemoryStore(noteState(anchors)) });

    const plan = await h.engine.preview();
    const deletion = only(plan.items);
    expect(deletion.side).toBe("push");
    expect(deletion.local).toBeNull();

    const denied = await h.engine.apply(plan);
    expect(denied.uploaded).toBe(0);
    expect(denied.skipped).toBe(1);
    expect(remote.publishes).toHaveLength(0);

    const approvedPlan = await h.engine.preview();
    const approved = await h.engine.apply(approvedPlan, { allowDeletes: true });
    expect(approved.uploaded).toBe(1);
    const attempt = only(remote.publishes);
    const change = only(attempt.changes);
    expect(change.path).toBe("vault/Notes/a.md");
    expect(change.bytes).toBeUndefined();
    const after = await remote.snapshot();
    expect(after.entries.has("vault/Notes/a.md")).toBe(false);
    expect(anchorMap(h.store.state).has("Notes/a.md")).toBe(false);
    expect(anchorMap(h.store.state).size).toBe(5);
    expect(h.vault.text("Notes/a.md")).toBeNull();
  });

  it("refuses bulk deletion even when the caller approves it", async () => {
    const total = 50;
    const remote = new FakeRemote();
    const anchors: Record<string, string> = {};
    const files: Record<string, string> = {};
    for (let index = 0; index < total; index += 1) {
      const path = `Notes/n${index}.md`;
      const fixture = await blobFixture(`${path} body`);
      remote.setBlob(fixture.oid, fixture.bytes);
      remote.setEntry(HEAD0, { path: `vault/${path}`, oid: fixture.oid, kind: "file", size: fixture.size });
      anchors[path] = fixture.oid;
      if (index >= 10) files[path] = `${path} body`;
    }
    const h = harness({ remote, files, store: new MemoryStore(noteState(anchors)) });

    const plan = await h.engine.preview();
    expect(plan.items).toHaveLength(10);
    expect(plan.items.every(item => item.local === null)).toBe(true);

    const result = await h.engine.apply(plan, { allowDeletes: true });
    expect(result.uploaded).toBe(0);
    expect(result.skipped).toBe(10);
    expect(remote.publishes).toHaveLength(0);
    expect(remote.head).toBe(HEAD0);
  });
});

describe("first connection to a remote with no branch", () => {
  class BlankRemote extends FakeRemote {
    empty = true;
    initializeCalls = 0;
    lostResponse = false;
    failBeforeLanding = false;
    extraContent = false;
    onInitialize?: () => void;
    override async snapshot(oid?: string): Promise<RemoteSnapshot> {
      if (this.empty && oid === undefined) throw new SyncError("not-found", "unborn branch");
      return super.snapshot(oid);
    }
    async detectEmpty(): Promise<EmptyRemote | null> {
      return this.empty ? { repository: { ...this.repository }, branch: "main" } : null;
    }
    async initialize(target: EmptyRemote, beforeSend?: () => void): Promise<string> {
      this.onInitialize?.();
      beforeSend?.();
      this.initializeCalls++;
      if (this.failBeforeLanding) throw new SyncError("unknown-write", "send failed");
      if (!this.empty || target.repository.id !== this.repository.id) throw new SyncError("conflict", "changed");
      const files: Record<string, string> = { [INITIALIZATION_PATH]: INITIALIZATION_CONTENT };
      if (this.extraContent) files["vault/Other.md"] = "unexpected";
      await this.commit(HEAD0, files);
      this.empty = false;
      if (this.lostResponse) throw new SyncError("unknown-write", "lost response");
      return HEAD0;
    }
  }

  async function inspect(engine: SyncEngine): Promise<{ target: EmptyRemote; retry: boolean }> {
    const result = await engine.previewConnection();
    if (result.kind !== "empty") throw new Error("expected an empty target");
    return result;
  }

  it.each(["direct", "review"] as const)("initializes the empty repository in %s mode without sending any note bytes", async mode => {
    const remote = new BlankRemote({ mode });
    const h = harness({ remote, files: { "Notes/Local.md": "do not send until ordinary sync" },
      connection: mode === "review" ? { provider: "gitlab", baseUrl: "https://gitlab.com", prefix: "" } : { prefix: "" } });
    const { target } = await inspect(h.engine);
    expect(remote.initializeCalls).toBe(0);
    expect(remote.publishes).toHaveLength(0);
    const plan = await h.engine.initializeEmpty(target);
    expect([...plan.snapshot.entries.keys()]).toEqual([INITIALIZATION_PATH]);
    expect(actions(plan)).toEqual(["push:Notes/Local.md"]);
    expect(plan.initial).toBe(true);
    expect(h.vault.writeLog).toHaveLength(0);
    expect(h.store.state.initialization?.repositoryId).toBe(REPO.id);
    const result = await h.engine.apply(plan);
    expect(result.uploaded).toBe(1);
    expect(result.publication?.mode).toBe(mode);
    expect(h.store.state.initialization).toBeUndefined();
    if (mode === "review") expect(remote.head).toBe(HEAD0);
  });

  it("never interprets a missing branch without affirmative proof as an empty repository", async () => {
    const remote = new BlankRemote();
    remote.detectEmpty = async () => null;
    const h = harness({ remote });
    await expectSyncError(h.engine.previewConnection(), "not-found");
    expect(remote.initializeCalls).toBe(0);
  });

  it.each(["read", "public", "previously-bound"])("refuses the unsafe %s case without writing", async mode => {
    const remote = new BlankRemote({ repository: { private: mode !== "public" } });
    const h = harness({ remote, store: new MemoryStore(mode === "previously-bound" ? noteState({}) : emptyState()),
      connection: { access: mode === "read" ? "read" : "write" } });
    await expectSyncError(h.engine.previewConnection(), mode === "previously-bound" ? "not-found" : "permission");
    expect(remote.initializeCalls).toBe(0);
  });

  it("refuses a stale or reconstructed confirmation and never writes into a recreated repository", async () => {
    const remote = new BlankRemote();
    const h = harness({ remote });
    const original = await inspect(h.engine);
    const current = await inspect(h.engine);
    await expectSyncError(h.engine.initializeEmpty(original.target), "conflict");
    await expectSyncError(h.engine.initializeEmpty({ ...current.target }), "conflict");
    remote.repository = { ...REPO, id: "43" };
    await expectSyncError(h.engine.initializeEmpty(current.target), "conflict");
    expect(remote.initializeCalls).toBe(0);
    expect(h.store.state.initialization).toBeUndefined();
  });

  it("allows only one seed when two devices confirmed the same empty repository", async () => {
    const remote = new BlankRemote();
    const a = harness({ remote, files: { "Same.md": "a" } });
    const b = harness({ remote, files: { "Same.md": "b" } });
    const first = await inspect(a.engine);
    const second = await inspect(b.engine);
    const plan = await a.engine.initializeEmpty(first.target);
    await a.engine.apply(plan);
    await expectSyncError(b.engine.initializeEmpty(second.target), "conflict");
    const fresh = await b.engine.previewConnection();
    expect(fresh.kind).toBe("sync");
    if (fresh.kind === "sync") expect(fresh.plan.blocked.map(item => item.path)).toEqual(["Same.md"]);
    expect(b.vault.text("Same.md")).toBe("b");
    expect(remote.initializeCalls).toBe(1);
  });

  it("retains the intent after lost response and reconciles an existing branch without resending", async () => {
    const remote = new BlankRemote();
    remote.lostResponse = true;
    const h = harness({ remote });
    const { target } = await inspect(h.engine);
    await expectSyncError(h.engine.initializeEmpty(target), "unknown-write");
    const restarted = h.restart();
    const recovery = await restarted.previewConnection();
    expect(recovery.kind).toBe("sync");
    expect(h.store.state.initialization?.repositoryId).toBe(REPO.id);
    expect(recovery.kind === "sync" && recovery.plan.initial).toBe(true);
    if (recovery.kind === "sync") await restarted.apply(recovery.plan);
    expect(h.store.state.initialization).toBeUndefined();
    expect(remote.initializeCalls).toBe(1);
    expect(remote.publishes).toHaveLength(0);
  });

  it("asks again if a lost send still leaves a proven empty repository", async () => {
    const remote = new BlankRemote();
    remote.failBeforeLanding = true;
    const h = harness({ remote });
    const { target } = await inspect(h.engine);
    await expectSyncError(h.engine.initializeEmpty(target), "unknown-write");
    const restarted = h.restart();
    const recovery = await inspect(restarted);
    expect(recovery.retry).toBe(true);
    expect(remote.initializeCalls).toBe(1);
    remote.failBeforeLanding = false;
    await restarted.initializeEmpty(recovery.target);
    expect(remote.initializeCalls).toBe(2);
  });

  it("retains the journal when the accepted seed is not exactly the expected marker tree", async () => {
    const remote = new BlankRemote();
    remote.extraContent = true;
    const h = harness({ remote });
    const { target } = await inspect(h.engine);
    await expectSyncError(h.engine.initializeEmpty(target), "unknown-write");
    expect(h.store.state.initialization?.repositoryId).toBe(REPO.id);
    expect(h.vault.writeLog).toHaveLength(0);
  });

  it("checks foreground state again after the adapter finishes network preflight", async () => {
    const remote = new BlankRemote();
    const h = harness({ remote });
    const { target } = await inspect(h.engine);
    let hidden = false;
    remote.onInitialize = () => { hidden = true; };
    await expectSyncError(h.engine.initializeEmpty(target, () => hidden), "cancelled");
    expect(remote.initializeCalls).toBe(0);
    expect(h.store.state.initialization).toBeUndefined();
  });

  it("journals before initialization and does not send after becoming suspended", async () => {
    const remote = new BlankRemote();
    const h = harness({ remote });
    const { target } = await inspect(h.engine);
    let hidden = false;
    h.store.onNextSave = () => { hidden = true; };
    await expectSyncError(h.engine.initializeEmpty(target, () => hidden), "cancelled");
    expect(remote.initializeCalls).toBe(0);
    expect(h.store.state.initialization).toBeUndefined();
  });
});

describe("guarded local edits during a run", () => {
  it("keeps a mid-run local edit when the vault refuses the guarded write", async () => {
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/Inbox/Idea.md": "remote idea" });
    const h = harness({ remote });

    const plan = await h.engine.preview();
    expect(actions(plan)).toEqual(["pull:Inbox/Idea.md"]);
    h.store.onNextSave = () => h.vault.editOnNextRead("Inbox/Idea.md", "typed during sync");

    const result = await h.engine.apply(plan);
    expect(result.pulled).toBe(0);
    expect(result.skipped).toBe(1);
    expect(h.vault.refusedWrites).toBe(1);
    const attempt = only(h.vault.writeLog);
    expect(attempt.expected).toBeNull();
    expect(h.vault.text("Inbox/Idea.md")).toBe("typed during sync");
    expect(anchorMap(h.store.state).has("Inbox/Idea.md")).toBe(false);
    expect(remote.publishes).toHaveLength(0);
  });

  it("detects a local edit that lands while the remote blob is being read", async () => {
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/Inbox/Idea.md": "remote idea" });
    const h = harness({ remote });

    const plan = await h.engine.preview();
    remote.onRead = () => h.vault.edit("Inbox/Idea.md", "typed during fetch");

    const result = await h.engine.apply(plan);
    expect(result.pulled).toBe(0);
    expect(result.skipped).toBe(1);
    expect(h.vault.writeLog).toHaveLength(0);
    expect(h.vault.text("Inbox/Idea.md")).toBe("typed during fetch");
  });

  it("stops before sending when the note changes after approval", async () => {
    const ctx = await pushSetup();
    const plan = await ctx.engine.preview();
    expect(actions(plan)).toEqual(["push:Notes/Log.md"]);
    ctx.store.onNextSave = () => ctx.vault.edit("Notes/Log.md", "edited during sync");

    const error = await expectSyncError(ctx.engine.apply(plan), "conflict");
    expect(error.message).toContain("刚刚发生变化");
    expect(ctx.remote.publishes).toHaveLength(0);
    expect(ctx.store.state.pending).toBeUndefined();
    expect(ctx.vault.text("Notes/Log.md")).toBe("edited during sync");
  });

  it("commits one immutable saved snapshot if editing continues while the upload is in flight", async () => {
    const h = await pushSetup();
    const plan = await h.engine.preview();
    h.remote.onPublish = () => h.vault.edit("Notes/Log.md", "typed after upload started");
    const result = await h.engine.apply(plan);
    expect(result.uploaded).toBe(1);
    expect(h.remote.publishes).toHaveLength(1);
    const published = h.remote.commits.get(h.remote.head)?.get("vault/Notes/Log.md");
    expect(published?.oid).toBe(await contentOid("v2 local"));
    expect(anchorMap(h.store.state).get("Notes/Log.md")).toBe(published?.oid);
    expect(h.vault.text("Notes/Log.md")).toBe("typed after upload started");
    const next = await h.engine.preview();
    expect(actions(next)).toEqual(["push:Notes/Log.md"]);
    expect(only(next.items).local).toBe(await contentOid("typed after upload started"));
  });

  it("does not fetch a deferred open note or prevent a different note from syncing", async () => {
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/Open.md": "remote new", "vault/Closed.md": "another note" });
    const h = harness({ remote, files: { "Open.md": "old" }, store: new MemoryStore(noteState({ "Open.md": await contentOid("old") })) });
    const vault = Object.assign(h.vault, { isPullDeferred: (path: string): boolean => path === "Open.md" });
    const preview = await h.engine.preview();
    const batch = nextBatch(preview, "vault", false);
    expect(batch.deferredPulls.map(item => item.path)).toEqual(["Open.md"]);
    expect(batch.pulls.map(item => item.path)).toEqual(["Closed.md"]);
    // Closing after preview does not silently add the file to the approved batch.
    vault.isPullDeferred = () => false;
    const result = await h.engine.apply(preview);
    expect(result.pulled).toBe(1);
    expect(result.skipped).toBe(1);
    expect(remote.readPaths).toEqual(["vault/Closed.md"]);
    expect(h.vault.text("Open.md")).toBe("old");
    expect(anchorMap(h.store.state).get("Open.md")).toBe(await contentOid("old"));
    expect((await h.engine.apply(await h.engine.preview())).pulled).toBe(1);
    expect(h.vault.text("Open.md")).toBe("remote new");
  });

  it("does not let a writable vault buffer mutate the payload after the batch is prepared", async () => {
    const h = await pushSetup();
    const plan = await h.engine.preview();
    const mutable = h.vault.files.get("Notes/Log.md")!;
    h.remote.onPublish = () => { mutable[0] = 120; };
    expect((await h.engine.apply(plan)).uploaded).toBe(1);
    expect(h.vault.text("Notes/Log.md")).toBe("x2 local");
    expect(h.remote.commits.get(h.remote.head)?.get("vault/Notes/Log.md")?.oid).toBe(await contentOid("v2 local"));
    expect(actions(await h.engine.preview())).toEqual(["push:Notes/Log.md"]);
  });

  it("rejects a plan after any local change", async () => {
    const ctx = await pushSetup();
    const plan = await ctx.engine.preview();
    ctx.vault.edit("Notes/Log.md", "edited before apply");

    const error = await expectSyncError(ctx.engine.apply(plan), "conflict");
    expect(error.message).toContain("请重新预览");
    expect(ctx.remote.publishes).toHaveLength(0);
  });

  it("invalidates the previous plan after a new preview", async () => {
    const ctx = await pushSetup();
    const first = await ctx.engine.preview();
    await ctx.engine.preview();

    const error = await expectSyncError(ctx.engine.apply(first), "conflict");
    expect(error.message).toContain("预览已经失效");
    expect(ctx.remote.publishes).toHaveLength(0);
  });
});

describe("unknown-write journal", () => {
  it("keeps the journal and never resends when the outcome is unknown", async () => {
    const ctx = await pushSetup();
    ctx.remote.publishError = new Error("socket hang up");
    const plan = await ctx.engine.preview();

    await expectSyncError(ctx.engine.apply(plan), "unknown-write");
    expect(ctx.remote.publishes).toHaveLength(1);
    expect(ctx.remote.head).toBe(HEAD0);

    const pending = pendingOf(ctx.store.state);
    expect(pending.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(pending.parent).toBe(HEAD0);
    expect(pending.repositoryId).toBe(REPO.id);
    expect(pending.effects).toEqual([{ path: "vault/Notes/Log.md", after: await contentOid("v2 local") }]);
    expect(pending.publication).toBeUndefined();

    await expectSyncError(ctx.engine.forgetReview(pending.id), "conflict");

    const restarted = ctx.restart();
    const next = await restarted.preview();
    expect(next.pending?.id).toBe(pending.id);
    expect(next.items).toEqual([]);
    expect(only(next.blocked).reason).toContain("已有待审或未知提交");
    expect(ctx.remote.evidenceChecks).toEqual([[pending.id, HEAD0, REPO.id]]);

    const result = await restarted.apply(next);
    expect(result.uploaded).toBe(0);
    expect(ctx.remote.publishes).toHaveLength(1);
    expect(ctx.store.state.pending?.id).toBe(pending.id);
  });

  it("recovers from positive evidence without uploading a second time", async () => {
    const ctx = await pushSetup();
    ctx.remote.publishError = new Error("gateway timeout");
    ctx.remote.landBeforeThrow = true;
    const plan = await ctx.engine.preview();

    await expectSyncError(ctx.engine.apply(plan), "unknown-write");
    expect(ctx.remote.publishes).toHaveLength(1);
    const landed = ctx.remote.head;
    expect(landed).not.toBe(HEAD0);
    const pending = pendingOf(ctx.store.state);
    expect(ctx.store.state.head).toBe(HEAD0);

    ctx.remote.publishError = undefined;
    ctx.remote.landBeforeThrow = false;
    ctx.remote.evidence = { mode: "direct", oid: landed };
    ctx.remote.ancestors.add(`${HEAD0}->${landed}`);

    const restarted = ctx.restart();
    const recovered = await restarted.preview();
    expect(recovered.items).toEqual([]);
    expect(recovered.pending).toBeUndefined();
    expect(recovered.initial).toBe(false);
    expect(ctx.store.state.pending).toBeUndefined();
    expect(ctx.store.state.head).toBe(landed);
    expect(ctx.remote.ancestryChecks).toContainEqual([HEAD0, landed, REPO.id]);
    expect(ctx.remote.publishes).toHaveLength(1);

    const result = await restarted.apply(recovered);
    expect(result.uploaded).toBe(0);
    expect(ctx.remote.publishes).toHaveLength(1);
    expect(result.publication).toBeUndefined();
    expect(pending.effects).toEqual([{ path: "vault/Notes/Log.md", after: await contentOid("v2 local") }]);
  });

  it("keeps the journal when the evidence commit does not contain the plan", async () => {
    const ctx = await pushSetup();
    ctx.remote.publishError = new Error("aborted");
    const plan = await ctx.engine.preview();
    await expectSyncError(ctx.engine.apply(plan), "unknown-write");
    const pending = pendingOf(ctx.store.state);

    await ctx.remote.commit(UNRELATED, { "vault/Other.md": "other" });
    ctx.remote.evidence = { mode: "direct", oid: UNRELATED };

    const error = await expectSyncError(ctx.restart().preview(), "unknown-write");
    expect(error.message).toContain("提交内容与计划不符");
    expect(pendingOf(ctx.store.state).id).toBe(pending.id);
    expect(ctx.remote.publishes).toHaveLength(1);
  });

  it("does not retain an upload journal when network preflight failed before the send", async () => {
    const h = await pushSetup();
    h.remote.publish = async () => { throw new SyncError("network", "repo preflight failed"); };
    await expectSyncError(h.engine.apply(await h.engine.preview()), "network");
    expect(h.store.state.pending).toBeUndefined();
    expect(h.remote.publishes).toHaveLength(0);
    expect(actions(await h.engine.preview())).toEqual(["push:Notes/Log.md"]);
  });

  it("clears the journal only for an explicitly classified rejection", async () => {
    const ctx = await pushSetup();
    ctx.remote.publishError = new SyncError("permission", "目标分支受保护。");
    const plan = await ctx.engine.preview();

    await expectSyncError(ctx.engine.apply(plan), "permission");
    expect(ctx.store.state.pending).toBeUndefined();
    expect(ctx.remote.publishes).toHaveLength(1);

    ctx.remote.publishError = undefined;
    const retry = await ctx.engine.preview();
    expect(actions(retry)).toEqual(["push:Notes/Log.md"]);
    const result = await ctx.engine.apply(retry);
    expect(result.uploaded).toBe(1);
    expect(ctx.remote.publishes).toHaveLength(2);
    expect(ctx.store.state.pending).toBeUndefined();
  });
});

describe("GitLab direct-write journal", () => {
  const binding = { provider: "gitlab", baseUrl: "https://gitlab.com" } as const;

  it("will not send a GitLab write without an exact commit to journal", async () => {
    const ctx = await pushSetup(binding);
    await expectSyncError(ctx.engine.apply(await ctx.engine.preview()), "local");
    expect(ctx.remote.publishes).toEqual([]);
    expect(ctx.store.state.pending).toBeUndefined();
  });

  it("keeps the exact candidate pending if it exists but is not on the target branch", async () => {
    const ctx = await pushSetup(binding);
    ctx.remote.expectedOid = HEAD1;
    ctx.remote.publishError = new Error("acknowledgement lost");
    ctx.remote.onPublish = () => expect(ctx.store.state.pending?.expectedOid).toBe(HEAD1);
    await expectSyncError(ctx.engine.apply(await ctx.engine.preview()), "unknown-write");

    await ctx.remote.commit(HEAD1, { "vault/Notes/Log.md": "v2 local" });
    // Even equal content at an unrelated head does not positively identify this write.
    await ctx.remote.commit(UNRELATED, { "vault/Notes/Log.md": "v2 local" });
    ctx.remote.ancestors.add(`${HEAD0}->${UNRELATED}`);
    ctx.remote.head = UNRELATED;
    const restarted = ctx.restart();
    const waiting = await restarted.preview();
    expect(waiting.pending?.expectedOid).toBe(HEAD1);
    expect((await restarted.apply(waiting)).uploaded).toBe(0);
    expect(ctx.remote.ancestryChecks).toContainEqual([HEAD1, UNRELATED, REPO.id]);
    expect(ctx.remote.evidenceChecks).toEqual([]);
    expect(ctx.remote.publishes).toHaveLength(1);
    expect(ctx.store.state.pending?.expectedOid).toBe(HEAD1);
  });

  it("does not accept a different well-formed commit ID as the result", async () => {
    const ctx = await pushSetup(binding);
    ctx.remote.expectedOid = HEAD1;
    ctx.remote.publicationFault = "different-oid";
    await expectSyncError(ctx.engine.apply(await ctx.engine.preview()), "unknown-write");
    expect(ctx.store.state.pending?.expectedOid).toBe(HEAD1);
    expect(ctx.store.state.head).toBe(HEAD0);
    expect((await ctx.restart().preview()).pending).toBeUndefined();
    expect(ctx.store.state.head).toBe(HEAD1);
    expect(ctx.remote.publishes).toHaveLength(1);
  });

  it("keeps the journal when the exact published commit contradicts the planned effects", async () => {
    const ctx = await pushSetup(binding);
    ctx.remote.expectedOid = HEAD1;
    ctx.remote.publishError = new Error("connection reset");
    await expectSyncError(ctx.engine.apply(await ctx.engine.preview()), "unknown-write");
    await ctx.remote.commit(HEAD1, { "vault/Notes/Log.md": "unrelated content" });
    ctx.remote.ancestors.add(`${HEAD0}->${HEAD1}`);
    ctx.remote.head = HEAD1;
    await expectSyncError(ctx.restart().preview(), "unknown-write");
    expect(ctx.store.state.pending?.expectedOid).toBe(HEAD1);
    expect(ctx.remote.publishes).toHaveLength(1);
  });
});

describe("GitLab legacy review recovery", () => {
  async function reviewPending() {
    const ctx = await pushSetup({ provider: "gitlab", baseUrl: "https://gitlab.com" }, "review");
    const plan = await ctx.engine.preview();
    const result = await ctx.engine.apply(plan);
    const staged = result.publication?.oid;
    if (staged === undefined) throw new Error("expected a staged review commit");
    return { ...ctx, result, staged, pendingId: pendingOf(ctx.store.state).id };
  }

  it("only stages a review commit and leaves the target baseline alone", async () => {
    const ctx = await reviewPending();

    expect(ctx.result.uploaded).toBe(1);
    expect(ctx.result.publication?.mode).toBe("review");
    expect(ctx.result.publication?.reviewUrl).toBe(REVIEW_URL);
    expect(ctx.remote.head).toBe(HEAD0);
    expect(ctx.store.state.head).toBe(HEAD0);
    expect(anchorMap(ctx.store.state).get("Notes/Log.md")).toBe(ctx.base.oid);
    const kept = pendingOf(ctx.store.state);
    expect(kept.publication?.mode).toBe("review");
    expect(kept.publication?.oid).toBe(ctx.staged);
    expect(ctx.remote.publishes).toHaveLength(1);
    expect(ctx.remote.commits.has(ctx.staged)).toBe(true);

    const waiting = await ctx.engine.preview();
    expect(waiting.pending?.id).toBe(kept.id);
    expect(waiting.items).toEqual([]);
    expect(only(waiting.blocked).reason).toContain("已有待审");
    expect(ctx.remote.publishes).toHaveLength(1);
  });

  it("recognizes the reviewed change once it lands on the target branch", async () => {
    const ctx = await reviewPending();
    promote(ctx.remote, ctx.staged, MERGED, HEAD0);

    const merged = await ctx.engine.preview();
    expect(merged.pending).toBeUndefined();
    expect(merged.items).toEqual([]);
    expect(merged.blocked).toEqual([]);
    expect(ctx.store.state.pending).toBeUndefined();
    expect(ctx.store.state.head).toBe(MERGED);
    expect(anchorMap(ctx.store.state).get("Notes/Log.md")).toBe(await contentOid("v2 local"));
    expect(ctx.remote.publishes).toHaveLength(1);
    expect(ctx.remote.evidenceChecks).toHaveLength(0);
  });

  it("recovers an old unacknowledged staging write after upgrading to direct pushes", async () => {
    const ctx = await reviewPending();
    const { publication, ...legacyJournal } = pendingOf(ctx.store.state);
    ctx.store.state.pending = legacyJournal;
    ctx.remote.mode = "direct";
    ctx.remote.evidence = publication ?? null;
    const restarted = ctx.restart();
    const waiting = await restarted.preview();
    expect(waiting.pending?.publication).toEqual(publication);
    expect(ctx.store.state.head).toBe(HEAD0);
    expect(ctx.remote.evidenceChecks).toEqual([[ctx.pendingId, HEAD0, REPO.id]]);
    const applied = await restarted.apply(waiting);
    expect(applied.uploaded).toBe(0);
    expect(ctx.remote.publishes).toHaveLength(1);
  });

  it("continues pulling after an upgraded connection observes a merge and a later edit", async () => {
    const ctx = await reviewPending();
    ctx.remote.mode = "direct";
    await ctx.remote.commit(MERGED, { "vault/Notes/Log.md": "updated after merge" });
    ctx.remote.head = MERGED;
    ctx.remote.ancestors.add(`${HEAD0}->${MERGED}`);
    ctx.remote.ancestors.add(`${ctx.staged}->${MERGED}`);
    const plan = await ctx.engine.preview();
    expect(plan.pending).toBeUndefined();
    expect(actions(plan)).toEqual(["pull:Notes/Log.md"]);
    expect((await ctx.engine.apply(plan)).pulled).toBe(1);
    expect(ctx.vault.text("Notes/Log.md")).toBe("updated after merge");
    expect(ctx.remote.publishes).toHaveLength(1);
  });

  it("detaches a known review commit without touching the remote branch", async () => {
    const ctx = await reviewPending();

    await ctx.engine.forgetReview(ctx.pendingId);
    expect(ctx.store.state.pending).toBeUndefined();
    expect(ctx.store.state.head).toBe(HEAD0);
    expect(ctx.remote.commits.has(ctx.staged)).toBe(true);
    expect(ctx.remote.publishes).toHaveLength(1);

    await expectSyncError(ctx.engine.forgetReview(ctx.pendingId), "conflict");
  });
});

describe("remote integrity", () => {
  it("refuses a remote note whose bytes do not hash to the tree entry", async () => {
    const advertised = await blobFixture("expected body");
    const remote = new FakeRemote();
    remote.setBlob(advertised.oid, utf8("tampered body"));
    remote.setEntry(HEAD0, { path: "vault/Bad.md", oid: advertised.oid, kind: "file", size: utf8("tampered body").length });
    const h = harness({ remote });

    const plan = await h.engine.preview();
    expect(actions(plan)).toEqual(["pull:Bad.md"]);
    const error = await expectSyncError(h.engine.apply(plan), "protocol");
    expect(error.message).toContain("哈希不符");
    expect(h.vault.text("Bad.md")).toBeNull();
    expect(h.remote.publishes).toHaveLength(0);
  });

  it("refuses a remote blob whose size contradicts the tree entry", async () => {
    const advertised = await blobFixture("small body");
    const remote = new FakeRemote();
    remote.setBlob(advertised.oid, advertised.bytes);
    remote.setEntry(HEAD0, { path: "vault/Big.md", oid: advertised.oid, kind: "file", size: 4096 });
    const h = harness({ remote });

    const plan = await h.engine.preview();
    const error = await expectSyncError(h.engine.apply(plan), "limit");
    expect(error.message).toContain("大小");
    expect(h.vault.text("Big.md")).toBeNull();
  });

  it("refuses an LFS pointer served as an attachment body", async () => {
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12\n`;
    const fixture = await blobFixture(pointer);
    const remote = new FakeRemote();
    remote.setBlob(fixture.oid, fixture.bytes);
    remote.setEntry(HEAD0, { path: "vault/Clip.png", oid: fixture.oid, kind: "file", size: fixture.size });
    const h = harness({ remote });

    const plan = await h.engine.preview();
    const error = await expectSyncError(h.engine.apply(plan), "protocol");
    expect(error.message).toContain("LFS");
    expect(h.vault.files.size).toBe(0);
  });

  it("refuses a snapshot whose head is not a commit id", async () => {
    const remote = new FakeRemote();
    remote.head = "deadbeef";
    remote.commits.set("deadbeef", new Map());
    const h = harness({ remote });

    const error = await expectSyncError(h.engine.preview(), "protocol");
    expect(error.message).toContain("提交 ID");
  });
});

describe("history and path safety", () => {
  it("stops when the pinned head is no longer reachable", async () => {
    const base = await blobFixture("v1");

    const unchecked = new FakeRemote();
    await unchecked.commit(HEAD0, { "vault/Notes/A.md": base });
    await unchecked.commit(REWRITTEN, { "vault/Notes/A.md": base });
    unchecked.head = REWRITTEN;
    delete unchecked.isAncestor;
    const blind = harness({
      remote: unchecked,
      files: { "Notes/A.md": "v1" },
      store: new MemoryStore(noteState({ "Notes/A.md": base.oid })),
    });
    expect((await expectSyncError(blind.engine.preview(), "conflict")).message).toContain("历史不可确认");

    const checked = new FakeRemote();
    await checked.commit(HEAD0, { "vault/Notes/A.md": base });
    await checked.commit(REWRITTEN, { "vault/Notes/A.md": base });
    checked.head = REWRITTEN;
    const verified = harness({
      remote: checked,
      files: { "Notes/A.md": "v1" },
      store: new MemoryStore(noteState({ "Notes/A.md": base.oid })),
    });
    expect((await expectSyncError(verified.engine.preview(), "conflict")).message).toContain("历史不可确认");
    expect(checked.ancestryChecks).toEqual([[HEAD0, REWRITTEN, REPO.id]]);
    expect(checked.publishes).toHaveLength(0);
    expect(verified.vault.text("Notes/A.md")).toBe("v1");
  });

  it("follows a verified fast-forward without losing the baseline", async () => {
    const base = await blobFixture("v1");
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/Notes/A.md": base });
    await remote.commit(HEAD1, { "vault/Notes/A.md": base, "vault/Notes/B.md": "new remote" });
    remote.head = HEAD1;
    remote.ancestors.add(`${HEAD0}->${HEAD1}`);
    const h = harness({
      remote,
      files: { "Notes/A.md": "v1" },
      store: new MemoryStore(noteState({ "Notes/A.md": base.oid })),
    });

    const plan = await h.engine.preview();
    expect(plan.initial).toBe(false);
    expect(plan.previouslyTracked).toBe(1);
    expect(actions(plan)).toEqual(["pull:Notes/B.md"]);

    const result = await h.engine.apply(plan);
    expect(result.pulled).toBe(1);
    expect(h.store.state.head).toBe(HEAD1);
    expect(anchorMap(h.store.state).get("Notes/A.md")).toBe(base.oid);
    expect(anchorMap(h.store.state).get("Notes/B.md")).toBe(await contentOid("new remote"));
  });

  it("refuses to reuse a baseline after the repository identity changed", async () => {
    const base = await blobFixture("v1");
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/Notes/A.md": base });
    const h = harness({
      remote,
      files: { "Notes/A.md": "v1" },
      store: new MemoryStore(noteState({ "Notes/A.md": base.oid }, { repositoryId: "other" })),
    });

    expect((await expectSyncError(h.engine.preview(), "conflict")).message).toContain("仓库身份已变化");
  });

  it("stops when the journal belongs to another repository", async () => {
    const base = await blobFixture("v1");
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/Notes/A.md": base });
    const pending: Pending = {
      id: "11111111-1111-4111-8111-111111111111",
      parent: HEAD0,
      repositoryId: "other",
      effects: [{ path: "vault/Notes/A.md", after: base.oid }],
    };
    const h = harness({
      remote,
      files: { "Notes/A.md": "v1" },
      store: new MemoryStore(noteState({ "Notes/A.md": base.oid }, { pending })),
    });

    expect((await expectSyncError(h.engine.preview(), "conflict")).message).toContain("恢复记录属于另一个仓库");
  });

  it("refuses case-variant paths between the vault and the repository", async () => {
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/notes/a.md": "remote" });
    const h = harness({ remote, files: { "Notes/A.md": "local" } });

    expect((await expectSyncError(h.engine.preview(), "conflict")).message).toContain("大小写或 Unicode 路径重名");
  });

  it("refuses a path that is both a file and a folder", async () => {
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/a.md/x.md": "child" });
    const h = harness({ remote, files: { "a.md": "file" } });

    expect((await expectSyncError(h.engine.preview(), "conflict")).message).toContain("同名文件与文件夹");
  });

  it("refuses a sync directory that collides with the repository layout", async () => {
    const caseVariant = new FakeRemote();
    await caseVariant.commit(HEAD0, { "Vault/Other.md": "remote" });
    const first = harness({ remote: caseVariant, files: { "Local.md": "local" } });
    expect((await expectSyncError(first.engine.preview(), "conflict")).message).toContain("同步目录");

    const exact = new FakeRemote();
    const fixture = await blobFixture("x");
    exact.setBlob(fixture.oid, fixture.bytes);
    exact.setEntry(HEAD0, { path: "vault", oid: fixture.oid, kind: "file", size: fixture.size });
    const second = harness({ remote: exact });
    expect((await expectSyncError(second.engine.preview(), "conflict")).message).toContain("同步目录");
  });

  it("blocks a remote attachment update instead of overwriting it in place", async () => {
    const base = await blobFixture("old image");
    const remote = new FakeRemote();
    await remote.commit(HEAD0, { "vault/Clip.png": await blobFixture("new image") });
    const vault = new MemoryVault();
    vault.files.set("Clip.png", base.bytes);
    const h = harness({ remote, vault, store: new MemoryStore(noteState({ "Clip.png": base.oid })) });

    const plan = await h.engine.preview();
    expect(plan.items).toEqual([]);
    const blocked = only(plan.blocked);
    expect(blocked.path).toBe("Clip.png");
    expect(blocked.reason).toContain("附件");

    await h.engine.apply(plan);
    expect(h.vault.text("Clip.png")).toBe("old image");
    expect(h.vault.files.get("Clip.png")).toEqual(base.bytes);
    expect(remote.publishes).toHaveLength(0);
  });

  it("blocks unsupported remote entries, non-portable paths and oversized files", async () => {
    const base = await blobFixture("base");
    const big = "x".repeat(5 * 1024 * 1024 + 1);
    const remote = new FakeRemote();
    remote.setBlob(base.oid, base.bytes);
    remote.setEntry(HEAD0, { path: "vault/Link.md", oid: base.oid, kind: "unsupported" });
    remote.setEntry(HEAD0, { path: "vault/bad:name.md", oid: base.oid, kind: "file", size: base.size });
    remote.setEntry(HEAD0, { path: "vault/Huge.md", oid: base.oid, kind: "file", size: big.length });
    const h = harness({ remote });

    const plan = await h.engine.preview();
    expect(plan.items).toEqual([]);
    expect(plan.blocked.map(entry => entry.path).sort()).toEqual(["Huge.md", "Link.md", "bad:name.md"]);
    for (const entry of plan.blocked) expect(entry.reason).toContain("不支持");

    const oversizedLocal = harness({ remote: new FakeRemote(), files: { "Big.md": big } });
    const localPlan = await oversizedLocal.engine.preview();
    expect(only(localPlan.blocked).reason).toContain("不支持");
  });

  it("supports a SHA-256 repository whose object ids are 64 hex characters", async () => {
    const sha256Head = "a".repeat(64);
    const sha256Ref = sha256Head;
    const remote = new FakeRemote({ head: sha256Head });
    const bytes = utf8("sha256 body");
    const oid = await blobOid(bytes, sha256Ref);
    expect(oid).toHaveLength(64);
    remote.setBlob(oid, bytes);
    remote.setEntry(sha256Head, { path: "vault/Notes/A.md", oid, kind: "file", size: bytes.length });
    const h = harness({ remote, files: { "Notes/Local.md": "local" } });

    const plan = await h.engine.preview();
    expect(actions(plan)).toEqual(["pull:Notes/A.md", "push:Notes/Local.md"]);
    const result = await h.engine.apply(plan);
    expect(result.pulled).toBe(1);
    expect(result.uploaded).toBe(1);
    expect(h.store.state.head).toHaveLength(64);
    expect(anchorMap(h.store.state).get("Notes/A.md")).toBe(oid);
    const publishedOid = result.publication?.oid ?? "";
    expect(publishedOid).toHaveLength(64);
    expect(publishedOid).not.toBe(sha256Head);
  });
});

describe("publication verification", () => {
  it("keeps the journal when the adapter reports a mismatched publication mode", async () => {
    const ctx = await pushSetup();
    ctx.remote.publicationFault = "mode";
    const plan = await ctx.engine.preview();

    const error = await expectSyncError(ctx.engine.apply(plan), "unknown-write");
    expect(error.message).toContain("已保留恢复记录");
    expect(ctx.store.state.pending).toBeDefined();
    expect(ctx.store.state.head).toBe(HEAD0);
    expect(ctx.vault.text("Notes/Log.md")).toBe("v2 local");
  });

  it("keeps the journal when the reported oid is not a commit id", async () => {
    const ctx = await pushSetup();
    ctx.remote.publicationFault = "oid";
    const plan = await ctx.engine.preview();

    await expectSyncError(ctx.engine.apply(plan), "unknown-write");
    expect(ctx.store.state.pending).toBeDefined();
    expect(ctx.store.state.head).toBe(HEAD0);
  });

  it("refuses to publish when a journal entry is already present", async () => {
    const ctx = await pushSetup();
    const existing: Pending = {
      id: "22222222-2222-4222-8222-222222222222",
      parent: HEAD0,
      repositoryId: REPO.id,
      // An effect the target does not contain, so the journal is neither verified nor cleared.
      effects: [{ path: "vault/Notes/Unlanded.md", after: "a".repeat(40) }],
      publication: { mode: "review", oid: HEAD0, reviewUrl: REVIEW_URL },
    };
    ctx.store.state.pending = existing;

    const plan = await ctx.engine.preview();
    expect(plan.items).toEqual([]);
    expect(only(plan.blocked).reason).toContain("已有待审");

    // With a journal present the push is blocked before the send, so apply is a no-op.
    const result = await ctx.engine.apply(plan, { allowDeletes: true });
    expect(result.uploaded).toBe(0);
    expect(ctx.remote.publishes).toHaveLength(0);
    expect(ctx.store.state.pending?.id).toBe(existing.id);
  });

  it("cannot forget a journal whose publication is still unknown", async () => {
    const ctx = await pushSetup();
    ctx.remote.publishError = new Error("reset by peer");
    const plan = await ctx.engine.preview();
    await expectSyncError(ctx.engine.apply(plan), "unknown-write");
    const pending = pendingOf(ctx.store.state);

    await expectSyncError(ctx.engine.forgetReview(pending.id), "conflict");
    expect(pendingOf(ctx.store.state).id).toBe(pending.id);
    await expectSyncError(ctx.engine.forgetReview("33333333-3333-4333-8333-333333333333"), "conflict");
    expect(pendingOf(ctx.store.state).id).toBe(pending.id);
    expect(ctx.remote.publishes).toHaveLength(1);
  });
});

describe("run lifecycle", () => {
  it("rejects a concurrent run and refuses to start after stop", async () => {
    const remote = new FakeRemote();
    const h = harness({ remote, files: { "A.md": "a" } });
    const held = gate();
    remote.gate = held.promise;

    const first = h.engine.preview();
    const busy = await expectSyncError(h.engine.preview(), "local");
    expect(busy.message).toContain("已有同步任务在运行");
    held.open();
    const plan = await first;
    expect(actions(plan)).toEqual(["push:A.md"]);

    h.engine.stop();
    await expectSyncError(h.engine.preview(), "cancelled");
    await expectSyncError(h.engine.apply(plan), "cancelled");
    expect(remote.publishes).toHaveLength(0);
  });

  it("stops when the caller is suspended", async () => {
    const h = harness({ files: { "A.md": "a" } });
    const error = await expectSyncError(h.engine.preview(() => true), "cancelled");
    expect(error.message).toContain("同步已暂停");
    expect(h.remote.snapshotCalls).toHaveLength(1);
  });
});
