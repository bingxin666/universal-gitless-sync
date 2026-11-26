import {
  INITIALIZATION_CONTENT,
  INITIALIZATION_MESSAGE,
  INITIALIZATION_PATH,
  MAX_BATCH_FILES,
  MAX_FILE_BYTES,
  MAX_REQUEST_BYTES,
  MAX_TREE_ENTRIES,
  SyncError,
  decodeJson,
  header,
} from "../model";
import type {
  Connection,
  EmptyRemote,
  HttpResponse,
  Publication,
  RemoteChange,
  RemoteEntry,
  RemoteRepository,
  RemoteSnapshot,
  RepoIdentity,
  Transport,
} from "../model";
import { ApiClient, unknownWrite } from "./http";
import type { RequestPhase } from "./http";
import { planChanges } from "./changes";
import type { ProviderConfig } from "./config";
import { normalizeConnection, webUrlFor } from "./config";
import type { PlannedChangeSet } from "./changes";
import {
  asArray,
  asBoolean,
  asNumber,
  asRecord,
  asString,
  assertObjectId,
  assertTransactionId,
  encodeBase64,
  encodeUtf8,
  hasExactTransactionTrailer,
  joinRepoPath,
  joinTreePath,
  optionalNumber,
  protocolError,
  assertReadableSize,
  gitBlobOid,
  readBase64Envelope,
  serverObjectId,
  serverPath,
  transactionTrailer,
  verifyBlobBytes,
} from "./support";

/**
 * GitHub.com adapter: REST for pinned reads and initial marker creation;
 * GraphQL `createCommitOnBranch` with `expectedHeadOid` for ordinary uploads.
 *
 * Fixed hosts: `https://api.github.com` for data and `https://github.com` for
 * links. Nothing the server returns may redirect a subsequent request.
 */

/**
 * Pinned API version. The adapters are written against the documented
 * 2022-11-28 response shapes; a different version is a deliberate change, not
 * a runtime negotiation.
 */
export const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_ACCEPT = "application/vnd.github+json";
const GITHUB_RAW_ACCEPT = "application/vnd.github.raw";

/** Bounded scan for `findPublication`; one page, no Link following. */
export const GITHUB_PUBLICATION_SCAN = 50;

/** Bound on visited tree items while walking subtrees after a truncated reply. */
const TREE_WALK_BUDGET = MAX_TREE_ENTRIES * 4;
/** Defence-in-depth against a cyclic or pathological tree graph. */
const MAX_TREE_DEPTH = 100;

/** A blob may arrive wrapped in JSON/base64, so allow the envelope overhead. */
const BLOB_RESPONSE_LIMIT = Math.ceil((MAX_FILE_BYTES * 4) / 3) + 64 * 1024;

interface TreeItem {
  readonly path: string;
  readonly mode: string;
  readonly type: string;
  readonly oid: string;
  readonly size?: number;
}

interface TreeListing {
  readonly items: readonly TreeItem[];
  readonly truncated: boolean;
}

/** The REST repository record, kept whole enough for the empty-state cross-check. */
interface RepositoryRecord {
  readonly identity: RepoIdentity;
  readonly nodeId?: string;
  /** Platform-configured default branch; present even when no branch exists yet. */
  readonly defaultBranch?: string;
}

/**
 * Empty-repository probe. `isEmpty` proves there is no branch history, the
 * explicitly null `defaultBranchRef` proves no default branch exists, and the
 * node id, name and visibility are then cross-checked against the REST record
 * so a relayed or mismatched answer cannot pass as proof.
 */
const EMPTY_REPOSITORY_QUERY =
  "query ($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {" +
  " id databaseId nameWithOwner isPrivate isEmpty defaultBranchRef { name } } }";

function parseJsonBody(response: HttpResponse, phase: RequestPhase): unknown {
  try {
    return decodeJson(response);
  } catch (error) {
    // A 2xx whose body cannot be parsed during a write is an indeterminate
    // result, not a definite failure.
    if (phase === "write") throw unknownWrite();
    throw error;
  }
}

function treeItem(value: unknown): TreeItem {
  const record = asRecord(value, "目录条目");
  const mode = asString(record["mode"], "文件模式");
  const type = asString(record["type"], "条目类型");
  if (type !== "blob" && type !== "tree" && type !== "commit") throw protocolError("条目类型");
  return {
    path: serverPath(record["path"], "条目路径"),
    mode,
    type,
    oid: serverObjectId(record["sha"], "条目对象"),
    size: optionalNumber(record["size"], "条目大小"),
  };
}

function classify(type: string, mode: string): RemoteEntry["kind"] {
  if (type !== "blob") return "unsupported";
  // Executable files would need a mode-preserving write; symlinks and
  // submodules are explicitly out of scope. All of them stay visible as
  // `unsupported` so the engine never reads them as deletions.
  return mode === "100644" ? "file" : "unsupported";
}

class GithubRepository implements RemoteRepository {
  readonly mode = "direct" as const;

  private readonly api: ApiClient;
  private readonly config: ProviderConfig;

  constructor(config: ProviderConfig, transport: Transport, getAccessToken: () => Promise<string>) {
    this.config = config;
    this.api = new ApiClient({ transport, getAccessToken, origin: config.apiBase });
  }

  private get repoBase(): string {
    return `/repos/${this.config.repositorySegments.map((segment) => encodeURIComponent(segment)).join("/")}`;
  }

  private get refPath(): string {
    const encoded = this.config.branch.split("/").map((segment) => encodeURIComponent(segment)).join("/");
    return `${this.repoBase}/git/ref/heads/${encoded}`;
  }

  private headers(): Record<string, string> {
    return { "x-github-api-version": GITHUB_API_VERSION };
  }

  async snapshot(oid?: string): Promise<RemoteSnapshot> {
    const repository = await this.identity();
    const head = oid === undefined ? await this.branchHead() : assertObjectId(oid, "快照提交");
    const treeOid = await this.commitTree(head);
    const entries = await this.treeEntries(treeOid);
    return { repository, head, entries };
  }

  async read(entry: RemoteEntry): Promise<Uint8Array> {
    if (entry.kind !== "file") throw new SyncError("local", "该远端对象类型不支持读取。");
    assertReadableSize(entry);
    const oid = assertObjectId(entry.oid, "文件对象");
    const response = await this.api.send(`${this.repoBase}/git/blobs/${oid}`, {
      accept: GITHUB_RAW_ACCEPT,
      extraHeaders: this.headers(),
      limit: BLOB_RESPONSE_LIMIT,
    }, "read");

    const contentType = (header(response, "content-type") ?? "").toLowerCase();
    let bytes: Uint8Array;
    if (contentType.includes("json")) {
      // The raw media type was not honoured. Accept only a fully identified
      // base64 envelope; anything else stays a protocol failure.
      const envelope = readBase64Envelope(parseJsonBody(response, "read"));
      if (envelope === undefined) throw protocolError("文件内容");
      if (envelope.oid !== oid) throw protocolError("文件对象");
      if (entry.size !== undefined && entry.size !== envelope.size) throw protocolError("文件大小");
      bytes = envelope.bytes;
    } else {
      bytes = response.bytes;
    }

    verifyBlobBytes(entry, bytes);
    return bytes;
  }

  /**
   * Positive empty-state proof. REST supplies the identity and the platform's
   * configured default branch; GraphQL proves `isEmpty` together with an
   * explicitly null `defaultBranchRef`, and its node id / numeric id is
   * cross-checked against the REST record so a mismatched or relayed answer
   * cannot pass as proof.
   *
   * A 404, a permission failure, an empty `branches` list or a missing ref is
   * never proof: only these two answers together are. A 409 from a Git data
   * endpoint means "empty or unavailable" and is therefore never consulted.
   *
   * Public and read-only connections may still report an empty repository, so
   * the caller can explain why initialization is refused; `initialize` is the
   * only place that writes, and it enforces private plus write access.
   */
  async detectEmpty(): Promise<EmptyRemote | null> {
    const state = await this.emptyState(await this.repositoryRecord());
    if (state.kind === "not-empty") return null;

    await this.refuseIfBranchesExist();

    if (state.branch === undefined) {
      throw new SyncError(
        "conflict",
        "仓库为空，但平台没有给出可用的默认分支；请先在平台上初始化仓库，再重新预览。",
      );
    }
    if (state.branch !== this.config.branch) {
      throw new SyncError(
        "conflict",
        `仓库为空，但平台的默认分支是 ${state.branch}，与当前设置的分支（${this.config.branch}）不一致；请把分支改为该默认分支后再初始化。`,
      );
    }
    return { repository: state.identity, branch: state.branch };
  }

  /**
   * Independent agreement from a different endpoint: a repository with no refs
   * lists zero branches. A contradiction is never resolved by guessing.
   */
  private async refuseIfBranchesExist(): Promise<void> {
    const branches = await this.listedBranches();
    if (branches !== null && branches > 0) {
      throw new SyncError("conflict", "仓库状态与分支列表不一致，远端可能刚刚变化；请重新预览。");
    }
  }

  /**
   * Count on the first page of the branch listing, or null when the endpoint
   * did not answer in a form that can be read. Null is "no extra evidence": it
   * never proves emptiness, and it never contradicts it either.
   */
  private async listedBranches(): Promise<number | null> {
    try {
      const response = await this.api.send(`${this.repoBase}/branches?per_page=1`, {
        accept: GITHUB_ACCEPT,
        extraHeaders: this.headers(),
      }, "read");
      const list = asArray(parseJsonBody(response, "read"), "分支列表");
      return list.length;
    } catch (error) {
      // The GraphQL result is primary proof. Don't bypass explicit auth,
      // rate-limit, network, or parse failures in the corroborating request.
      if (error instanceof SyncError && error.code === "not-found") return null;
      throw error;
    }
  }

  /**
   * Makes exactly one create-only seed write at the repository root and returns
   * the root commit id.
   *
   * Everything is re-proved immediately before the PUT: repository identity,
   * privacy, write access and emptiness. There is no `sha`, no overwrite and no
   * retry; a rejected first commit is a conflict for the engine to re-preview.
   */
  async initialize(target: EmptyRemote, beforeSend?: () => void): Promise<string> {
    if (!this.config.canWrite) throw new SyncError("permission", "当前连接是只读模式，不能初始化仓库。");
    const expected = this.validateTarget(target);

    // Two refusals are decided from the confirmed target alone, so they cost no
    // request. The target came from `detectEmpty`, which may honestly report a
    // public repository; refusing it here is the only place that matters.
    if (!expected.private) throw new SyncError("permission", "只允许初始化私有仓库；请在平台上初始化后重新预览。");
    if (expected.branch !== this.config.branch) {
      throw new SyncError("conflict", "初始化目标分支与连接配置不一致；请重新预览。");
    }

    // Refresh immediately before the first write. Nothing may be inserted
    // between this proof and the PUT below.
    const record = await this.repositoryRecord();
    if (record.identity.id !== expected.repositoryId) {
      throw new SyncError("conflict", "远端仓库身份已变化，请重新绑定后再同步。");
    }
    if (!record.identity.private) throw new SyncError("permission", "只允许初始化私有仓库。");
    const state = await this.emptyState(record);
    if (state.kind !== "empty") {
      throw new SyncError("conflict", "仓库已不再是空的（可能有其他设备刚刚初始化），请重新预览。");
    }
    if (state.branch === undefined) {
      throw new SyncError("conflict", "平台没有给出可用的默认分支；请先在平台上初始化仓库后重新预览。");
    }
    if (state.branch !== expected.branch) {
      throw new SyncError("conflict", "远端默认分支已变化，请重新预览。");
    }
    if (state.branch !== this.config.branch) {
      throw new SyncError("conflict", "当前设置的分支与平台默认分支不一致；请修改分支后再初始化。");
    }
    await this.refuseIfBranchesExist();

    const bytes = encodeUtf8(INITIALIZATION_CONTENT);
    const body = JSON.stringify({
      message: INITIALIZATION_MESSAGE,
      content: encodeBase64(bytes),
      branch: this.config.branch,
    });

    let response: HttpResponse;
    try {
      response = await this.api.send(`${this.repoBase}/contents/${encodeURIComponent(INITIALIZATION_PATH)}`, {
        method: "PUT",
        body,
        beforeSend,
        contentType: "application/json",
        accept: GITHUB_ACCEPT,
        extraHeaders: this.headers(),
        limit: MAX_REQUEST_BYTES,
      }, "write");
    } catch (error) {
      // 409/422 is a rejection (for example, a competing seed or branch rule).
      // Never retry or force it.
      if (error instanceof SyncError && error.code === "conflict") {
        throw new SyncError("conflict", "首提交被拒绝，仓库可能已被其他设备初始化；没有重试，请重新预览。");
      }
      throw error;
    }

    try {
      return this.readInitializationResult(response, bytes);
    } catch {
      // A 2xx with an unrecognised body cannot prove the marker was not
      // created. Keep the journal: the marker itself is deterministic.
      throw unknownWrite();
    }
  }

  /**
   * Accepts only a root-commit creation of this exact path with this exact
   * content. Anything else is an unknown write, never a success.
   */
  private readInitializationResult(response: HttpResponse, bytes: Uint8Array): string {
    const payload = asRecord(parseJsonBody(response, "read"), "初始化结果");
    const content = asRecord(payload["content"], "初始化结果");
    const commit = asRecord(payload["commit"], "初始化结果");
    if (serverPath(content["path"], "初始化路径") !== INITIALIZATION_PATH) throw protocolError("初始化路径");
    // The blob hash is the only proof that the accepted write is the fixed seed.
    if (serverObjectId(content["sha"], "初始化对象") !== gitBlobOid(bytes)) throw protocolError("初始化对象");
    const parents = asArray(commit["parents"], "初始化提交");
    if (parents.length !== 0) throw protocolError("初始化提交");
    return serverObjectId(commit["sha"], "初始化提交");
  }

  private validateTarget(target: EmptyRemote): { repositoryId: string; branch: string; private: boolean } {
    if (typeof target !== "object" || target === null) throw new SyncError("local", "初始化目标无效。");
    const repository = target.repository;
    if (typeof repository !== "object" || repository === null) throw new SyncError("local", "初始化目标无效。");
    const repositoryId = repository.id;
    if (typeof repositoryId !== "string" || !/^[1-9]\d*$/.test(repositoryId)) {
      throw new SyncError("local", "初始化目标无效。");
    }
    if (typeof repository.private !== "boolean") throw new SyncError("local", "初始化目标无效。");
    const branch = safeBranchName(typeof target.branch === "string" ? target.branch : undefined);
    if (branch === undefined) throw new SyncError("local", "初始化目标无效。");
    return { repositoryId, branch, private: repository.private };
  }

  /**
   * Proves "no branch history". Returns `not-empty` when emptiness is not
   * positively proven, and otherwise the confirmed identity plus the platform's
   * configured default branch — which is `undefined` when the platform did not
   * supply a usable one, so the caller can refuse instead of guessing.
   */
  private async emptyState(record: RepositoryRecord): Promise<
    { readonly kind: "not-empty" } | { readonly kind: "empty"; readonly identity: RepoIdentity; readonly branch?: string }
  > {
    const segments = record.identity.path.split("/");
    const owner = segments[0] as string;
    const name = segments[1] as string;
    const body = JSON.stringify({ query: EMPTY_REPOSITORY_QUERY, variables: { owner, name } });
    const response = await this.api.send("/graphql", {
      method: "POST",
      body,
      contentType: "application/json",
      accept: GITHUB_ACCEPT,
      extraHeaders: this.headers(),
      limit: MAX_REQUEST_BYTES,
    }, "read");

    const payload = asRecord(parseJsonBody(response, "read"), "空仓库状态");
    const errors = payload["errors"];
    if (errors !== undefined && errors !== null) {
      const list = asArray(errors, "空仓库状态");
      if (list.length > 0) throw graphqlReadFailure(list);
    }
    const data = payload["data"];
    if (data === undefined || data === null) return { kind: "not-empty" };
    const node = asRecord(data, "空仓库状态")["repository"];
    if (node === undefined || node === null) return { kind: "not-empty" };
    if (typeof node !== "object" || Array.isArray(node)) return { kind: "not-empty" };
    const repository = node as Record<string, unknown>;

    // Both halves of the proof are required: `isEmpty === true` alone would
    // also describe a repository whose default branch merely could not be
    // read, so the branch ref must also be explicitly present and null.
    if (repository["isEmpty"] !== true) return { kind: "not-empty" };
    if (!Object.prototype.hasOwnProperty.call(repository, "defaultBranchRef")) return { kind: "not-empty" };
    if (repository["defaultBranchRef"] !== null) return { kind: "not-empty" };

    // Tie the answer to the repository the REST record identified, so a
    // mismatched, relayed or stale answer can never pass as proof.
    if (repository["isPrivate"] !== record.identity.private) return { kind: "not-empty" };
    const nameWithOwner = repository["nameWithOwner"];
    if (typeof nameWithOwner !== "string") return { kind: "not-empty" };
    if (nameWithOwner.toLowerCase() !== record.identity.path.toLowerCase()) return { kind: "not-empty" };
    if (!sameRepositoryId(repository, record)) return { kind: "not-empty" };

    // Only the platform's configured default branch may be seeded: creating an
    // arbitrary branch would race with another device doing the same.
    const branch = safeBranchName(record.defaultBranch);
    return branch === undefined
      ? { kind: "empty", identity: record.identity }
      : { kind: "empty", identity: record.identity, branch };
  }

  async publish(
    snapshot: RemoteSnapshot,
    changes: readonly RemoteChange[],
    id: string,
    beforeSend?: () => void | Promise<void>,
  ): Promise<Publication> {
    const transaction = assertTransactionId(id);
    if (!this.config.canWrite) throw new SyncError("permission", "当前连接是只读模式，不能发布。");

    const repository = await this.identity();
    if (repository.id !== snapshot.repository.id) {
      throw new SyncError("conflict", "远端仓库身份已变化，请重新绑定后再同步。");
    }
    if (!repository.private) {
      throw new SyncError("permission", "只允许向私有仓库发布内容。");
    }

    const plan = planChanges(snapshot, changes, this.config.prefix);
    const vars = this.commitVariables(snapshot, plan, transaction);
    const body = JSON.stringify({
      query:
        "mutation ($input: CreateCommitOnBranchInput!) {" +
        " createCommitOnBranch(input: $input) { commit { oid } } }",
      variables: { input: vars },
    });
    // Measure the serialised request in UTF-8 bytes: `String.length` counts
    // UTF-16 units and would under-report non-ASCII paths and base64 boundaries.
    if (encodeUtf8(body).length > MAX_REQUEST_BYTES) {
      throw new SyncError("limit", "提交请求超过大小上限。");
    }

    const response = await this.api.send("/graphql", {
      method: "POST",
      body,
      beforeSend,
      contentType: "application/json",
      accept: GITHUB_ACCEPT,
      extraHeaders: this.headers(),
      limit: MAX_REQUEST_BYTES,
    }, "write");

    const payload = asRecord(parseJsonBody(response, "write"), "提交结果");
    const errors = payload["errors"];
    const data = payload["data"];
    const commit = data === undefined || data === null
      ? undefined
      : asRecord(data, "提交结果")["createCommitOnBranch"];

    if (commit !== undefined && commit !== null) {
      const record = asRecord(commit, "提交结果");
      const commitRecord = record["commit"];
      if (commitRecord !== undefined && commitRecord !== null) {
        const oid = serverObjectId(asRecord(commitRecord, "提交结果")["oid"], "提交对象");
        return { mode: "direct", oid };
      }
    }

    if (Array.isArray(errors) && errors.length > 0) {
      // An execution error can follow a committed mutation. Only classify
      // known rejections as definite; unknown errors keep the journal.
      throw graphqlFailure(errors);
    }
    // 2xx, no commit and no error: the result is unknown.
    throw unknownWrite();
  }

  async findPublication(id: string, parent: string, repositoryId: string): Promise<Publication | null> {
    const transaction = assertTransactionId(id);
    const expectedParent = assertObjectId(parent, "父提交");
    if (typeof repositoryId !== "string" || repositoryId.length === 0) return null;

    const repository = await this.identity();
    if (repository.id !== repositoryId) return null;

    const query = `?sha=${encodeURIComponent(this.config.branch)}&per_page=${GITHUB_PUBLICATION_SCAN}`;
    const response = await this.api.send(`${this.repoBase}/commits${query}`, {
      accept: GITHUB_ACCEPT,
      extraHeaders: this.headers(),
    }, "read");
    const list = asArray(parseJsonBody(response, "read"), "提交列表");

    for (const value of list) {
      const record = asRecord(value, "提交条目");
      const oid = serverObjectId(record["sha"], "提交对象");
      const detail = asRecord(record["commit"], "提交内容");
      const message = asString(detail["message"], "提交消息");
      if (!hasExactTransactionTrailer(message, transaction)) continue;
      if (!this.hasParent(record["parents"], expectedParent)) continue;

      // Confirm on the immutable commit object before reporting a publication.
      const confirmed = await this.confirmPublication(oid, transaction, expectedParent);
      if (confirmed) return confirmed;
    }
    return null;
  }

  async isAncestor(ancestor: string, head: string, repositoryId: string): Promise<boolean> {
    const older = assertObjectId(ancestor, "历史提交");
    const newer = assertObjectId(head, "目标提交");
    if ((await this.identity()).id !== repositoryId) return false;
    if (older === newer) return true;
    try {
      const response = await this.api.send(`${this.repoBase}/compare/${older}...${newer}?per_page=1`, {
        accept: GITHUB_ACCEPT, extraHeaders: this.headers(),
      }, "read");
      const record = asRecord(parseJsonBody(response, "read"), "分支历史");
      const status = asString(record["status"], "历史比较状态");
      if (!["ahead", "identical", "behind", "diverged"].includes(status)) throw protocolError("历史比较状态");
      const base = asRecord(record["merge_base_commit"], "共同祖先");
      return (status === "ahead" || status === "identical") && serverObjectId(base["sha"], "共同祖先") === older;
    } catch (error) {
      if (error instanceof SyncError && error.code === "not-found") return false;
      throw error;
    }
  }

  private hasParent(value: unknown, expected: string): boolean {
    if (!Array.isArray(value) || value.length === 0) return false;
    const first = asRecord(value[0], "父提交");
    return serverObjectId(first["sha"], "父提交") === expected;
  }

  private async confirmPublication(
    oid: string,
    transaction: string,
    parent: string,
  ): Promise<Publication | null> {
    const response = await this.api.send(`${this.repoBase}/git/commits/${oid}`, {
      accept: GITHUB_ACCEPT,
      extraHeaders: this.headers(),
    }, "read");
    const record = asRecord(parseJsonBody(response, "read"), "提交内容");
    if (serverObjectId(record["sha"], "提交对象") !== oid) return null;
    if (!hasExactTransactionTrailer(asString(record["message"], "提交消息"), transaction)) return null;
    if (!this.hasParent(record["parents"], parent)) return null;
    asRecord(record["tree"], "提交树");
    return { mode: "direct", oid };
  }

  private commitVariables(
    snapshot: RemoteSnapshot,
    plan: PlannedChangeSet,
    transaction: string,
  ): Record<string, unknown> {
    const headline = "chore(sync): apply vault changes";
    const body = transactionTrailer(transaction);
    if (!hasExactTransactionTrailer(`${headline}\n\n${body}`, transaction)) {
      throw new SyncError("local", "提交消息缺少事务标记。");
    }

    if (plan.writes.length + plan.deletes.length > MAX_BATCH_FILES) {
      throw new SyncError("limit", `单批变更不能超过 ${MAX_BATCH_FILES} 项。`);
    }

    return {
      branch: {
        repositoryNameWithOwner: this.config.repository,
        branchName: this.config.branch,
      },
      expectedHeadOid: snapshot.head,
      message: { headline, body },
      fileChanges: {
        additions: plan.writes.map((write) => ({
          path: joinRepoPath(this.config.prefix, write.path),
          contents: encodeBase64(write.bytes),
        })),
        deletions: plan.deletes.map((deletion) => ({
          path: joinRepoPath(this.config.prefix, deletion.path),
        })),
      },
    };
  }

  private async identity(): Promise<RepoIdentity> {
    return (await this.repositoryRecord()).identity;
  }

  /** The REST repository record plus the fields the empty-state proof needs. */
  private async repositoryRecord(): Promise<RepositoryRecord> {
    const response = await this.api.send(this.repoBase, {
      accept: GITHUB_ACCEPT,
      extraHeaders: this.headers(),
    }, "read");
    const body = asRecord(parseJsonBody(response, "read"), "仓库信息");
    const id = asNumber(body["id"], "仓库 ID");
    if (id <= 0) throw protocolError("仓库 ID");
    const isPrivate = asBoolean(body["private"], "仓库可见性");
    const fullName = asString(body["full_name"], "仓库名称");
    const segments = fullName.split("/");
    if (segments.length !== 2 || segments.some((segment) => segment.length === 0)) {
      throw protocolError("仓库名称");
    }
    const path = segments.join("/");
    if (path.toLowerCase() !== this.config.repository.toLowerCase()) {
      // The REST endpoint follows renames. Publishing into a repository that is
      // no longer the configured one needs an explicit rebind, not a guess.
      throw new SyncError("conflict", "仓库地址与远端不一致，可能已重命名或迁移，请重新绑定。");
    }
    // Both are optional metadata: an empty repository still carries a
    // configured default branch, but absence just means "no empty proof".
    const nodeId = typeof body["node_id"] === "string" && body["node_id"].length > 0
      ? (body["node_id"] as string)
      : undefined;
    const defaultBranch = typeof body["default_branch"] === "string"
      ? safeBranchName(body["default_branch"])
      : undefined;
    return {
      identity: { id: String(id), path, private: isPrivate, webUrl: webUrlFor(this.config, path) },
      nodeId,
      defaultBranch,
    };
  }

  private async branchHead(): Promise<string> {
    let response: HttpResponse;
    try {
      response = await this.api.send(this.refPath, {
        accept: GITHUB_ACCEPT,
        extraHeaders: this.headers(),
      }, "read");
    } catch (error) {
      if (error instanceof SyncError && error.code === "not-found") {
        throw new SyncError("not-found", "目标分支不存在，或仓库尚未初始化。");
      }
      throw error;
    }
    const body = asRecord(parseJsonBody(response, "read"), "分支引用");
    const object = asRecord(body["object"], "分支引用");
    if (asString(object["type"], "引用类型") !== "commit") throw protocolError("分支引用类型");
    return serverObjectId(object["sha"], "分支提交");
  }

  private async commitTree(commit: string): Promise<string> {
    const response = await this.api.send(`${this.repoBase}/git/commits/${commit}`, {
      accept: GITHUB_ACCEPT,
      extraHeaders: this.headers(),
    }, "read");
    const body = asRecord(parseJsonBody(response, "read"), "提交内容");
    if (serverObjectId(body["sha"], "提交对象") !== commit) throw protocolError("提交对象");
    const tree = asRecord(body["tree"], "提交树");
    return serverObjectId(tree["sha"], "树对象");
  }

  private async getTree(oid: string, recursive: boolean): Promise<TreeListing> {
    const suffix = recursive ? "?recursive=1" : "";
    const response = await this.api.send(`${this.repoBase}/git/trees/${oid}${suffix}`, {
      accept: GITHUB_ACCEPT,
      extraHeaders: this.headers(),
    }, "read");
    const body = asRecord(parseJsonBody(response, "read"), "目录内容");
    if (serverObjectId(body["sha"], "树对象") !== oid) throw protocolError("树对象");
    const truncated = asBoolean(body["truncated"], "目录截断标记");
    const items = asArray(body["tree"], "目录条目").map(treeItem);
    return { items, truncated };
  }

  private async treeEntries(treeOid: string): Promise<ReadonlyMap<string, RemoteEntry>> {
    const listing = await this.getTree(treeOid, true);
    if (!listing.truncated) return this.collect(listing.items);

    // The recursive listing is partial. Walk subtrees without `recursive`
    // instead of treating a truncated response as a complete (or empty) tree.
    const queue: Array<{ oid: string; base: string; depth: number }> = [{ oid: treeOid, base: "", depth: 0 }];
    const items: TreeItem[] = [];
    let budget = 0;

    while (queue.length > 0) {
      const node = queue.shift();
      if (node === undefined) break;
      // Depth, not object id, bounds the walk: two directories with identical
      // contents legitimately share a tree id, so id-based cycle detection
      // would reject a valid repository. A true cycle blows the depth budget.
      if (node.depth > MAX_TREE_DEPTH) {
        throw new SyncError("limit", "目录层级过深，已停止同步。");
      }
      const page = await this.getTree(node.oid, false);
      if (page.truncated) {
        throw new SyncError("limit", "目录条目过多，无法取得完整文件列表，已停止同步。");
      }
      for (const item of page.items) {
        budget += 1;
        if (budget > TREE_WALK_BUDGET) {
          throw new SyncError("limit", "目录条目过多，已停止同步。");
        }
        if (item.type === "tree") {
          queue.push({ oid: item.oid, base: joinTreePath(node.base, item.path), depth: node.depth + 1 });
          continue;
        }
        items.push({ ...item, path: joinTreePath(node.base, item.path) });
      }
    }
    return this.collect(items);
  }

  private collect(items: readonly TreeItem[]): ReadonlyMap<string, RemoteEntry> {
    const entries = new Map<string, RemoteEntry>();
    const prefix = this.config.prefix;
    for (const item of items) {
      if (item.type === "tree") continue;
      const relative = this.relativePath(item.path, prefix);
      if (relative === null) continue;
      if (entries.size >= MAX_TREE_ENTRIES) {
        throw new SyncError("limit", "文件数量超过同步上限。");
      }
      if (entries.has(relative)) throw protocolError("目录条目重复");
      // A size above the sync budget stays recorded: `read` then refuses early
      // instead of downloading a file the engine cannot store.
      const size = item.size;
      entries.set(relative, {
        path: relative,
        oid: item.oid,
        kind: classify(item.type, item.mode),
        size,
      });
    }
    return entries;
  }

  private relativePath(path: string, prefix: string): string | null {
    if (prefix.length === 0) return path;
    if (!path.startsWith(`${prefix}/`)) return null;
    const relative = path.slice(prefix.length + 1);
    return relative.length === 0 ? null : relative;
  }
}

/**
 * A branch name is only accepted from the platform when it is a plain, safe ref
 * name. Anything unusual is treated as "no usable branch", never as a value to
 * build a request from.
 */
function safeBranchName(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length === 0 || value.length > 255) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f~^:?*[\]\\]/.test(value)) return undefined;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//") || value.includes("..")) return undefined;
  if (value.startsWith("-") || value.endsWith(".lock") || value.endsWith(".")) return undefined;
  if (value === "@") return undefined;
  return value;
}

/**
 * Cross-check the GraphQL node against the REST record. The GraphQL `id` is the
 * node id and `databaseId` the numeric id; either matching the REST record is
 * enough, but one of them must match — otherwise the answer describes a
 * different repository.
 */
function sameRepositoryId(node: Record<string, unknown>, record: RepositoryRecord): boolean {
  const graphqlId = typeof node["id"] === "string" ? node["id"] : "";
  if (record.nodeId !== undefined && graphqlId === record.nodeId) return true;
  const databaseId = node["databaseId"];
  if (typeof databaseId === "number" && Number.isSafeInteger(databaseId) && databaseId > 0) {
    if (String(databaseId) === record.identity.id) return true;
  }
  return false;
}

/** Definite read-side GraphQL failures; anything else yields no empty proof. */
function graphqlReadFailure(errors: readonly unknown[]): SyncError {
  const record = typeof errors[0] === "object" && errors[0] !== null
    ? (errors[0] as Record<string, unknown>)
    : {};
  const type = typeof record["type"] === "string" ? record["type"] : "";
  switch (type) {
    case "UNAUTHENTICATED":
      return new SyncError("auth", "授权已失效，请重新登录。");
    case "FORBIDDEN":
    case "INSUFFICIENT_SCOPES":
      return new SyncError("permission", "当前授权没有访问该仓库的权限。");
    case "NOT_FOUND":
      return new SyncError("not-found", "仓库不存在或无法访问。");
    case "RATE_LIMITED":
      return new SyncError("rate-limit", "请求过于频繁，请稍后再试。");
    default:
      return new SyncError("protocol", "服务器返回的数据无法识别（空仓库状态）。");
  }
}

function graphqlFailure(errors: readonly unknown[]): SyncError {
  const first = errors[0];
  const record = typeof first === "object" && first !== null ? (first as Record<string, unknown>) : {};
  const type = typeof record["type"] === "string" ? (record["type"] as string) : "";
  switch (type) {
    case "UNAUTHENTICATED":
      return new SyncError("auth", "授权已失效，请重新登录。");
    case "FORBIDDEN":
    case "INSUFFICIENT_SCOPES":
      return new SyncError("permission", "当前授权没有写入该仓库的权限。");
    case "NOT_FOUND":
      return new SyncError("not-found", "仓库或分支不存在。");
    case "RATE_LIMITED":
      return new SyncError("rate-limit", "请求过于频繁，请稍后再试。");
    case "UNPROCESSABLE":
    case "UNPROCESSABLE_ENTITY":
    case "VALIDATION":
      return new SyncError("conflict", "远端拒绝这次提交，请重新预览。");
    default: {
      const message = typeof record["message"] === "string" ? record["message"] : "";
      if (/expected head oid does not match|expectedheadoid.*(?:stale|does not match)|expected[^\n]+(?:head|branch)[^\n]+to point to/i.test(message)) {
        return new SyncError("conflict", "目标分支已变化，请重新预览。");
      }
      return unknownWrite();
    }
  }
}

export function createGithubRepository(
  connection: Connection,
  transport: Transport,
  getAccessToken: () => Promise<string>,
): RemoteRepository {
  const config = normalizeConnection(connection);
  if (config.provider !== "github") throw new SyncError("local", "内部提供者不匹配。");
  return new GithubRepository(config, transport, getAccessToken);
}
