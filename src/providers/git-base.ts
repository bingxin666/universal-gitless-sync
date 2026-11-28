import { MAX_RESPONSE_BYTES, SyncError } from "../model";
import { encodeUtf8, sha1Hex } from "./support";

/**
 * Bounded, read-only Git Smart HTTP (protocol v0) upload-pack client: it proves
 * that one pinned commit — the parent a sync is about to build on — exists on the
 * remote with exactly the expected object id, and returns that commit's tree.
 *
 * This is the independent cross-check for the REST listing in `gitlab.ts`. REST
 * tells us what the branch used to point at; this tells us, from the object
 * database itself, which tree the pinned parent actually has.
 *
 * Scope is deliberately narrow, and every part of it is what keeps the exchange
 * bounded:
 *  - protocol v0 only; anything else (v2 `version 2`, SHA-256 repositories) is
 *    rejected before a single byte is sent;
 *  - exactly one `want`, the pinned head, at the advertised object id;
 *  - `deepen 1` plus `filter tree:0`, so the server may return the tip commit
 *    and nothing else — no history walk, no trees, no blobs;
 *  - neither `side-band` nor `thin-pack` is requested, so the reply is plain
 *    pkt-lines followed by a raw packfile with no multiplexed framing;
 *  - the reply must contain exactly one non-delta commit object, and its SHA-1
 *    is recomputed from `commit <len>\0` plus the inflated bytes, so a server
 *    cannot substitute a different commit;
 *  - only the anchored leading `tree <40 hex>\n` header of that commit is read.
 *    The commit message and everything after it is never parsed, so nothing a
 *    remote writes into a message can influence the result.
 *
 * Everything here is pure: no network, no storage, no Git binary. The only
 * imports are the shared model and the runtime-neutral helpers, which keeps the
 * code usable from an Obsidian WebView.
 *
 * Error codes, and what the caller may assume after each:
 *  - "config":   invalid local argument (caller bug); nothing was sent.
 *  - "limit":    a payload exceeds a client cap; the result is not trustworthy.
 *  - "protocol": the advertisement or pack cannot be understood, or the remote
 *                speaks something this client refuses to use. Nothing is sent
 *                when this comes from `verifyUploadAdvertisement`.
 *  - "not-found": the configured ref is not advertised at all.
 *  - "conflict": the ref is advertised, but not at the pinned commit — the
 *                branch moved, or the server serves a different object.
 *  - "local":    the runtime cannot verify (no `DecompressionStream`).
 *
 * Server-supplied text — ref names, `ERR` payloads, agent strings, credentials,
 * URLs — is never copied into an error message: every message is a fixed,
 * client-authored string, and the `detail` tags below are compiler-checked
 * literals rather than remote data.
 */

/** Whole-response budget for the read: one commit plus framing, not history. */
export const MAX_BASE_PACK_RESPONSE_BYTES = 1024 * 1024;

const UPLOAD_SERVICE = "# service=git-upload-pack\n";
const FLUSH = "0000";
/** Git's LARGE_PACKET_MAX; the four header bytes are part of the length. */
const PACKET_MAX = 65520;
const OID_SHA1 = /^[0-9a-f]{40}$/;
const ZERO_OID = "0000000000000000000000000000000000000000";
const REF_PREFIX = "refs/";
const REF_MAX_LENGTH = 1024;
/** Git's rules for a ref name, plus NUL control and space (framing safety). */
// eslint-disable-next-line no-control-regex
const REF_FORBIDDEN = /[\u0000-\u0020\u007f~^:?*[\]\\]/;
// eslint-disable-next-line no-control-regex
const TEXT_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const ADVERTISEMENT_MAX_LINES = 100_000;

/**
 * Both capabilities must be advertised, or the request we build would be
 * rejected by the server (or silently ignored, which is worse: an unfiltered
 * deepen is still bounded, but a server that ignores `filter` sends trees).
 */
const REQUIRED_CAPABILITIES = ["shallow", "filter"] as const;

/** Git advertises an empty repository as one zero-oid pseudo-ref. */
const EMPTY_MARKER = "capabilities^{}";
/**
 * The other pseudo-ref in an advertisement: when HEAD resolves, Git lists it
 * first so the first line still carries the capability list. It is matched
 * literally; no other name outside `refs/` is accepted.
 */
const HEAD_MARKER = "HEAD";

const PACK_MAGIC = [0x50, 0x41, 0x43, 0x4b] as const;
const PACK_HEADER_BYTES = 12;
const PACK_CHECKSUM_BYTES = 20;
const PACK_VERSION_MIN = 2;
const PACK_VERSION_MAX = 3;
/** Exactly one object: the pinned commit. History would mean `deepen` was ignored. */
const PACK_OBJECTS_EXPECTED = 1;
const OBJECT_TYPE_COMMIT = 1;
const OBJECT_TYPE_OFS_DELTA = 6;
const OBJECT_TYPE_REF_DELTA = 7;
/** A commit larger than this is not a commit we will reason about. */
const COMMIT_BYTES_MAX = 512 * 1024;

const TREE_KEYWORD = "tree ";
const TREE_LINE_LENGTH = 5 + 40 + 1;
const LF = 0x0a;

const UTF8 = new TextDecoder("utf-8");

function configError(detail: string): SyncError {
  return new SyncError("config", `读取基础提交的参数无效（${detail}）。`);
}

function protocolError(detail: string): SyncError {
  return new SyncError("protocol", `远端 Git 读取公告无法识别（${detail}）。`);
}

function packError(detail: string): SyncError {
  return new SyncError("protocol", `远端提交数据包无法识别（${detail}）。`);
}

function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw configError("响应不是字节数组");
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function hexOf(bytes: Uint8Array): string {
  let text = "";
  for (let index = 0; index < bytes.length; index += 1) text += (bytes[index] as number).toString(16).padStart(2, "0");
  return text;
}

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) target[offset + index] = text.charCodeAt(index) & 0xff;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return merged;
}

/**
 * A ref this client may read: a real `refs/...` name. It is only ever compared,
 * never written to the wire, but validating it keeps the comparison meaningful
 * and keeps a caller's typo from looking like a remote mismatch.
 */
function checkReadRef(ref: string): string {
  if (typeof ref !== "string" || ref.length === 0) throw configError("目标引用为空");
  if (ref.length > REF_MAX_LENGTH) throw configError("目标引用过长");
  if (!ref.startsWith(REF_PREFIX)) throw configError("只能读取 refs 下的引用");
  if (REF_FORBIDDEN.test(ref)) throw configError("目标引用包含控制字符或保留字符");
  for (let index = 0; index < ref.length; index += 1) {
    const code = ref.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdfff) throw configError("目标引用包含无效字符");
  }
  if (ref.length <= REF_PREFIX.length) throw configError("目标引用为空");
  if (ref.endsWith("/") || ref.includes("//")) throw configError("目标引用格式不正确");
  if (ref.includes("..") || ref.includes("@{") || ref.endsWith(".")) throw configError("目标引用格式不正确");
  for (const segment of ref.slice(REF_PREFIX.length).split("/")) {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.endsWith(".lock")) {
      throw configError("目标引用格式不正确");
    }
  }
  return ref;
}

/** The pinned parent must be a canonical lowercase SHA-1, and never the zero id. */
function checkOid(label: string, value: string): string {
  if (typeof value !== "string" || !OID_SHA1.test(value)) throw configError(`${label}不是 40 位小写 SHA-1`);
  if (value === ZERO_OID) throw configError(`${label}不能是全零提交`);
  return value;
}

type Packet = { readonly kind: "flush" } | { readonly kind: "data"; readonly payload: Uint8Array };

function hexDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  return -1;
}

/** Reads one pkt-line; `null` means clean end of input. */
function readPacket(
  bytes: Uint8Array,
  offset: number,
  malformed: () => SyncError,
): { packet: Packet; next: number } | null {
  if (offset >= bytes.length) return null;
  if (bytes.length - offset < 4) throw malformed();
  let length = 0;
  for (let index = 0; index < 4; index += 1) {
    const digit = hexDigit(bytes[offset + index] as number);
    if (digit < 0) throw malformed();
    length = (length << 4) | digit;
  }
  if (length === 0) return { packet: { kind: "flush" }, next: offset + 4 };
  // 1..3 are reserved/delimiter packets; no packet may exceed LARGE_PACKET_MAX.
  if (length < 4 || length > PACKET_MAX) throw malformed();
  const end = offset + length;
  if (end > bytes.length) throw malformed();
  return { packet: { kind: "data", payload: bytes.subarray(offset + 4, end) }, next: end };
}

/** Advertisement and status lines are text with an optional single trailing LF. */
function lineText(payload: Uint8Array): string {
  let end = payload.length;
  if (end > 0 && payload[end - 1] === LF) end -= 1;
  if (end > 0 && payload[end - 1] === 0x0d) end -= 1;
  return UTF8.decode(payload.subarray(0, end));
}

interface RefEntry {
  readonly oid: string;
  readonly name: string;
  readonly capabilities: readonly string[];
  readonly emptyMarker: boolean;
}

function parseRefEntry(payload: Uint8Array, first: boolean): RefEntry {
  const text = lineText(payload);
  if (text.length === 0) throw protocolError("空引用行");
  const nul = text.indexOf("\u0000");
  if (first && nul < 0) throw protocolError("首行缺少能力列表");
  if (!first && nul >= 0) throw protocolError("非首行包含能力列表");
  const head = nul < 0 ? text : text.slice(0, nul);
  const capabilities: string = nul < 0 ? "" : text.slice(nul + 1);
  // Tested after the split: NUL is the one control character a ref line may
  // carry, and only as the head/capability separator handled just above.
  if (TEXT_FORBIDDEN.test(head) || TEXT_FORBIDDEN.test(capabilities)) throw protocolError("引用行包含控制字符");

  if (head.charAt(40) !== " ") {
    // 64 hexadecimal digits means the remote speaks SHA-256, whose object ids
    // cannot be compared with the SHA-1 baseline this client pins.
    if (/^[0-9a-f]{64}$/.test(head.slice(0, 64)) && head.charAt(64) === " ") {
      throw protocolError("远端使用非 SHA-1 对象格式");
    }
    throw protocolError("引用行格式");
  }
  if (head.indexOf(" ") !== 40) throw protocolError("引用行格式");
  const oid = head.slice(0, 40);
  if (!OID_SHA1.test(oid)) throw protocolError("提交标识格式");
  const name = head.slice(41);
  if (name.length === 0 || name.indexOf(" ") >= 0) throw protocolError("引用名格式");

  const emptyMarker = name === EMPTY_MARKER;
  const headMarker = name === HEAD_MARKER;
  if (emptyMarker) {
    // An empty repository advertises exactly one all-zero pseudo-ref; it never
    // names a real branch, so it can only ever prove "nothing here yet".
    if (oid !== ZERO_OID) throw protocolError("空仓库标记格式");
  } else if (headMarker) {
    // HEAD mirrors the checked-out branch; it is never the ref we compare, but
    // a real server lists it, so it must not be reported as malformed.
    if (oid === ZERO_OID) throw protocolError("引用标识为全零");
  } else {
    if (oid === ZERO_OID) throw protocolError("引用标识为全零");
    if (!name.startsWith(REF_PREFIX)) throw protocolError("引用名格式");
  }

  const tokens: string[] = capabilities.length === 0
    ? []
    : capabilities.split(" ").filter((token) => token.length > 0);
  for (const token of tokens) {
    if (token.length > 256) throw protocolError("能力列表过长");
  }
  return { oid, name, capabilities: tokens, emptyMarker };
}

/**
 * Rejects anything this client will not speak, before a request is built.
 * Server text is dropped: only the capability *names* matter.
 */
function checkCapabilities(tokens: readonly string[]): void {
  const format = tokens.find((token) => token.startsWith("object-format="));
  if (format !== undefined && format !== "object-format=sha1") throw protocolError("远端使用非 SHA-1 对象格式");
  for (const required of REQUIRED_CAPABILITIES) {
    if (!tokens.includes(required)) throw protocolError(`远端不支持 ${required} 能力`);
  }
}

/**
 * Validates a `GET /info/refs?service=git-upload-pack` body (protocol v0) and
 * confirms the pinned ref is advertised at exactly `expected`.
 *
 * Accepted shape is exactly v0 Smart HTTP: the `# service=git-upload-pack\n`
 * line, one flush, at least one `<oid> <ref>` packet with the capability list
 * NUL-suffixed on the first one, then one flush and no trailing bytes.
 *
 * Throws "protocol" for anything malformed or unsupported — including a v2
 * `version 2` advertisement and a SHA-256 repository — "not-found" when the ref
 * is not advertised, and "conflict" when it is advertised at another commit.
 * Returns normally only when the pinned parent is proven present.
 */
export function verifyUploadAdvertisement(bytes: Uint8Array, ref: string, expected: string): void {
  const target = checkReadRef(ref);
  const pinned = checkOid("父提交", expected);
  const body = asBytes(bytes);
  if (body.length === 0) throw protocolError("响应为空");
  if (body.length > MAX_RESPONSE_BYTES) throw new SyncError("limit", "远端读取公告超过客户端上限。");

  const banner = readPacket(body, 0, () => protocolError("服务公告"));
  if (banner === null || banner.packet.kind !== "data") throw protocolError("缺少服务公告行");
  if (!sameBytes(banner.packet.payload, encodeUtf8(UPLOAD_SERVICE))) throw protocolError("服务名称不是 git-upload-pack");
  const separator = readPacket(body, banner.next, () => protocolError("服务公告分隔"));
  if (separator === null || separator.packet.kind !== "flush") throw protocolError("服务公告后缺少 flush");

  let offset = separator.next;
  let capabilities: readonly string[] | undefined;
  let advertised: string | undefined;
  let emptyRepository = false;
  let headSeen = false;
  let lines = 0;
  for (;;) {
    const read = readPacket(body, offset, () => protocolError("引用公告"));
    if (read === null) throw protocolError("引用公告缺少结束标记");
    offset = read.next;
    if (read.packet.kind === "flush") break;
    lines += 1;
    if (lines > ADVERTISEMENT_MAX_LINES) throw new SyncError("limit", "远端分支数量超过客户端上限。");
    const entry = parseRefEntry(read.packet.payload, lines === 1);
    if (lines === 1) capabilities = entry.capabilities;
    if (entry.emptyMarker) {
      if (lines !== 1) throw protocolError("空仓库标记位置");
      emptyRepository = true;
      continue;
    }
    if (entry.name === HEAD_MARKER) {
      if (headSeen) throw protocolError("HEAD 被重复公告");
      headSeen = true;
      continue;
    }
    if (entry.name === target) {
      if (advertised !== undefined) throw protocolError("目标引用被重复公告");
      advertised = entry.oid;
    }
  }
  if (offset !== body.length) throw protocolError("引用公告后存在多余内容");
  if (capabilities === undefined) throw protocolError("引用公告为空");
  // An empty repository advertises only its all-zero marker. That is a definite
  // "nothing to build on" and needs no request, so it is decided before the
  // capability gate: such a repository may not even offer `filter` yet.
  if (advertised === undefined && emptyRepository) {
    throw new SyncError("not-found", "远端仓库还没有任何分支，无法核对父提交。");
  }
  checkCapabilities(capabilities);
  if (advertised === undefined) throw new SyncError("not-found", "远端没有配置的分支，无法核对父提交。");
  if (advertised !== pinned) throw new SyncError("conflict", "远端分支已不在父提交上，未使用该基线。请重新同步。");
}

/** Appends one pkt-line for `text`; the length prefix counts itself. */
function withPacket(text: string): Uint8Array {
  const payload = encodeUtf8(text);
  const length = payload.length + 4;
  if (length > PACKET_MAX) throw configError("请求行过长");
  const line = new Uint8Array(length);
  writeAscii(line, 0, length.toString(16).padStart(4, "0"));
  line.set(payload, 4);
  return line;
}

/**
 * Builds the `POST /git-upload-pack` body for one pinned commit.
 *
 * The request asks for exactly what the verification needs and nothing more:
 * one `want` carrying only the `shallow` and `filter` capabilities, then
 * `deepen 1` and `filter tree:0`, the flush that ends the want section, and
 * `done` so no negotiation round is needed. There is no second want, no
 * `deepen-since`, no `multi_ack`, no `side-band` and no `thin-pack`: the reply
 * is one commit and a raw packfile.
 */
export function buildBaseRequest(expected: string): Uint8Array {
  const pinned = checkOid("父提交", expected);
  return concat([
    withPacket(`want ${pinned} shallow filter\n`),
    withPacket("deepen 1\n"),
    withPacket("filter tree:0\n"),
    encodeUtf8(FLUSH),
    withPacket("done\n"),
  ]);
}

/**
 * Inflates one zlib stream, refusing to buffer more than `cap` output bytes.
 *
 * `DecompressionStream` is feature-detected rather than assumed: without it the
 * compressed bytes cannot be turned into a commit, and a client that cannot
 * verify must not accept. Its strictness is relied on too — it rejects
 * truncated input and trailing bytes after the stream end, which is exactly
 * how a spliced or over-long object is caught.
 *
 * The cap is the size the pack header declared, so a stream that inflates past
 * it is a contradictory frame rather than merely a large one; `overflow` picks
 * the wording for that.
 */
async function inflateBounded(data: Uint8Array, cap: number, overflow: () => SyncError): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    throw new SyncError("local", "当前运行环境无法解压提交数据，已暂停核对。");
  }
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  // The cast is a TypeScript lib-version mismatch, not a runtime concern: newer
  // DOM typings model `DecompressionStream` with a `Uint8Array<ArrayBufferLike>`
  // readable, while `pipeThrough` here wants `Uint8Array<ArrayBuffer>`. Both are
  // the same object at runtime.
  const inflater = new DecompressionStream("deflate") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;
  const reader = source.pipeThrough(inflater).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.length;
      if (total > cap) {
        await reader.cancel();
        throw overflow();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw packError("提交内容压缩格式");
  }
  return concat(chunks);
}

/** The git object id of a commit: `commit <len>\0` plus its exact bytes. */
function commitOid(plain: Uint8Array): string {
  const header = encodeUtf8(`commit ${plain.length}\u0000`);
  const full = new Uint8Array(header.length + plain.length);
  full.set(header);
  full.set(plain, header.length);
  return sha1Hex(full);
}

/**
 * Reads the anchored leading `tree <40 hex>\n` of a commit object without
 * interpreting anything else: no message, no author, no parent list.
 */
function readAnchoredTree(plain: Uint8Array): string {
  if (plain.length < TREE_LINE_LENGTH) throw packError("提交头部过短");
  for (let index = 0; index < TREE_KEYWORD.length; index += 1) {
    if (plain[index] !== TREE_KEYWORD.charCodeAt(index)) throw packError("提交头部缺少 tree 行");
  }
  let tree = "";
  for (let index = TREE_KEYWORD.length; index < TREE_KEYWORD.length + 40; index += 1) {
    const code = plain[index] as number;
    const isDigit = code >= 0x30 && code <= 0x39;
    const isLowerHex = code >= 0x61 && code <= 0x66;
    if (!isDigit && !isLowerHex) throw packError("tree 行对象标识格式");
    tree += String.fromCharCode(code);
  }
  if (plain[TREE_LINE_LENGTH - 1] !== LF) throw packError("tree 行未结束");
  return tree;
}

interface ObjectHeader {
  readonly type: number;
  readonly size: number;
  /** Offset of the first compressed byte. */
  readonly bodyOffset: number;
}

function readObjectHeader(pack: Uint8Array, start: number, end: number): ObjectHeader {
  if (start >= end) throw packError("对象头缺失");
  let byte = pack[start] as number;
  let offset = start + 1;
  const type = (byte >> 4) & 7;
  let size = byte & 0x0f;
  let shift = 4;
  while ((byte & 0x80) !== 0) {
    if (offset >= end) throw packError("对象头被截断");
    if (shift > 56) throw packError("对象大小超出范围");
    byte = pack[offset] as number;
    offset += 1;
    size += (byte & 0x7f) * 2 ** shift;
    shift += 7;
  }
  return { type, size, bodyOffset: offset };
}

/**
 * Validates the `POST /git-upload-pack` reply for one pinned commit and returns
 * that commit's tree id.
 *
 * Accepted shape is what a real stateless-rpc server emits for the request this
 * module builds: zero or one `shallow` lines, the flush that proves the shallow
 * section was understood, `NAK`, then a raw packfile ending in its SHA-1
 * checksum, with the pack holding exactly one non-delta commit.
 *
 *   shallow* + flush + NAK + PACK{v2|v3, 1 commit}  => verified; tree returned.
 *
 * Everything else is refused, including: no flush (the server ignored `deepen`,
 * so the pack may hold history), any packet that is not `NAK` (an `ERR` or a
 * side-band byte), a truncated or corrupt pack, a delta object, more than one
 * object, a commit whose SHA-1 is not `expected`, a commit without the anchored
 * tree header, and any body over `MAX_BASE_PACK_RESPONSE_BYTES`.
 *
 * The checksum is verified before the object is parsed, and the object id is
 * recomputed from the inflated bytes, so neither a corrupted transfer nor a
 * substituted commit can pass.
 */
export async function readBaseTree(bytes: Uint8Array, expected: string): Promise<string> {
  const pinned = checkOid("父提交", expected);
  const body = asBytes(bytes);
  if (body.length === 0) throw packError("响应为空");
  if (body.length > MAX_BASE_PACK_RESPONSE_BYTES) {
    throw new SyncError("limit", `远端提交响应超过客户端上限（${MAX_BASE_PACK_RESPONSE_BYTES} 字节）。`);
  }

  // Shallow section: at most the one boundary `deepen 1` can produce, then the
  // flush. Requiring the flush is what proves the server processed `deepen`
  // instead of falling back to a full history walk.
  //
  // The boundary is recorded but *not* compared with `expected` here: with
  // `deepen 1` it names the commit the server made the boundary, and the proof
  // of identity is the commit SHA-1 recomputed below. Checking it against the
  // caller's expectation would report a framing error for what is really a
  // "this is not the commit you pinned" answer. Once the commit is verified,
  // the boundary must agree with it, which is the inconsistency worth rejecting.
  let offset = 0;
  let shallow: string | undefined;
  let shallowLines = 0;
  for (;;) {
    const read = readPacket(body, offset, () => packError("响应帧"));
    if (read === null) throw packError("响应缺少结束帧");
    offset = read.next;
    if (read.packet.kind === "flush") break;
    shallowLines += 1;
    if (shallowLines > 1) throw packError("浅克隆边界过多");
    const text = lineText(read.packet.payload);
    if (!text.startsWith("shallow ")) throw packError("响应帧内容");
    const oid = text.slice("shallow ".length);
    if (!OID_SHA1.test(oid)) throw packError("浅克隆边界格式");
    shallow = oid;
  }

  const nak = readPacket(body, offset, () => packError("确认帧"));
  if (nak === null || nak.packet.kind !== "data") throw packError("缺少确认帧");
  offset = nak.next;
  if (lineText(nak.packet.payload) !== "NAK") throw packError("确认帧内容");

  const packStart = offset;
  const minimum = PACK_HEADER_BYTES + PACK_CHECKSUM_BYTES + 1;
  if (body.length - packStart < minimum) throw packError("数据包过短");
  for (let index = 0; index < PACK_MAGIC.length; index += 1) {
    if (body[packStart + index] !== PACK_MAGIC[index]) throw packError("数据包缺少 PACK 头");
  }
  const packEnd = body.length;
  const view = new DataView(body.buffer, body.byteOffset + packStart, packEnd - packStart);
  const version = view.getUint32(4, false);
  if (version < PACK_VERSION_MIN || version > PACK_VERSION_MAX) throw packError("数据包版本不支持");
  if (view.getUint32(8, false) !== PACK_OBJECTS_EXPECTED) throw packError("数据包对象数量不是 1");

  // The checksum covers the packfile only, from `PACK` up to the trailer.
  const storedChecksum = hexOf(body.subarray(packEnd - PACK_CHECKSUM_BYTES, packEnd));
  const computed = sha1Hex(body.subarray(packStart, packEnd - PACK_CHECKSUM_BYTES));
  if (computed !== storedChecksum) throw packError("数据包校验和不匹配");

  const objectStart = packStart + PACK_HEADER_BYTES;
  const objectEnd = packEnd - PACK_CHECKSUM_BYTES;
  const header = readObjectHeader(body, objectStart, objectEnd);
  if (header.type === OBJECT_TYPE_OFS_DELTA || header.type === OBJECT_TYPE_REF_DELTA) {
    throw packError("数据包含有增量对象");
  }
  if (header.type !== OBJECT_TYPE_COMMIT) throw packError("数据包对象不是提交");
  if (header.size > COMMIT_BYTES_MAX) throw new SyncError("limit", "提交对象超过客户端上限。");
  if (header.bodyOffset >= objectEnd) throw packError("提交对象被截断");

  const plain = await inflateBounded(body.subarray(header.bodyOffset, objectEnd), header.size, () =>
    packError("提交对象大小不一致"),
  );
  if (plain.length !== header.size) throw packError("提交对象大小不一致");
  const oid = commitOid(plain);
  if (oid !== pinned) {
    throw new SyncError("conflict", "远端返回的提交与父提交不一致，未使用该基线。请重新同步。");
  }
  // The boundary the server reported must be the commit it actually sent.
  if (shallow !== undefined && shallow !== oid) throw packError("浅克隆边界与提交不一致");
  return readAnchoredTree(plain);
}
