import {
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
  readBase64Envelope,
  serverObjectId,
  serverPath,
  transactionTrailer,
  verifyBlobBytes,
} from "./support";

/**
 * GitHub.com adapter: REST for pinned reads, GraphQL `createCommitOnBranch`
 * with `expectedHeadOid` for the only write path.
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

  async publish(
    snapshot: RemoteSnapshot,
    changes: readonly RemoteChange[],
    id: string,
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
    const headline = "Universal Gitless Sync";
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
    return {
      id: String(id),
      path,
      private: isPrivate,
      webUrl: webUrlFor(this.config, path),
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
