import {
  MAX_BATCH_CONTENT_BYTES,
  MAX_BATCH_FILES,
  MAX_FILE_BYTES,
  MAX_REQUEST_BYTES,
  MAX_TREE_ENTRIES,
  SyncError,
} from "../model";
import type { ErrorCode } from "../model";
import { encodeUtf8, gitBlobOid, sha1Hex } from "./support";

/**
 * Deterministic git object construction for the GitLab conditional direct push.
 *
 * `changes.ts` already validated the plan (paths, aliases, per-file and batch
 * limits). This module is the last line of defence on the git wire: it rebuilds
 * the pinned tree from the complete recursive GitLab listing, rehashes every
 * advertised sub-tree to prove the hierarchy is consistent, applies the changes
 * and emits a PACK v2 stream with no deltas.
 *
 * Invariants that matter to a real receive-pack:
 *  - entries are ordered by the native git byte sort (a directory compares as if
 *    its name ended with "/"), never by locale or UTF-16 code-unit order;
 *  - modes are the canonical ASCII forms git itself writes — trees are `40000`,
 *    not GitLab's `040000`;
 *  - unchanged directories keep their existing object ids, so the pack carries
 *    only new blobs, changed trees and the single commit;
 *  - symlinks, executables and submodules are preserved verbatim and can never
 *    be rewritten or deleted, matching how the REST adapters classify them;
 *  - object ids are SHA-1; a 64-hex (SHA-256) repository fails closed instead of
 *    producing ids the receiver cannot verify.
 */

/** Zero-entry tree: `printf '' | git hash-object -t tree --stdin`. */
export const GIT_EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Room kept free inside MAX_REQUEST_BYTES for the pkt-line receive command
 * header (old/new ids, ref name, capabilities, flush packet) and the HTTP
 * envelope the transport wraps around the pack.
 */
export const PACK_RECEIVE_RESERVE_BYTES = 64 * 1024;

const GIT_MODE_TREE = "40000";
const GIT_MODE_FILE = "100644";
const GIT_MODE_GITLINK = "160000";
const GIT_MODE_SYMLINK = "120000";
const GIT_MODE_EXECUTABLE = "100755";
const GIT_TYPE_OBJECT = 0o100000;
const GIT_TYPE_MASK = 0o170000;

/**
 * One path segment per directory level. Deeper trees are pathological (git
 * itself becomes unusable long before), so refuse rather than recurse.
 */
const MAX_PATH_DEPTH = 64;
const MAX_SEGMENT_BYTES = 255;
const MAX_PATH_LENGTH = 4096;
const MAX_IDENTITY_BYTES = 256;
const MAX_EMAIL_BYTES = 254;
/** git timestamps are unsigned; this bound is also safely inside JS integers. */
const MAX_TIMESTAMP = 253_402_300_799;

const SHA1_PATTERN = /^[0-9a-f]{40}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const MODE_PATTERN = /^[0-7]{1,7}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const EMAIL_PATTERN = /^[^\s<>@]+@[^\s<>@]+$/;

type GitObjectType = "blob" | "tree" | "commit";

const PACK_TYPE_CODE: Readonly<Record<GitObjectType, number>> = { commit: 1, tree: 2, blob: 3 };

/** Deterministic pack order: blobs first, then trees, then the commit. */
const PACK_TYPE_RANK: Readonly<Record<GitObjectType, number>> = { blob: 0, tree: 1, commit: 2 };

export interface GitTreeRecord {
  readonly path: string;
  readonly mode: string;
  readonly oid: string;
  readonly type: "blob" | "tree" | "commit";
}

interface LeafNode {
  readonly kind: "blob" | "commit";
  readonly name: string;
  readonly nameBytes: Uint8Array;
  /** Canonical ASCII mode exactly as it must appear in the tree object. */
  readonly mode: string;
  readonly oid: string;
}

interface DirNode {
  readonly kind: "dir";
  readonly name: string;
  readonly nameBytes: Uint8Array;
  readonly children: Map<string, EntryNode>;
  /** The pinned listing advertised this directory explicitly. */
  explicit: boolean;
  /** The advertised object id, proven by rehashing in `resolveBase`. */
  advertisedOid: string | undefined;
  /** Advertised empty directory: kept even when it stays empty. */
  emptyAtBase: boolean;
  /** Object id of the base tree, before any change. */
  baseOid: string | undefined;
  oid: string | undefined;
  /** Payload of a rebuilt tree; only set when it enters the pack. */
  bytes: Uint8Array | undefined;
  /** A change touched this directory or one of its descendants. */
  dirty: boolean;
}

type EntryNode = LeafNode | DirNode;

interface PackObject {
  readonly type: GitObjectType;
  readonly bytes: Uint8Array;
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Splits a repository-relative path. `code` separates caller mistakes ("local")
 * from an untrustworthy server listing ("protocol"); size limits always report
 * "limit", matching the rest of the sync pipeline.
 */
function splitTreePath(path: unknown, code: ErrorCode): string[] {
  if (typeof path !== "string" || path.length === 0 || path.length > MAX_PATH_LENGTH) {
    throw new SyncError(code, "路径长度无效。");
  }
  if (path.includes("\\") || path.startsWith("/") || path.endsWith("/")) {
    throw new SyncError(code, "路径必须是合法的相对路径。");
  }
  if (hasLoneSurrogate(path) || CONTROL_CHARACTERS.test(path)) {
    throw new SyncError(code, "路径包含非法字符。");
  }
  const segments = path.split("/");
  if (segments.length > MAX_PATH_DEPTH) throw new SyncError("limit", "路径层级超过同步上限。");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new SyncError(code, "路径包含空段或相对段。");
    }
    // Measure the bytes git actually stores, not UTF-16 code units.
    if (encodeUtf8(segment).length > MAX_SEGMENT_BYTES) throw new SyncError("limit", "路径分段超过同步上限。");
  }
  return segments;
}

/** Accepts only SHA-1 object ids; a SHA-256 repository cannot be pushed here. */
function assertSha1ObjectId(value: unknown, code: ErrorCode): string {
  if (typeof value !== "string") throw new SyncError(code, "对象标识无效。");
  if (SHA256_PATTERN.test(value)) throw new SyncError(code, "不支持 SHA-256 仓库的 64 位对象标识。");
  if (!SHA1_PATTERN.test(value)) throw new SyncError(code, "对象标识无效。");
  return value.toLowerCase();
}

/**
 * Maps a GitLab mode string onto the canonical ASCII form git writes into a
 * tree object. Unknown file modes are preserved (never silently normalised),
 * because rewriting an entry's mode would change the tree id for a path the
 * caller did not touch.
 */
function canonicalMode(mode: unknown, type: unknown): { mode: string; kind: "blob" | "tree" | "commit" } {
  if (typeof mode !== "string" || !MODE_PATTERN.test(mode)) throw new SyncError("protocol", "文件模式无效。");
  const value = Number.parseInt(mode, 8);
  if (value === 0o40000) {
    if (type !== "tree") throw new SyncError("protocol", "文件模式与条目类型不一致。");
    return { mode: GIT_MODE_TREE, kind: "tree" };
  }
  if (value === 0o160000) {
    if (type !== "commit") throw new SyncError("protocol", "文件模式与条目类型不一致。");
    return { mode: GIT_MODE_GITLINK, kind: "commit" };
  }
  if (type !== "blob") throw new SyncError("protocol", "文件模式与条目类型不一致。");
  if (value === 0o120000) return { mode: GIT_MODE_SYMLINK, kind: "blob" };
  if (value === 0o100644) return { mode: GIT_MODE_FILE, kind: "blob" };
  if (value === 0o100755) return { mode: GIT_MODE_EXECUTABLE, kind: "blob" };
  // Historical group-writable variants (100664) exist in old repositories. Keep
  // them byte-for-byte; git's tree writer emits the mode with leading zeros
  // stripped, which is what `value.toString(8)` produces.
  if ((value & GIT_TYPE_MASK) === GIT_TYPE_OBJECT) return { mode: value.toString(8), kind: "blob" };
  throw new SyncError("protocol", "未知的 git 文件模式。");
}

/* ------------------------------------------------------------------ */
/* Git object encoding                                                 */
/* ------------------------------------------------------------------ */

/**
 * Object id of `"<type> <size>\0<body>"`. Also used to verify bytes fetched from
 * the server (for example the root tree source used as an extra base check).
 */
export function gitObjectId(type: GitObjectType, body: Uint8Array): string {
  const header = encodeUtf8(`${type} ${body.length}\u0000`);
  const combined = new Uint8Array(header.length + body.length);
  combined.set(header);
  combined.set(body, header.length);
  return sha1Hex(combined);
}

/** Verifies a fetched object source against the id the server advertised. */
export function verifyGitObjectSource(type: GitObjectType, expectedOid: string, body: Uint8Array): boolean {
  if (!SHA1_PATTERN.test(expectedOid)) return false;
  return gitObjectId(type, body) === expectedOid.toLowerCase();
}

function oidBytes(oid: string): Uint8Array {
  const bytes = new Uint8Array(20);
  for (let index = 0; index < 20; index += 1) {
    bytes[index] = Number.parseInt(oid.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** Lexicographic byte comparison; a shorter prefix sorts first. */
function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] as number) - (right[index] as number);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return left.length - right.length;
}

function entrySortKey(node: EntryNode): Uint8Array {
  if (node.kind !== "dir") return node.nameBytes;
  // git compares a directory as if its name ended with "/".
  const key = new Uint8Array(node.nameBytes.length + 1);
  key.set(node.nameBytes);
  key[node.nameBytes.length] = 0x2f;
  return key;
}

/**
 * Canonical tree payload. Each entry is exactly
 * `"<mode> <name>\0<20 raw oid bytes>"` — git stores no type token, the type is
 * implied by the mode — and entries are ordered by the native byte sort.
 */
function encodeTreeBytes(children: ReadonlyMap<string, EntryNode>): Uint8Array {
  const ordered = [...children.values()].map((node) => ({ node, key: entrySortKey(node) }));
  ordered.sort((left, right) => compareBytes(left.key, right.key));

  const views = ordered.map(({ node }) => {
    const mode = node.kind === "dir" ? GIT_MODE_TREE : node.mode;
    const oid = node.oid;
    if (oid === undefined) throw new SyncError("protocol", "目录子树的标识缺失。");
    return { head: encodeUtf8(`${mode} ${node.name}`), oid: oidBytes(oid) };
  });

  let total = 0;
  for (const view of views) total += view.head.length + 1 + 20;

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const view of views) {
    bytes.set(view.head, offset);
    offset += view.head.length;
    bytes[offset] = 0;
    offset += 1;
    bytes.set(view.oid, offset);
    offset += 20;
  }
  return bytes;
}

/* ------------------------------------------------------------------ */
/* Pinned base tree                                                    */
/* ------------------------------------------------------------------ */

function createDir(name: string): DirNode {
  return {
    kind: "dir",
    name,
    nameBytes: encodeUtf8(name),
    children: new Map(),
    explicit: false,
    advertisedOid: undefined,
    emptyAtBase: false,
    baseOid: undefined,
    oid: undefined,
    bytes: undefined,
    dirty: false,
  };
}

/**
 * Descends a path, creating missing directories. `dirty` is only set when a
 * change is being applied, so the base pass never rebuilds an unchanged tree.
 *
 * The base pass creates implicit parents because the order of a recursive
 * listing is not something this module should depend on; consistency is proven
 * afterwards by rehashing every directory that carried an advertised id.
 *
 * `budget` counts every node created, so a listing that expands into an
 * unreasonable number of directories fails on a limit rather than on memory.
 */
function descend(
  root: DirNode,
  segments: readonly string[],
  markDirty: boolean,
  code: ErrorCode,
  budget: { nodes: number },
): DirNode {
  let current = root;
  if (markDirty) current.dirty = true;
  for (const segment of segments) {
    const next = current.children.get(segment);
    if (next === undefined) {
      const created = createDir(segment);
      created.dirty = markDirty;
      current.children.set(segment, created);
      current = created;
      budget.nodes += 1;
      if (budget.nodes > MAX_TREE_ENTRIES) throw new SyncError("limit", "目录条目数量超过同步上限。");
      continue;
    }
    if (next.kind !== "dir") throw new SyncError(code, "目录层次与条目类型冲突。");
    if (markDirty) next.dirty = true;
    current = next;
  }
  return current;
}

function parentOf(
  root: DirNode,
  segments: readonly string[],
  markDirty: boolean,
  code: ErrorCode,
  budget: { nodes: number },
): DirNode {
  return descend(root, segments.slice(0, -1), markDirty, code, budget);
}

/**
 * Inserts one record of the complete recursive listing. Explicit directory
 * records carry authentic object ids and are rehashed in `resolveBase`; a
 * directory that only appears as an ancestor of a deeper path is implicit and
 * gets its id computed from the (verified) descendants.
 */
function insertBaseRecord(root: DirNode, record: GitTreeRecord, budget: { nodes: number }): void {
  const segments = splitTreePath(record.path, "protocol");
  const parsed = canonicalMode(record.mode, record.type);
  const oid = assertSha1ObjectId(record.oid, "protocol");
  const name = segments[segments.length - 1];
  if (name === undefined) throw new SyncError("protocol", "目录条目路径无效。");
  const parent = parentOf(root, segments, false, "protocol", budget);
  const existing = parent.children.get(name);

  if (parsed.kind === "tree") {
    if (existing !== undefined && existing.kind !== "dir") {
      throw new SyncError("protocol", "目录层次与条目类型冲突。");
    }
    const dir = existing ?? createDir(name);
    if (existing === undefined) {
      parent.children.set(name, dir);
      budget.nodes += 1;
      if (budget.nodes > MAX_TREE_ENTRIES) throw new SyncError("limit", "目录条目数量超过同步上限。");
    }
    if (dir.explicit) throw new SyncError("protocol", "目录条目重复。");
    dir.explicit = true;
    dir.advertisedOid = oid;
    return;
  }

  if (existing !== undefined) throw new SyncError("protocol", "目录条目重复或层次冲突。");
  parent.children.set(name, {
    kind: parsed.kind,
    name,
    nameBytes: encodeUtf8(name),
    mode: parsed.mode,
    oid,
  });
  budget.nodes += 1;
  if (budget.nodes > MAX_TREE_ENTRIES) throw new SyncError("limit", "目录条目数量超过同步上限。");
}

/**
 * Bottom-up verification of the pinned listing: every directory is rehashed
 * from its direct children and must reproduce the advertised sub-tree id, empty
 * directories included. A tree object only contains mode/name/oid triples, so a
 * complete recursive listing fully determines every tree id — no blob download
 * is required to prove the hierarchy.
 *
 * A missing child, a wrong ordering, a mis-encoded mode or an invented id all
 * fail here, before any object is packed.
 */
function resolveBase(node: DirNode): void {
  for (const child of node.children.values()) {
    if (child.kind === "dir") resolveBase(child);
  }
  const oid = gitObjectId("tree", encodeTreeBytes(node.children));
  node.baseOid = oid;
  node.oid = oid;
  if (!node.explicit) return;
  if (node.children.size === 0) node.emptyAtBase = true;
  if (node.advertisedOid !== undefined && node.advertisedOid !== oid) {
    throw new SyncError("conflict", "目录树与层级条目不一致，请重新同步。");
  }
}

function collectReachableBlobs(node: DirNode, into: Set<string>): void {
  for (const child of node.children.values()) {
    if (child.kind === "dir") collectReachableBlobs(child, into);
    else if (child.kind === "blob") into.add(child.oid);
  }
}

/**
 * Every tree object the receiver already owns. A rebuilt directory that happens
 * to reproduce one of these ids is referenced, not retransmitted.
 */
function collectReachableTrees(node: DirNode, into: Set<string>): void {
  if (node.baseOid !== undefined) into.add(node.baseOid);
  for (const child of node.children.values()) {
    if (child.kind === "dir") collectReachableTrees(child, into);
  }
}

/* ------------------------------------------------------------------ */
/* Applying changes                                                    */
/* ------------------------------------------------------------------ */

interface Application {
  /** New blob payloads that the receiver does not have yet, keyed by oid. */
  readonly blobs: Map<string, Uint8Array>;
  rawBytes: number;
}

function applyChange(
  root: DirNode,
  change: { readonly path: string; readonly bytes?: Uint8Array },
  reachableBaseBlobs: ReadonlySet<string>,
  application: Application,
  budget: { nodes: number },
): void {
  const segments = splitTreePath(change.path, "local");
  const name = segments[segments.length - 1];
  if (name === undefined) throw new SyncError("local", "变更路径无效。");
  const bytes = change.bytes;

  if (bytes === undefined) {
    const parent = parentOf(root, segments, true, "conflict", budget);
    const existing = parent.children.get(name);
    if (existing === undefined) throw new SyncError("conflict", "基准条目不存在，无法删除。");
    if (existing.kind === "dir") throw new SyncError("local", "不支持删除目录条目。");
    if (existing.mode !== GIT_MODE_FILE) {
      // Symlinks, executables and gitlinks must survive untouched.
      throw new SyncError("local", "不支持删除符号链接、子模块或特殊模式的对象。");
    }
    parent.children.delete(name);
    return;
  }

  if (!(bytes instanceof Uint8Array)) throw new SyncError("local", "文件内容必须是字节数组。");
  if (bytes.length > MAX_FILE_BYTES) throw new SyncError("limit", "文件超过同步大小上限。");
  application.rawBytes += bytes.length;
  if (application.rawBytes > MAX_BATCH_CONTENT_BYTES) throw new SyncError("limit", "单批内容超过大小上限。");

  const parent = parentOf(root, segments, true, "conflict", budget);
  const existing = parent.children.get(name);
  if (existing !== undefined) {
    if (existing.kind === "dir") throw new SyncError("local", "目标路径是目录条目。");
    if (existing.mode !== GIT_MODE_FILE) {
      throw new SyncError("local", "不支持改写符号链接、子模块或特殊模式的对象。");
    }
  }
  const oid = gitBlobOid(bytes);
  if (existing !== undefined && existing.oid === oid) return;
  parent.children.set(name, { kind: "blob", name, nameBytes: encodeUtf8(name), mode: GIT_MODE_FILE, oid });
  // The receiver already owns every blob reachable from the pinned commit.
  if (!reachableBaseBlobs.has(oid)) application.blobs.set(oid, bytes);
}

/**
 * Post-order rebuild: prune directories emptied by a deletion (an explicitly
 * empty, unmanaged directory stays), then rehash every dirty directory.
 */
function finalizeTree(node: DirNode, isRoot: boolean): void {
  for (const child of node.children.values()) {
    if (child.kind === "dir") finalizeTree(child, false);
  }
  for (const [name, child] of [...node.children]) {
    if (child.kind !== "dir" || child.emptyAtBase) continue;
    if (child.children.size === 0) {
      node.children.delete(name);
      node.dirty = true;
    }
  }
  if (!node.dirty) return;
  if (!isRoot && node.children.size === 0 && !node.emptyAtBase) {
    // Emptied: the parent prunes this node, so it never reaches the pack.
    node.oid = GIT_EMPTY_TREE_OID;
    node.bytes = undefined;
    return;
  }
  const bytes = encodeTreeBytes(node.children);
  node.oid = gitObjectId("tree", bytes);
  node.bytes = bytes;
}

function collectChangedTrees(node: DirNode, into: Map<string, Uint8Array>, reachable: ReadonlySet<string>): void {
  for (const child of node.children.values()) {
    if (child.kind === "dir") collectChangedTrees(child, into, reachable);
  }
  if (!node.dirty || node.bytes === undefined || node.oid === undefined) return;
  if (node.oid === node.baseOid) return;
  // A directory rebuilt into a shape the pinned commit already contains (for
  // example a rename back to an earlier location) needs no payload either.
  if (reachable.has(node.oid)) return;
  into.set(node.oid, node.bytes);
}

/* ------------------------------------------------------------------ */
/* Commit                                                              */
/* ------------------------------------------------------------------ */

interface Identity {
  readonly name: string;
  readonly email: string;
}

function assertIdentity(value: unknown, code: ErrorCode): Identity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SyncError(code, "提交身份无效。");
  }
  const record = value as Record<string, unknown>;
  const name = record["name"];
  const email = record["email"];
  if (typeof name !== "string" || typeof email !== "string") throw new SyncError(code, "提交身份无效。");
  // A name carrying a header separator, angle bracket or control character
  // would rewrite the commit object's headers.
  if (
    name.length === 0 ||
    name.trim() !== name ||
    encodeUtf8(name).length > MAX_IDENTITY_BYTES ||
    /[<>\n\r\u0000-\u001f\u007f]/.test(name) ||
    hasLoneSurrogate(name)
  ) {
    throw new SyncError(code, "提交者姓名无效。");
  }
  if (
    email.length === 0 ||
    encodeUtf8(email).length > MAX_EMAIL_BYTES ||
    !EMAIL_PATTERN.test(email) ||
    /[\u0000-\u001f\u007f]/.test(email) ||
    hasLoneSurrogate(email)
  ) {
    throw new SyncError(code, "提交者邮箱无效。");
  }
  return { name, email };
}

function assertTimestamp(value: unknown, code: ErrorCode): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_TIMESTAMP) {
    throw new SyncError(code, "提交时间必须是 UTC Unix 秒。");
  }
  return value;
}

/** Rejects text git could not store verbatim, then normalises to LF and one trailing newline. */
function normalizeMessage(value: unknown, code: ErrorCode): Uint8Array {
  if (typeof value !== "string") throw new SyncError(code, "提交信息无效。");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) || hasLoneSurrogate(value)) {
    throw new SyncError(code, "提交信息包含非法字符。");
  }
  const normalized = value.replace(/\r\n?/g, "\n").replace(/\n+$/u, "");
  return encodeUtf8(normalized.length === 0 ? "" : `${normalized}\n`);
}

/* ------------------------------------------------------------------ */
/* PACK v2                                                             */
/* ------------------------------------------------------------------ */

/** Big-endian object header: type in the high nibble, size as a 4-bit varint. */
function encodePackObjectHeader(type: GitObjectType, size: number): Uint8Array {
  const bytes: number[] = [];
  let remainder = size;
  let current = (PACK_TYPE_CODE[type] << 4) | (remainder & 0x0f);
  remainder = Math.floor(remainder / 16);
  while (remainder > 0) {
    bytes.push(current | 0x80);
    current = remainder & 0x7f;
    remainder = Math.floor(remainder / 128);
  }
  bytes.push(current);
  return Uint8Array.from(bytes);
}

function concatBytes(parts: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * A zlib stream of RFC 1951 stored blocks, used when the host exposes no
 * `CompressionStream` (older WebViews). Larger than deflate but exactly what git
 * expects, and it keeps this module dependency-free and deterministic.
 */
function storedZlib(bytes: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(bytes.length / 0xffff));
  const out = new Uint8Array(2 + bytes.length + blocks * 5 + 4);
  // CMF/FLG: deflate, 32 KiB window, no preset dictionary; 0x7801 % 31 === 0.
  out[0] = 0x78;
  out[1] = 0x01;
  let offset = 2;
  let read = 0;
  for (let index = 0; index < blocks; index += 1) {
    const length = Math.min(0xffff, bytes.length - read);
    out[offset] = index === blocks - 1 ? 1 : 0; // BFINAL on the last block only
    out[offset + 1] = length & 0xff;
    out[offset + 2] = (length >>> 8) & 0xff;
    out[offset + 3] = ~length & 0xff;
    out[offset + 4] = (~length >>> 8) & 0xff;
    out.set(bytes.subarray(read, read + length), offset + 5);
    offset += 5 + length;
    read += length;
  }
  let low = 1;
  let high = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    low = (low + (bytes[index] as number)) % 65521;
    high = (high + low) % 65521;
  }
  const adler = ((high << 16) | low) >>> 0;
  out[offset] = (adler >>> 24) & 0xff;
  out[offset + 1] = (adler >>> 16) & 0xff;
  out[offset + 2] = (adler >>> 8) & 0xff;
  out[offset + 3] = adler & 0xff;
  return out;
}

async function deflateWithStream(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream("deflate");
  const reader = stream.readable.getReader();
  const collected = (async (): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        chunks.push(value);
        total += value.length;
      }
    }
    return concatBytes(chunks, total);
  })();
  // Start draining before writing so the transform cannot back-pressure into a
  // deadlock, and swallow the rejection if the write side fails first.
  collected.catch(() => undefined);
  const writer = stream.writable.getWriter();
  try {
    // The payload is only ever a view over a plain ArrayBuffer here; the wider
    // `Uint8Array` type comes from the public input contract.
    await writer.write(bytes as Uint8Array<ArrayBuffer>);
    await writer.close();
  } catch {
    // The reader side surfaces the real error.
  }
  return collected;
}

async function zlibDeflate(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "function") {
    try {
      return await deflateWithStream(bytes);
    } catch {
      // Fall back to the portable encoder instead of failing a push.
    }
  }
  return storedZlib(bytes);
}

/** PACK v2, no deltas, SHA-1 trailer over every preceding byte. */
async function buildPack(objects: readonly PackObject[]): Promise<Uint8Array> {
  const header = new Uint8Array(12);
  header.set(encodeUtf8("PACK"), 0);
  const view = new DataView(header.buffer);
  view.setUint32(4, 2, false);
  view.setUint32(8, objects.length, false);

  const parts: Uint8Array[] = [header];
  let total = header.length;
  for (const object of objects) {
    const objectHeader = encodePackObjectHeader(object.type, object.bytes.length);
    const payload = await zlibDeflate(object.bytes);
    parts.push(objectHeader, payload);
    total += objectHeader.length + payload.length;
  }

  const body = concatBytes(parts, total);
  // The trailer is SHA-1 of the whole body, so it must be appended last.
  const trailer = oidBytes(sha1Hex(body));
  const pack = new Uint8Array(body.length + trailer.length);
  pack.set(body);
  pack.set(trailer, body.length);
  return pack;
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

export async function buildGitCommit(input: {
  readonly baseCommit: string;
  readonly baseEntries: readonly GitTreeRecord[];
  readonly baseTree?: string;
  readonly changes: readonly { readonly path: string; readonly bytes?: Uint8Array }[];
  readonly author: { readonly name: string; readonly email: string };
  readonly timestamp: number;
  readonly message: string;
}): Promise<{ readonly oid: string; readonly pack: Uint8Array; readonly treeOid: string }> {
  if (typeof input !== "object" || input === null) throw new SyncError("local", "提交参数无效。");

  const baseCommit = assertSha1ObjectId(input.baseCommit, "local");
  const author = assertIdentity(input.author, "local");
  const timestamp = assertTimestamp(input.timestamp, "local");
  const message = normalizeMessage(input.message, "local");

  const baseEntries = input.baseEntries;
  if (!Array.isArray(baseEntries)) throw new SyncError("local", "基准目录条目无效。");
  if (baseEntries.length > MAX_TREE_ENTRIES) throw new SyncError("limit", "目录条目数量超过同步上限。");

  const changes = input.changes;
  if (!Array.isArray(changes)) throw new SyncError("local", "变更列表无效。");
  if (changes.length === 0) throw new SyncError("local", "没有需要提交的变更。");
  if (changes.length > MAX_BATCH_FILES) {
    throw new SyncError("limit", `单批变更不能超过 ${MAX_BATCH_FILES} 项。`);
  }

  const seenPaths = new Set<string>();
  for (const change of changes) {
    if (typeof change !== "object" || change === null) throw new SyncError("local", "变更条目无效。");
    const path = splitTreePath(change.path, "local").join("/");
    if (seenPaths.has(path)) throw new SyncError("local", "同一批变更包含重复路径。");
    seenPaths.add(path);
  }

  // 1. Rebuild and verify the pinned tree.
  const root = createDir("");
  const budget = { nodes: 0 };
  for (const record of baseEntries) {
    if (typeof record !== "object" || record === null) throw new SyncError("protocol", "目录条目无效。");
    insertBaseRecord(root, record, budget);
  }
  resolveBase(root);

  const trustedBaseTree = input.baseTree === undefined ? undefined : assertSha1ObjectId(input.baseTree, "local");
  if (trustedBaseTree !== undefined && trustedBaseTree !== root.baseOid) {
    throw new SyncError("conflict", "基准树与目录条目不一致，请重新同步。");
  }

  // 2. Apply the plan on top of the verified base.
  const reachableBaseBlobs = new Set<string>();
  collectReachableBlobs(root, reachableBaseBlobs);
  const application: Application = { blobs: new Map(), rawBytes: 0 };
  for (const change of changes) applyChange(root, change, reachableBaseBlobs, application, budget);

  // 3. Rehash only the dirty directories, pruning those a deletion emptied.
  finalizeTree(root, true);
  const treeOid = root.oid;
  if (treeOid === undefined) throw new SyncError("protocol", "无法重建目录树。");

  // 4. One commit object: parent pinned exactly, author and committer identical
  //    at the same UTC instant so the object id is reproducible.
  const commitText =
    `tree ${treeOid}\n` +
    `parent ${baseCommit}\n` +
    `author ${author.name} <${author.email}> ${timestamp} +0000\n` +
    `committer ${author.name} <${author.email}> ${timestamp} +0000\n` +
    "\n";
  // Encode as UTF-8, not one byte per code unit: a non-ASCII name must not be
  // truncated into a different commit object.
  const header = encodeUtf8(commitText);
  const commitBody = new Uint8Array(header.length + message.length);
  commitBody.set(header);
  commitBody.set(message, header.length);
  const commitOid = gitObjectId("commit", commitBody);

  // 5. Pack new blobs, changed trees and the commit. Unchanged directories keep
  //    their existing ids and are not transmitted.
  const changedTrees = new Map<string, Uint8Array>();
  const reachableTrees = new Set<string>();
  collectReachableTrees(root, reachableTrees);
  collectChangedTrees(root, changedTrees, reachableTrees);
  const objects = new Map<string, PackObject>();
  for (const [oid, bytes] of application.blobs) objects.set(oid, { type: "blob", bytes });
  for (const [oid, bytes] of changedTrees) objects.set(oid, { type: "tree", bytes });
  objects.set(commitOid, { type: "commit", bytes: commitBody });

  const ordered = [...objects.entries()]
    .sort((left, right) => {
      const rank = PACK_TYPE_RANK[left[1].type] - PACK_TYPE_RANK[right[1].type];
      if (rank !== 0) return rank;
      return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
    })
    .map((entry) => entry[1]);

  const pack = await buildPack(ordered);
  if (pack.length + PACK_RECEIVE_RESERVE_BYTES > MAX_REQUEST_BYTES) {
    throw new SyncError("limit", "打包体积超过单次推送请求上限。");
  }

  return { oid: commitOid, pack, treeOid };
}
