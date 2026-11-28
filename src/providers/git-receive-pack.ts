import { MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, SyncError } from "../model";
import { encodeUtf8, sha1Hex } from "./support";

/**
 * Git Smart HTTP (protocol v0) codec for exactly one conditional, direct push
 * to `refs/heads/<branch>`.
 *
 * Scope is deliberately narrow:
 *  - the caller already holds the head OID it read (REST, or a previous Smart
 *    HTTP advertisement) and a packfile with only the new objects;
 *  - the push updates an existing branch and never creates, deletes or forces
 *    one: the request always carries the expected old OID, so the server itself
 *    enforces compare-and-swap;
 *  - only `report-status` (v1) is negotiated, so the reply stays plain
 *    pkt-lines. Side-band, delta, atomic, quiet, push-options and
 *    object-format negotiation are never requested.
 *
 * Everything here is pure: no network, no storage, no Git binary. The only
 * imports are the shared model and the runtime-neutral helpers. Server-provided
 * text — ref names other than the configured target, `ng` reasons, credentials,
 * URLs — is never copied into an error message.
 *
 * Error codes, and what the caller may assume after each:
 *  - "config":        invalid local argument (caller bug); nothing was sent.
 *  - "limit":         a payload exceeds a client limit; nothing was sent.
 *  - "protocol":      the advertisement cannot be understood; nothing was sent.
 *  - "not-found":     the configured branch is not advertised at all.
 *  - "conflict":      the branch moved, or the server refused a stale update;
 *                     the target ref was not changed by this push.
 *  - "permission":    the server denied the update (protection, hooks, policy);
 *                     the target ref was not changed by this push.
 *  - "unknown-write": the reply is ambiguous. The ref may have moved; the caller
 *                     must verify the branch before any retry.
 */

const RECEIVE_SERVICE = "# service=git-receive-pack\n";
const FLUSH = "0000";
/** The single capability this client negotiates: v1 status reporting. */
const REPORT_STATUS = "report-status";
const REF_PREFIX = "refs/heads/";
const ZERO_OID = "0000000000000000000000000000000000000000";
const OID_SHA1 = /^[0-9a-f]{40}$/;
const OID_SHA256 = /^[0-9a-f]{64}$/;
const REF_MAX_LENGTH = 1024;
/** Git's rules for a ref name, plus NUL control for injection. */
// eslint-disable-next-line no-control-regex
const REF_FORBIDDEN = /[\u0000-\u0020\u007f~^:?*[\]\\]/;
// eslint-disable-next-line no-control-regex
const TEXT_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** Git's LARGE_PACKET_MAX; the four header bytes are part of the length. */
const PACKET_MAX = 65520;
const ADVERTISEMENT_MAX_LINES = 100_000;
/** One `unpack` line and one ref status line; anything else is extraneous. */
const RESULT_MAX_LINES = 2;
const PACK_MIN_LENGTH = 32;
const PACK_OBJECTS_MAX = 200_000;
const PACK_MAGIC = [0x50, 0x41, 0x43, 0x4b] as const;

/**
 * Wording real Git servers use when a conditional update lost a race: the
 * expected old OID no longer matches, or the ref lock was taken meanwhile.
 * Matched case-insensitively against the `ng` reason. The reason is never
 * echoed; it only selects between "conflict" and "permission".
 */
const STALE_MARKERS = [
  "non-fast-forward",
  "not a fast forward",
  "stale info",
  "failed to update ref",
  "incorrect old value",
  "cannot lock ref",
  "unable to lock",
  "old value mismatch",
  "changed on remote",
  "fetch first",
  "out of date",
] as const;

const UTF8 = new TextDecoder("utf-8");

function configError(detail: string): SyncError {
  return new SyncError("config", `推送参数无效（${detail}）。`);
}

function protocolError(detail: string): SyncError {
  return new SyncError("protocol", `远端 Git 推送公告无法识别（${detail}）。`);
}

/** The reply cannot prove whether the ref moved; never retry automatically. */
function ambiguousWrite(): SyncError {
  return new SyncError("unknown-write", "推送结果无法确认。已保留记录；重新预览会先核对分支，不会自动重发。");
}

/** The report names our ref and says it was not updated: no write happened. */
function deniedUpdate(reason: string): SyncError {
  const text = reason.toLowerCase();
  if (STALE_MARKERS.some((marker) => text.includes(marker))) {
    return new SyncError("conflict", "远端分支在预览后被其他写入更新，服务器拒绝了本次条件推送（未写入）。请重新预览。");
  }
  return new SyncError("permission", "远端拒绝了本次推送，目标分支未写入。请检查分支保护、推送权限或仓库策略。");
}

/** `unpack` failed before any ref update: definite rejection, nothing written. */
function unpackRejected(): SyncError {
  return new SyncError("limit", "远端未能接收本次推送的数据包（unpack 失败），目标分支未写入。请检查仓库或单次推送的大小限制后重新预览。");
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

/** Only `refs/heads/<branch>`, and only a branch name Git itself accepts. */
function checkPushRef(ref: string): string {
  if (typeof ref !== "string" || ref.length === 0) throw configError("目标引用为空");
  if (ref.length > REF_MAX_LENGTH) throw configError("目标引用过长");
  if (!ref.startsWith(REF_PREFIX)) throw configError("只能推送 refs/heads 下的分支");
  if (REF_FORBIDDEN.test(ref)) throw configError("目标引用包含控制字符或保留字符");
  for (let index = 0; index < ref.length; index += 1) {
    const code = ref.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdfff) throw configError("目标引用包含无效字符");
  }
  const branch = ref.slice(REF_PREFIX.length);
  if (branch.length === 0) throw configError("目标引用为空");
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) throw configError("目标引用格式不正确");
  if (branch.startsWith("-")) throw configError("目标引用格式不正确");
  if (branch.includes("..") || branch.includes("@{") || branch.endsWith(".")) throw configError("目标引用格式不正确");
  for (const segment of branch.split("/")) {
    // Git's own rules: no empty, `.`/`..`, dot-leading or `.lock`-trailing component.
    if (segment.length === 0 || segment.startsWith(".") || segment.endsWith(".lock")) {
      throw configError("目标引用格式不正确");
    }
  }
  return ref;
}

/** Commits on the wire are canonical lowercase SHA-1 hex, never abbreviated. */
function checkOid(label: string, value: string): string {
  if (typeof value !== "string" || !OID_SHA1.test(value)) throw configError(`${label}不是 40 位小写 SHA-1`);
  if (value === ZERO_OID) throw configError(`${label}不能是全零提交（不支持新建分支）`);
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
function readPacket(bytes: Uint8Array, offset: number, malformed: () => SyncError): { packet: Packet; next: number } | null {
  if (offset >= bytes.length) return null;
  if (bytes.length - offset < 4) throw malformed();
  let length = 0;
  for (let index = 0; index < 4; index += 1) {
    const digit = hexDigit(bytes[offset + index] as number);
    if (digit < 0) throw malformed();
    length = (length << 4) | digit;
  }
  if (length === 0) return { packet: { kind: "flush" }, next: offset + 4 };
  // 1..3 are reserved/delimiter packets, and no packet may exceed LARGE_PACKET_MAX.
  if (length < 4 || length > PACKET_MAX) throw malformed();
  const end = offset + length;
  if (end > bytes.length) throw malformed();
  return { packet: { kind: "data", payload: bytes.subarray(offset + 4, end) }, next: end };
}

/** Status and advertisement lines are text with an optional single trailing newline. */
function lineText(payload: Uint8Array): string {
  let end = payload.length;
  if (end > 0 && payload[end - 1] === 0x0a) end -= 1;
  if (end > 0 && payload[end - 1] === 0x0d) end -= 1;
  return UTF8.decode(payload.subarray(0, end));
}

interface RefEntry {
  readonly oid: string;
  readonly name: string;
  readonly capabilities: readonly string[];
  /** The zero-OID `capabilities^{}` line a ref-less repository advertises. */
  readonly marker: boolean;
}

/**
 * Git sends `<null-oid> capabilities^{}\0<caps>` as the only line when the
 * repository has no refs. It is not a pushable ref, only a capability carrier,
 * so an empty repository ends as "not-found" instead of a false conflict.
 */
const EMPTY_MARKER = "capabilities^{}";

function parseRefEntry(payload: Uint8Array, first: boolean): RefEntry {
  const text = lineText(payload);
  if (text.length === 0) throw protocolError("空引用行");
  const nul = text.indexOf("\u0000");
  if (first && nul < 0) throw protocolError("首行缺少能力列表");
  if (!first && nul >= 0) throw protocolError("非首行包含能力列表");
  const head = nul < 0 ? text : text.slice(0, nul);
  const capabilities = nul < 0 ? "" : text.slice(nul + 1);
  // Control characters are framing, so neither half may carry them.
  if (TEXT_FORBIDDEN.test(head) || TEXT_FORBIDDEN.test(capabilities)) throw protocolError("引用行包含控制字符");

  if (head.charAt(40) !== " ") {
    // A 64-character object name means the remote speaks SHA-256, which this
    // client cannot verify or compare against a SHA-1 baseline.
    if (OID_SHA256.test(head.slice(0, 64)) && head.charAt(64) === " ") throw protocolError("远端使用非 SHA-1 对象格式");
    throw protocolError("引用行格式");
  }
  if (head.indexOf(" ") !== 40) throw protocolError("引用行格式");
  const oid = head.slice(0, 40);
  if (!OID_SHA1.test(oid)) throw protocolError("提交标识格式");
  const name = head.slice(41);

  if (capabilities.indexOf("\u0000") >= 0) throw protocolError("能力列表包含分隔符");
  const tokens = capabilities.length === 0 ? [] : capabilities.split(" ").filter((token) => token.length > 0);
  for (const token of tokens) {
    if (token.length > 256) throw protocolError("能力列表过长");
  }

  if (oid === ZERO_OID) {
    // Only the ref-less sentinel, and only where capacities are advertised.
    if (!first || name !== EMPTY_MARKER) throw protocolError("引用标识为全零");
    return { oid, name, capabilities: tokens, marker: true };
  }
  if (name.length === 0 || name.indexOf(" ") >= 0 || !name.startsWith("refs/")) throw protocolError("引用名格式");
  return { oid, name, capabilities: tokens, marker: false };
}

function checkCapabilities(tokens: readonly string[]): void {
  const format = tokens.find((token) => token.startsWith("object-format="));
  if (format !== undefined && format !== "object-format=sha1") throw protocolError("远端使用非 SHA-1 对象格式");
  if (!tokens.includes(REPORT_STATUS)) {
    throw new SyncError("protocol", "远端不支持 report-status，无法确认推送结果，未推送。");
  }
}

/**
 * Validates a `GET /info/refs?service=git-receive-pack` body for the single
 * branch this client is allowed to push.
 *
 * Accepted shape is exactly v0 Smart HTTP: the
 * `# service=git-receive-pack\n` packet, one flush, at least one
 * `<oid> <ref>\0<capabilities>` packet (capabilities only on the first line),
 * further `<oid> <ref>` packets, then one flush and no trailing bytes.
 * `report-status` must be advertised; `object-format` must be SHA-1 and every
 * object name must be a 40-digit lowercase SHA-1.
 *
 * Throws "protocol" for anything malformed or unsupported, "not-found" when the
 * configured branch is not advertised, "conflict" when it is advertised at a
 * different commit than `expectedOld`, "limit" when the body is too large.
 * Returns normally only when the push precondition still holds.
 */
export function parseReceiveAdvertisement(response: Uint8Array, ref: string, expectedOld: string): void {
  const target = checkPushRef(ref);
  const expected = checkOid("预览时的提交", expectedOld);
  const bytes = asBytes(response);
  if (bytes.length === 0) throw protocolError("响应为空");
  if (bytes.length > MAX_RESPONSE_BYTES) throw new SyncError("limit", "远端推送公告超过客户端上限。");

  const banner = readPacket(bytes, 0, () => protocolError("服务公告"));
  if (banner === null || banner.packet.kind !== "data") throw protocolError("缺少服务公告行");
  if (!sameBytes(banner.packet.payload, encodeUtf8(RECEIVE_SERVICE))) throw protocolError("服务名称不是 git-receive-pack");
  const separator = readPacket(bytes, banner.next, () => protocolError("服务公告分隔"));
  if (separator === null || separator.packet.kind !== "flush") throw protocolError("服务公告后缺少 flush");

  let offset = separator.next;
  let capabilities: readonly string[] | undefined;
  let advertised: string | undefined;
  let seeded = false;
  let marker = false;
  let lines = 0;
  for (;;) {
    const read = readPacket(bytes, offset, () => protocolError("引用公告"));
    if (read === null) throw protocolError("引用公告缺少结束标记");
    offset = read.next;
    if (read.packet.kind === "flush") break;
    lines += 1;
    if (lines > ADVERTISEMENT_MAX_LINES) throw new SyncError("limit", "远端分支数量超过客户端上限。");
    const entry = parseRefEntry(read.packet.payload, lines === 1);
    if (lines === 1) {
      capabilities = entry.capabilities;
      checkCapabilities(entry.capabilities);
    }
    if (entry.marker) {
      // The ref-less sentinel carries the capabilities and nothing else: a repo
      // that also advertises refs cannot be empty, so this framing is corrupt.
      if (lines !== 1) throw protocolError("空仓库公告格式");
      marker = true;
      continue;
    }
    if (marker) throw protocolError("空仓库公告混入了引用");
    if (entry.name === target) {
      if (seeded) throw protocolError("目标分支被重复公告");
      advertised = entry.oid;
      seeded = true;
    }
  }
  if (offset !== bytes.length) throw protocolError("引用公告后存在多余内容");
  if (capabilities === undefined) throw new SyncError("not-found", "远端仓库还没有可推送的分支，无法条件推送。");
  if (marker) throw new SyncError("not-found", "远端仓库还没有任何分支，无法条件推送。请先在平台上初始化。");
  if (advertised === undefined) throw new SyncError("not-found", "远端没有配置的分支，无法条件推送。请确认分支名。");
  if (advertised !== expected) throw new SyncError("conflict", "远端分支已不在预览时的提交上，未强制推送。请重新预览。");
}

function checkPack(pack: Uint8Array): void {
  if (pack.length < PACK_MIN_LENGTH) throw configError("数据包不完整");
  for (let index = 0; index < PACK_MAGIC.length; index += 1) {
    if (pack[index] !== PACK_MAGIC[index]) throw configError("数据包缺少 PACK 头");
  }
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  const version = view.getUint32(4, false);
  if (version !== 2 && version !== 3) throw configError("数据包版本不支持");
  if (view.getUint32(8, false) > PACK_OBJECTS_MAX) throw new SyncError("limit", "数据包对象数量超过客户端上限。");
  // A truncated or corrupted pack must never leave the client: the server would
  // unpack a partial object set and the outcome would be ambiguous.
  const checksum = hexOf(pack.subarray(pack.length - 20));
  if (sha1Hex(pack.subarray(0, pack.length - 20)) !== checksum) throw configError("数据包校验和不匹配");
}

/**
 * Builds the `POST /git-receive-pack` body: one pkt-line update command —
 * `<expectedOld> <newOid> <ref>\0 report-status\n` — the flush that ends the
 * command list, then the raw packfile.
 *
 * Only `report-status` is requested. There is no command for another ref, no
 * zero OID (so no create and no delete) and no `+`/force shorthand: the server
 * must either apply this exact compare-and-swap or reject it. The ref is
 * validated so no caller-supplied text can terminate the pkt-line or add a
 * second command; the total body is bounded by `MAX_REQUEST_BYTES`.
 */
export function buildReceiveRequest(ref: string, expectedOld: string, newOid: string, pack: Uint8Array): Uint8Array {
  const target = checkPushRef(ref);
  const old = checkOid("预览时的提交", expectedOld);
  const next = checkOid("新提交", newOid);
  if (old === next) throw configError("新旧提交相同");
  const body = asBytes(pack);
  checkPack(body);

  const head = encodeUtf8(`${old} ${next} ${target}`);
  const capabilities = encodeUtf8(` ${REPORT_STATUS}\n`);
  const lineLength = head.length + 1 + capabilities.length + 4;
  if (lineLength > PACKET_MAX) throw configError("目标引用过长");
  const total = lineLength + FLUSH.length + body.length;
  if (total > MAX_REQUEST_BYTES) {
    throw new SyncError("limit", `推送数据超过单次请求上限（${MAX_REQUEST_BYTES} 字节），未发送。`);
  }

  const request = new Uint8Array(total);
  writeAscii(request, 0, lineLength.toString(16).padStart(4, "0"));
  request.set(head, 4);
  request[4 + head.length] = 0;
  request.set(capabilities, 5 + head.length);
  writeAscii(request, lineLength, FLUSH);
  request.set(body, lineLength + FLUSH.length);
  return request;
}

/**
 * Validates the `POST /git-receive-pack` reply for the same single branch.
 *
 * Accepted shapes are exactly what Git emits for `report-status` v1: one
 * `unpack ok` packet, one `ok <ref>` or `ng <ref> [reason]` packet, then a
 * flush, with no trailing bytes. Status lines may or may not carry the trailing
 * LF that Git itself writes.
 *
 *   unpack ok   + ok <ref>          => the update is confirmed; returns.
 *   unpack ok   + ng <ref> ...      => the ref was not updated: stale or
 *                                      non-fast-forward wording becomes
 *                                      "conflict", every other denial becomes a
 *                                      generic "permission" (server text is
 *                                      dropped).
 *   unpack <err> + ng <ref> ...     => the pack was rejected before any ref
 *                                      update: definite "limit" rejection.
 *
 * Everything else — no terminal packet, a missing or extra ref status, a status
 * for another ref, a contradictory `unpack <err>`/`ok`, a side-band byte,
 * `ERR`, trailing framing or an oversized body — is "unknown-write". An HTTP
 * 200 status on its own proves nothing and is never accepted.
 */
export function parseReceiveResult(response: Uint8Array, ref: string): void {
  const target = checkPushRef(ref);
  const bytes = asBytes(response);
  if (bytes.length === 0 || bytes.length > MAX_RESPONSE_BYTES) throw ambiguousWrite();

  const lines: string[] = [];
  let offset = 0;
  for (;;) {
    const read = readPacket(bytes, offset, ambiguousWrite);
    if (read === null) throw ambiguousWrite();
    offset = read.next;
    if (read.packet.kind === "flush") break;
    if (lines.length >= RESULT_MAX_LINES) throw ambiguousWrite();
    const text = lineText(read.packet.payload);
    if (text.length === 0 || TEXT_FORBIDDEN.test(text)) throw ambiguousWrite();
    lines.push(text);
  }
  if (offset !== bytes.length) throw ambiguousWrite();
  if (lines.length !== RESULT_MAX_LINES) throw ambiguousWrite();

  const unpack = lines[0] as string;
  const status = lines[1] as string;
  if (!unpack.startsWith("unpack ")) throw ambiguousWrite();
  const unpackDetail = unpack.slice("unpack ".length);
  if (unpackDetail.length === 0) throw ambiguousWrite();
  const unpackOk = unpackDetail === "ok";

  let updated: boolean;
  let reason = "";
  if (status.startsWith("ok ")) {
    if (status.slice(3) !== target) throw ambiguousWrite();
    updated = true;
  } else if (status.startsWith("ng ")) {
    const rest = status.slice(3);
    if (rest === target) {
      updated = false;
    } else if (rest.startsWith(`${target} `)) {
      updated = false;
      reason = rest.slice(target.length + 1);
    } else {
      throw ambiguousWrite();
    }
  } else {
    throw ambiguousWrite();
  }

  if (unpackOk && updated) return;
  if (!unpackOk && updated) throw ambiguousWrite();
  if (!unpackOk) throw unpackRejected();
  throw deniedUpdate(reason);
}
