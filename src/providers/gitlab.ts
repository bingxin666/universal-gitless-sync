import {
  INITIALIZATION_CONTENT,
  INITIALIZATION_MESSAGE,
  INITIALIZATION_PATH,
  MAX_FILE_BYTES,
  MAX_REQUEST_BYTES,
  MAX_TREE_ENTRIES,
  SyncError,
  header,
} from "../model";
import type {
  BeforePublish,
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
import { buildGitCommit } from "./git-objects";
import type { GitTreeRecord } from "./git-objects";
import { GitLabSmartHttp } from "./gitlab-http";
import { normalizeConnection, webUrlFor } from "./config";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  assertObjectId,
  assertReadableSize,
  assertTransactionId,
  encodeBase64,
  encodeUtf8,
  hasExactTransactionTrailer,
  joinRepoPath,
  optionalNumber,
  protocolError,
  serverObjectId,
  serverPath,
  transactionTrailer,
  verifyBlobBytes,
} from "./support";

/**
 * GitLab.com / self-managed adapter.
 *
 * Reads use REST pinned to a commit. Writes to an existing branch verify its
 * base commit and tree independently, then conditionally advance just that ref
 * with Git Smart HTTP. Old staging branches are read only to recover v0.1 writes.
 */

/** Page size for tree paging; GitLab caps this endpoint at 100. */
const TREE_PAGE_SIZE = 100;
/** Hard bound so a misbehaving instance cannot stream pages forever. */
const TREE_MAX_PAGES = Math.ceil(MAX_TREE_ENTRIES / TREE_PAGE_SIZE) + 2;
/** Bounded publication scan; one extra page beyond the tree budget is enough. */
const PUBLICATION_SCAN_PAGE_SIZE = 50;
const BLOB_RESPONSE_LIMIT = MAX_FILE_BYTES + 64 * 1024;
/** Smallest page that can still show emptiness: one branch fills it. */
const BRANCH_PROOF_PAGE_SIZE = 1;

export const GITLAB_STAGING_PREFIX = "ugs-sync/";

interface GitLabTreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: GitTreeRecord["type"];
  readonly oid: string;
  readonly size?: number;
}

/** Metadata of one project, as far as the empty-repository decision needs it. */
interface ProjectState {
  readonly identity: RepoIdentity;
  /**
   * Only a literal `true` from the forge is positive proof. GitLab derives this
   * from `repository.empty?`, so it describes branch history, not visibility.
   */
  readonly emptyRepo: boolean;
  /**
   * The initial branch name GitLab itself records for the still-unborn
   * repository. Never evidence that a branch exists; `null` only when the
   * instance omits the field.
   */
  readonly defaultBranch: string | null;
}

function parseJsonBody(response: HttpResponse, phase: RequestPhase): unknown {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(response.bytes);
    return JSON.parse(text) as unknown;
  } catch {
    if (phase === "write") throw unknownWrite();
    throw protocolError("JSON 内容");
  }
}

function treeEntry(value: unknown): GitLabTreeEntry {
  const record = asRecord(value, "目录条目");
  const type = asString(record["type"], "条目类型");
  if (type !== "blob" && type !== "tree" && type !== "commit") throw protocolError("条目类型");
  return {
    path: serverPath(record["path"], "条目路径"),
    mode: asString(record["mode"], "文件模式"),
    type,
    oid: serverObjectId(record["id"], "条目对象"),
    size: optionalNumber(record["size"], "条目大小"),
  };
}

function classify(type: string, mode: string): RemoteEntry["kind"] {
  if (type !== "blob") return "unsupported";
  // 100755 (executable) and 120000 (symlink) cannot be rewritten without
  // silently changing the mode, so they are reported as unsupported.
  return mode === "100644" ? "file" : "unsupported";
}

/**
 * Parses `Link: <url>; rel="next"`, keeping only a page number when the URL is
 * on the fixed API origin, on the exact expected path, pinned to the same ref
 * and carrying nothing but the pagination query keys we set ourselves.
 */
export function parseNextPageFromLink(
  link: string | undefined,
  apiOrigin: string,
  expectedPath: string,
  pinnedRef: string,
): number | undefined {
  if (link === undefined || link.length === 0 || link.length > 8192) return undefined;
  const allowed = new Set(["ref", "per_page", "page", "recursive", "path", "pagination", "id", "with_last_commit"]);
  for (const part of link.split(",")) {
    const sections = part.split(";");
    const rawTarget = (sections[0] ?? "").trim();
    if (!rawTarget.startsWith("<") || !rawTarget.endsWith(">")) continue;
    const relations = sections.slice(1).map((item) => item.trim().toLowerCase().replace(/\s+/g, ""));
    if (!relations.includes('rel="next"')) continue;

    let url: URL;
    try {
      url = new URL(rawTarget.slice(1, -1));
    } catch {
      return undefined;
    }
    if (url.protocol !== "https:" || url.origin !== apiOrigin) return undefined;
    if (url.pathname !== expectedPath) return undefined;
    if (url.username !== "" || url.password !== "" || url.hash !== "") return undefined;
    for (const key of url.searchParams.keys()) {
      if (!allowed.has(key)) return undefined;
    }
    if (url.searchParams.get("ref") !== pinnedRef) return undefined;
    const page = url.searchParams.get("page");
    if (page === null || !/^[1-9][0-9]{0,5}$/.test(page)) return undefined;
    return Number(page);
  }
  return undefined;
}

class GitlabRepository implements RemoteRepository {
  readonly mode = "direct" as const;

  private readonly api: ApiClient;
  private readonly git: GitLabSmartHttp;
  private readonly fullTrees = new WeakMap<RemoteSnapshot, readonly GitTreeRecord[]>();
  private readonly config: ProviderConfig;
  private readonly apiOrigin: string;
  private projectNumericId: string | null = null;
  private projectStateValue: ProjectState | null = null;

  constructor(config: ProviderConfig, transport: Transport, getAccessToken: () => Promise<string>) {
    this.config = config;
    this.api = new ApiClient({ transport, getAccessToken, origin: config.apiBase });
    this.git = new GitLabSmartHttp(`${webUrlFor(config, config.repository)}.git`, transport, getAccessToken);
    this.apiOrigin = new URL(config.apiBase).origin;
  }

  async snapshot(oid?: string): Promise<RemoteSnapshot> {
    const repository = await this.identity(true);
    const head = oid === undefined ? await this.branchHead() : assertObjectId(oid, "快照提交");
    if (oid !== undefined) {
      // A pinned snapshot must still resolve to a real commit on this project.
      const project = await this.requireProject();
      const commit = await this.readCommit(project, head);
      if (commit === null) throw new SyncError("not-found", "指定的提交不存在。");
    }
    const { entries, fullTree } = await this.treeEntries(head);
    const snapshot = { repository, head, entries };
    this.fullTrees.set(snapshot, fullTree);
    return snapshot;
  }

  async read(entry: RemoteEntry): Promise<Uint8Array> {
    if (entry.kind !== "file") throw new SyncError("local", "该远端对象类型不支持读取。");
    assertReadableSize(entry);
    const id = assertObjectId(entry.oid, "文件对象");
    const project = await this.requireProject();
    const response = await this.api.send(`${project}/repository/blobs/${id}/raw`, {
      accept: "application/octet-stream",
      limit: BLOB_RESPONSE_LIMIT,
    }, "read");
    const contentType = (header(response, "content-type") ?? "").toLowerCase();
    if (contentType.includes("json")) {
      // The raw endpoint returns bytes. A JSON envelope means an error page or a
      // transcoding file API, and neither is safe as byte-level content.
      throw protocolError("文件内容类型");
    }
    verifyBlobBytes(entry, response.bytes);
    return response.bytes;
  }

  async publish(
    snapshot: RemoteSnapshot,
    changes: readonly RemoteChange[],
    id: string,
    beforeSend?: BeforePublish,
  ): Promise<Publication> {
    const transaction = assertTransactionId(id);
    if (!this.config.canWrite) throw new SyncError("permission", "当前连接是只读模式，不能发布。");
    await this.verifyWritable(snapshot.repository.id);
    const baseEntries = this.fullTrees.get(snapshot);
    if (!baseEntries) throw new SyncError("local", "直推需要由当前连接读取的固定快照，请重新预览。");
    const base = snapshot.head;
    if (!/^[a-f0-9]{40}$/.test(base) || /^0+$/.test(base)) {
      throw new SyncError("config", "GitLab 条件直推目前只支持 SHA-1 仓库。");
    }

    const plan = planChanges(snapshot, changes);
    const ref = `refs/heads/${this.config.branch}`;
    const baseTree = await this.git.verifyBase(ref, base);
    const author = await this.commitAuthor();
    const commit = await buildGitCommit({ baseCommit: base, baseTree, baseEntries,
      changes: [
        ...plan.writes.map(change => ({ path: joinRepoPath(this.config.prefix, change.path), bytes: change.bytes })),
        ...plan.deletes.map(change => ({ path: joinRepoPath(this.config.prefix, change.path) })),
      ],
      author, timestamp: Math.floor(Date.now() / 1000), message: commitMessage(transaction),
    });
    await this.git.push(ref, base, commit.oid, commit.pack, async expected => {
      await this.verifyWritable(snapshot.repository.id);
      await beforeSend?.(expected);
    });
    // A reported write must also be visible on this project's target branch,
    // not just in its object store. A newer descendant is fine.
    try {
      const tip = await this.branchHead();
      if (tip === commit.oid || await this.isAncestor(commit.oid, tip, snapshot.repository.id)) {
        return { mode: "direct", oid: commit.oid };
      }
    } catch { /* The send succeeded or is ambiguous; keep the journal. */ }
    throw unknownWrite("GitLab 已返回推送结果，但尚无法确认目标分支包含该提交。已保留恢复记录。");
  }

  private async verifyWritable(id: string): Promise<void> {
    const repository = await this.identity(true);
    if (repository.id !== id) throw new SyncError("conflict", "远端仓库身份已变化，请重新绑定后再同步。");
    if (!repository.private) throw new SyncError("permission", "只允许向私有仓库发布内容。");
  }

  private async commitAuthor(): Promise<{ name: string; email: string }> {
    const response = await this.api.send("/user", {}, "read");
    const user = asRecord(parseJsonBody(response, "read"), "GitLab 账号资料");
    const email = user["commit_email"];
    if (typeof email !== "string" || !/^[^\s<>\x00-\x1f\x7f@]+@[^\s<>\x00-\x1f\x7f@]+$/.test(email) || email.length > 254) {
      throw new SyncError("config", "无法读取有效的 GitLab 提交邮箱。请在 GitLab 个人设置配置提交邮箱（可用平台生成的私密邮箱）。");
    }
    const name = (typeof user["name"] === "string" ? user["name"] : "").replace(/[<>\x00-\x1f\x7f]/g, " ").trim();
    return { name: name || "Universal Gitless Sync", email };
  }

  async findPublication(id: string, parent: string, repositoryId: string): Promise<Publication | null> {
    const transaction = assertTransactionId(id);
    const expectedParent = assertObjectId(parent, "父提交");
    if (typeof repositoryId !== "string" || repositoryId.length === 0) return null;

    const repository = await this.identity();
    if (repository.id !== repositoryId) return null;

    const project = await this.requireProject();
    const staged = stagingBranch(transaction);
    const found = await this.findStagedPublication(project, staged, transaction, expectedParent);
    return found === null ? null : this.reviewPublication(found, staged);
  }

  async isAncestor(ancestor: string, head: string, repositoryId: string): Promise<boolean> {
    const older = assertObjectId(ancestor, "历史提交");
    const newer = assertObjectId(head, "目标提交");
    if ((await this.identity()).id !== repositoryId) return false;
    if (older === newer) return true;
    const project = await this.requireProject();
    try {
      const response = await this.api.send(`${project}/repository/merge_base?refs%5B%5D=${older}&refs%5B%5D=${newer}`, {}, "read");
      const record = asRecord(parseJsonBody(response, "read"), "共同祖先");
      return serverObjectId(record["id"], "共同祖先") === older;
    } catch (error) {
      if (error instanceof SyncError && error.code === "not-found") return false;
      throw error;
    }
  }

  /**
   * Positive empty-state proof.
   *
   * Only the project metadata can prove this: `empty_repo` is exactly
   * `repository.empty?`, i.e. the repository holds no branch history at all.
   * A missing branch, a 404 or a null `default_branch` are all produced by
   * repositories that do have commits and are therefore never proof.
   *
   * The metadata is only trusted once the branch listing independently agrees:
   * an empty first page of `/repository/branches` is what a repository with no
   * refs returns, while a stale `empty_repo` next to a real branch is a
   * contradiction that must not be resolved by guessing.
   */
  async detectEmpty(): Promise<EmptyRemote | null> {
    const state = await this.projectState(true);
    if (!state.emptyRepo) return null;

    const project = await this.requireProject();
    if (!await this.proveNoBranches(project)) {
      // The metadata said empty while refs exist: contradictory, so refuse
      // rather than pick an interpretation that could create a stray branch.
      throw new SyncError("protocol", "仓库状态与分支列表不一致，已停止同步。");
    }

    const branch = initialBranch(this.config.branch, state.defaultBranch);
    return { repository: state.identity, branch };
  }

  /**
   * The narrow first-commit exception: exactly one create action for the fixed
   * marker at the repository root, on the target branch, with no start ref and
   * `force: false`.
   *
   * GitLab defaults the start ref to this same target branch. If an unrelated
   * tool creates that branch in the final read/write gap, GitLab may append the
   * marker instead of creating a root commit. We never replace an existing path
   * or rewrite history, and a non-root response is not accepted as initialization.
   * Two plugin instances use the same create-only marker, so a competing write
   * cannot replace it.
   */
  async initialize(target: EmptyRemote, beforeSend?: () => void): Promise<string> {
    if (!this.config.canWrite) throw new SyncError("permission", "当前连接是只读模式，不能初始化仓库。");
    if (target.branch !== this.config.branch) {
      throw new SyncError("conflict", "初始化目标分支与连接配置不一致，已停止同步。");
    }

    const expected = await this.projectState(true);
    if (expected.identity.id !== target.repository.id) {
      throw new SyncError("conflict", "远端仓库身份已变化，请重新绑定后再同步。");
    }
    if (!expected.identity.private) {
      throw new SyncError("permission", "只允许向私有仓库发布内容。");
    }
    if (!expected.emptyRepo) {
      throw new SyncError("conflict", "仓库已不再为空，请重新同步。");
    }
    // The refreshed metadata must still name the branch this write would create.
    // Checking the target alone would let a changed initial branch slip through.
    initialBranch(target.branch, expected.defaultBranch);

    const project = await this.requireProject();
    if (!await this.proveNoBranches(project)) {
      throw new SyncError("conflict", "仓库已有分支，已停止初始化。");
    }

    const body = JSON.stringify({
      branch: target.branch,
      commit_message: INITIALIZATION_MESSAGE,
      force: false,
      actions: [
        {
          action: "create",
          file_path: INITIALIZATION_PATH,
          content: encodeBase64(encodeUtf8(INITIALIZATION_CONTENT)),
          encoding: "base64",
        },
      ],
    });

    const response = await this.api.send(`${project}/repository/commits`, {
      method: "POST",
      body,
      contentType: "application/json",
      limit: MAX_REQUEST_BYTES,
      beforeSend,
    }, "write");

    // A reported success is only accepted when the response describes a root
    // commit with the fixed message. Anything else (including a 2xx body that
    // cannot be read) may have written an unknown commit, so it is reported as
    // an unknown write: the engine then checks the branch and the marker.
    return initializationOid(parseJsonBody(response, "write"));
  }

  private reviewPublication(oid: string, staged: string): Publication {
    const query =
      "?merge_request%5Bsource_branch%5D=" + encodeURIComponent(staged) +
      "&merge_request%5Btarget_branch%5D=" + encodeURIComponent(this.config.branch);
    return {
      mode: "review",
      oid,
      reviewUrl: `${this.projectWebUrl()}/-/merge_requests/new${query}`,
    };
  }

  /**
   * Positive evidence only: a commit on the deterministic staging branch whose
   * trailer is exactly the transaction id and whose first parent is `parent`.
   */
  private async findStagedPublication(
    project: string,
    staged: string,
    transaction: string,
    parent: string,
  ): Promise<string | null> {
    const branchCommit = await this.readBranch(project, staged);
    if (branchCommit === null) return null;

    const direct = await this.confirmCommit(project, branchCommit, transaction, parent);
    if (direct !== null) return direct;

    // The branch may carry later commits; scan one bounded page of its history.
    const query = `?ref_name=${encodeURIComponent(staged)}&per_page=${PUBLICATION_SCAN_PAGE_SIZE}`;
    const response = await this.api.send(`${project}/repository/commits${query}`, {}, "read");
    const list = asArray(parseJsonBody(response, "read"), "提交列表");
    for (const value of list) {
      const record = asRecord(value, "提交条目");
      const oid = serverObjectId(record["id"], "提交对象");
      if (oid === branchCommit) continue;
      const found = await this.confirmCommit(project, oid, transaction, parent);
      if (found !== null) return found;
    }
    return null;
  }

  private async readBranch(project: string, branch: string): Promise<string | null> {
    const path = `${project}/repository/branches/${encodeURIComponent(branch)}`;
    try {
      const response = await this.api.send(path, {}, "read");
      const record = asRecord(parseJsonBody(response, "read"), "分支信息");
      const commit = asRecord(record["commit"], "分支提交");
      return serverObjectId(commit["id"], "分支提交");
    } catch (error) {
      if (error instanceof SyncError && error.code === "not-found") return null;
      throw error;
    }
  }

  /**
   * Whether the project holds no branch at all, proven positively.
   *
   * `per_page=1` is the smallest page that can still answer the question: an
   * empty array is a complete, successful page and therefore proves the
   * repository has no refs, while any entry disproves it. A malformed body
   * throws; there is no third outcome, so `false` is never a guess.
   */
  private async proveNoBranches(project: string): Promise<boolean> {
    const response = await this.api.send(
      `${project}/repository/branches?per_page=${BRANCH_PROOF_PAGE_SIZE}`,
      { accept: "application/json" },
      "read",
    );
    const list = asArray(parseJsonBody(response, "read"), "分支列表");
    return list.length === 0;
  }

  private async readCommit(project: string, oid: string): Promise<Record<string, unknown> | null> {
    try {
      const response = await this.api.send(`${project}/repository/commits/${oid}`, {}, "read");
      const record = asRecord(parseJsonBody(response, "read"), "提交内容");
      return serverObjectId(record["id"], "提交对象") === oid ? record : null;
    } catch (error) {
      if (error instanceof SyncError && error.code === "not-found") return null;
      throw error;
    }
  }

  private async confirmCommit(
    project: string,
    oid: string,
    transaction: string,
    parent: string,
  ): Promise<string | null> {
    const record = await this.readCommit(project, oid);
    if (record === null) return null;
    if (!hasExactTransactionTrailer(asString(record["message"], "提交消息"), transaction)) return null;
    const parents = asArray(record["parent_ids"], "提交父对象");
    if (parents.length !== 1) return null;
    if (serverObjectId(parents[0], "父提交") !== parent) return null;
    return oid;
  }

  private async identity(refresh = false): Promise<RepoIdentity> {
    return (await this.projectState(refresh)).identity;
  }

  /**
   * Reads the project metadata. The configured name is re-resolved on every
   * refresh: a numeric ID alone cannot detect name reuse, migration or
   * visibility changes.
   */
  private async projectState(refresh = false): Promise<ProjectState> {
    if (this.projectStateValue !== null && !refresh) return this.projectStateValue;

    const response = await this.api.send(`/projects/${this.config.repositoryEncoded}`, {}, "read");
    const body = asRecord(parseJsonBody(response, "read"), "仓库信息");
    const id = asNumber(body["id"], "仓库 ID");
    if (id <= 0) throw protocolError("仓库 ID");
    const visibility = asString(body["visibility"], "仓库可见性");
    const pathWithNamespace = asString(body["path_with_namespace"], "仓库路径");
    if (pathWithNamespace.toLowerCase() !== this.config.repository.toLowerCase()) {
      throw new SyncError("conflict", "仓库地址与远端不一致，可能已重命名或迁移，请重新绑定。");
    }

    this.projectNumericId = String(id);
    const identity: RepoIdentity = {
      id: this.projectNumericId,
      path: pathWithNamespace,
      private: visibility === "private",
      webUrl: webUrlFor(this.config, pathWithNamespace),
    };
    // `empty_repo` is a documented project field. It is read strictly: only a
    // literal `true` counts, and a missing or malformed value is simply "not
    // proven empty" rather than a protocol failure, so instances that never
    // send it keep working for every non-empty repository.
    const emptyRepo = body["empty_repo"] === true;
    const defaultBranch = optionalBranchName(body["default_branch"]);
    const state: ProjectState = { identity, emptyRepo, defaultBranch };
    this.projectStateValue = state;
    return state;
  }

  private async requireProject(): Promise<string> {
    await this.identity();
    if (this.projectNumericId === null) throw protocolError("仓库 ID");
    return `/projects/${this.projectNumericId}`;
  }

  private projectWebUrl(): string {
    return this.projectStateValue?.identity.webUrl ?? webUrlFor(this.config, this.config.repository);
  }

  private async branchHead(): Promise<string> {
    const project = await this.requireProject();
    const branch = await this.readBranch(project, this.config.branch);
    if (branch === null) throw new SyncError("not-found", "目标分支不存在，或仓库尚未初始化。");
    return branch;
  }

  private async treeEntries(head: string): Promise<{ entries: ReadonlyMap<string, RemoteEntry>; fullTree: readonly GitTreeRecord[] }> {
    const project = await this.requireProject();
    const entries = new Map<string, RemoteEntry>();
    const fullTree: GitTreeRecord[] = [];
    const seenPaths = new Set<string>();
    const seenPages = new Set<string>();
    let page = 1;
    let promised = false;

    for (;;) {
      if (page > TREE_MAX_PAGES) throw new SyncError("limit", "目录分页超过上限，已停止同步。");
      const path = `${project}/repository/tree` + pageQuery(head, page);
      const response = await this.api.send(path, { accept: "application/json" }, "read");
      const list = asArray(parseJsonBody(response, "read"), "目录内容");

      if (list.length === 0) {
        // A page promised by the paging indicators arrived empty: the walk is
        // incomplete, so refuse instead of reporting an empty/short tree.
        if (promised) throw new SyncError("protocol", "目录分页缺少内容，已停止同步。");
        return { entries, fullTree };
      }

      const firstItem = treeEntry(list[0]);
      // Different paths can legitimately share an identical first blob/tree hash.
      const signature = firstItem.path;
      if (seenPages.has(signature)) throw new SyncError("protocol", "目录分页重复，已停止同步。");
      seenPages.add(signature);

      for (const value of list) {
        const item = value === list[0] ? firstItem : treeEntry(value);
        if (fullTree.length >= MAX_TREE_ENTRIES) throw new SyncError("limit", "目录条目数量超过同步上限。");
        if (seenPaths.has(item.path)) throw protocolError("目录条目重复");
        seenPaths.add(item.path);
        fullTree.push(item);
        if (item.type === "tree") continue;
        const relative = stripPrefix(item.path, this.config.prefix);
        if (relative === null) continue;
        if (entries.size >= MAX_TREE_ENTRIES) throw new SyncError("limit", "文件数量超过同步上限。");
        if (entries.has(relative)) throw protocolError("目录条目重复");
        // A size above the sync budget stays recorded: `read` then refuses
        // early instead of downloading a file the engine cannot store.
        const size = item.size;
        entries.set(relative, { path: relative, oid: item.oid, kind: classify(item.type, item.mode), size });
      }

      const next = this.nextPage(response, path, head, page);
      if (next !== undefined) {
        announcedPageOk(next, page);
        promised = true;
        page = next;
        continue;
      }

      // A proxy can hide paging headers or lower the page size. Without
      // an explicit terminal X-Next-Page, prove the end using an empty page.
      if (header(response, "x-next-page")?.trim() === "") return { entries, fullTree };
      promised = false;
      page += 1;
    }
  }

  private nextPage(response: HttpResponse, expectedPath: string, head: string, page: number): number | undefined {
    const nextHeader = header(response, "x-next-page")?.trim();
    if (nextHeader !== undefined && nextHeader.length > 0) {
      if (!/^[1-9][0-9]{0,5}$/.test(nextHeader)) {
        throw new SyncError("protocol", "目录分页游标异常，已停止同步。");
      }
      return Number(nextHeader);
    }
    return parseNextPageFromLink(header(response, "link"), this.apiOrigin, expectedPath, head);
  }
}

function announcedPageOk(next: number, current: number): void {
  if (next !== current + 1) throw new SyncError("protocol", "目录分页游标异常，已停止同步。");
}

function pageQuery(head: string, page: number): string {
  return `?ref=${encodeURIComponent(head)}&recursive=true&per_page=${TREE_PAGE_SIZE}&page=${page}`;
}

function stagingBranch(transaction: string): string {
  const branch = `${GITLAB_STAGING_PREFIX}${transaction}`;
  if (branch.length > 255) throw new SyncError("local", "暂存分支名过长。");
  return branch;
}

function commitMessage(transaction: string): string {
  return `chore(sync): apply vault changes\n\n${transactionTrailer(transaction)}`;
}

function stripPrefix(path: string, prefix: string): string | null {
  if (prefix.length === 0) return path;
  if (!path.startsWith(`${prefix}/`)) return null;
  const relative = path.slice(prefix.length + 1);
  return relative.length === 0 ? null : relative;
}

/**
 * Validates the 2xx body of the initialization write.
 *
 * A 2xx means the request may have been executed, so a body that is not a
 * root commit carrying exactly the fixed message cannot be turned into a
 * definite failure: it is an unknown write. Every field read is also forced
 * through this path, so a malformed envelope never escapes as `protocol`.
 */
function initializationOid(payload: unknown): string {
  try {
    const record = asRecord(payload, "提交结果");
    const oid = serverObjectId(record["id"], "提交对象");
    const parents = asArray(record["parent_ids"], "提交父对象");
    if (parents.length !== 0) throw unknownWrite();
    const message = asString(record["message"], "提交消息");
    if (message !== INITIALIZATION_MESSAGE && message !== `${INITIALIZATION_MESSAGE}\n`) throw unknownWrite();
    return oid;
  } catch {
    throw unknownWrite("已收到初始化提交响应，但父提交或提交消息不符；保留恢复记录。");
  }
}

/** A server-reported branch name, or `null` when it is absent or unusable. */
function optionalBranchName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name.length === 0 || name.length > 255 ? null : name;
}

/** Older self-managed GitLab versions can default to master; never guess. */
function initialBranch(requested: string, metadataDefault: string | null): string {
  if (metadataDefault === null) {
    throw new SyncError("conflict", "GitLab 没有给出初始分支；请先在平台上初始化仓库，再重新预览。");
  }
  if (requested !== metadataDefault) {
    throw new SyncError("conflict", `初始分支是 ${metadataDefault}；请核对连接的目标分支后再初始化。`);
  }
  return requested;
}

/** Escapes a branch name for a GitLab path segment (slashes included). */
export function encodeRef(ref: string): string {
  return encodeURIComponent(ref);
}

export function gitlabStagingBranchName(transaction: string): string {
  return stagingBranch(transaction);
}

export function createGitlabRepository(
  connection: Connection,
  transport: Transport,
  getAccessToken: () => Promise<string>,
): RemoteRepository {
  const config = normalizeConnection(connection);
  if (config.provider !== "gitlab") throw new SyncError("local", "内部提供者不匹配。");
  return new GitlabRepository(config, transport, getAccessToken);
}
