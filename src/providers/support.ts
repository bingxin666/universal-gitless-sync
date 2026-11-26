import { MAX_FILE_BYTES, SyncError } from "../model";
import type { RemoteEntry } from "../model";

/**
 * Shared, runtime-neutral helpers for the repository adapters.
 *
 * Everything here must work in an Obsidian WebView: no Node built-ins, no
 * Buffer, no `crypto.subtle` (unavailable in insecure contexts on some mobile
 * builds), and no network access.
 */

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const BASE64_VALUES: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[BASE64_ALPHABET.charCodeAt(index)] = index;
  }
  return table;
})();

/** Static protocol failure. Server-provided text never reaches a message. */
export function protocolError(detail: string): SyncError {
  return new SyncError("protocol", `服务器返回的数据无法识别（${detail}）。`);
}

function base64Value(code: number): number {
  if (code < 0 || code >= 128) return -1;
  return BASE64_VALUES[code] as number;
}

export function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function encodeBase64(bytes: Uint8Array): string {
  let output = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const chunk = ((bytes[index] as number) << 16) | ((bytes[index + 1] as number) << 8) | (bytes[index + 2] as number);
    output += BASE64_ALPHABET.charAt((chunk >>> 18) & 63);
    output += BASE64_ALPHABET.charAt((chunk >>> 12) & 63);
    output += BASE64_ALPHABET.charAt((chunk >>> 6) & 63);
    output += BASE64_ALPHABET.charAt(chunk & 63);
  }
  const remaining = bytes.length - index;
  if (remaining === 1) {
    const chunk = (bytes[index] as number) << 16;
    output += BASE64_ALPHABET.charAt((chunk >>> 18) & 63);
    output += BASE64_ALPHABET.charAt((chunk >>> 12) & 63);
    output += "==";
  } else if (remaining === 2) {
    const chunk = ((bytes[index] as number) << 16) | ((bytes[index + 1] as number) << 8);
    output += BASE64_ALPHABET.charAt((chunk >>> 18) & 63);
    output += BASE64_ALPHABET.charAt((chunk >>> 12) & 63);
    output += BASE64_ALPHABET.charAt((chunk >>> 6) & 63);
    output += "=";
  }
  return output;
}

export function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/[\t\n\r ]/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0) throw protocolError("文件内容编码");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array((clean.length / 4) * 3 - padding);
  let offset = 0;
  for (let index = 0; index < clean.length; index += 4) {
    const lastGroup = index + 4 === clean.length;
    const codes = [clean.charCodeAt(index), clean.charCodeAt(index + 1), clean.charCodeAt(index + 2), clean.charCodeAt(index + 3)];
    const values = codes.map((code) => (code === 61 ? 0 : base64Value(code)));
    for (let position = 0; position < 4; position += 1) {
      const value = values[position] as number;
      if (value < 0) throw protocolError("文件内容编码");
      // Padding is legal only at the end of the input, in the padded tail of
      // the final group.
      if (codes[position] === 61 && (!lastGroup || position < 4 - padding)) {
        throw protocolError("文件内容编码");
      }
    }
    const chunk = ((values[0] as number) << 18) | ((values[1] as number) << 12) | ((values[2] as number) << 6) | (values[3] as number);
    if (offset < bytes.length) bytes[offset] = (chunk >>> 16) & 255;
    if (offset + 1 < bytes.length) bytes[offset + 1] = (chunk >>> 8) & 255;
    if (offset + 2 < bytes.length) bytes[offset + 2] = chunk & 255;
    offset += 3;
  }
  return bytes;
}

/** SHA-1 over a 32-bit-word implementation (git object ids are SHA-1). */
export function sha1Hex(bytes: Uint8Array): string {
  const total = bytes.length;
  const paddedLength = (((total + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[total] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLength = total * 8;
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const words = new Uint32Array(80);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 80; index += 1) {
      const value = ((words[index - 3] as number) ^ (words[index - 8] as number) ^ (words[index - 14] as number) ^ (words[index - 16] as number)) >>> 0;
      words[index] = ((value << 1) | (value >>> 31)) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let index = 0; index < 80; index += 1) {
      let f: number;
      let k: number;
      if (index < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (index < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (index < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const rotated = ((a << 5) | (a >>> 27)) >>> 0;
      const temp = (rotated + (f >>> 0) + e + k + (words[index] as number)) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return [h0, h1, h2, h3, h4].map((word) => word.toString(16).padStart(8, "0")).join("");
}

/** The git blob object id of these exact bytes. */
export function gitBlobOid(bytes: Uint8Array): string {
  const header = encodeUtf8(`blob ${bytes.length}\u0000`);
  const combined = new Uint8Array(header.length + bytes.length);
  combined.set(header);
  combined.set(bytes, header.length);
  return sha1Hex(combined);
}

const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function isSha1Hex(value: string): boolean {
  return /^[0-9a-f]{40}$/i.test(value);
}

export function isObjectId(value: string): boolean {
  return OBJECT_ID_PATTERN.test(value);
}

/** Validate an object id supplied by the caller (snapshot pins, parents). */
export function assertObjectId(value: string, detail: string): string {
  if (typeof value !== "string" || !isObjectId(value)) {
    throw new SyncError("local", `对象标识无效（${detail}）。`);
  }
  return value.toLowerCase();
}

/** Validate an object id supplied by the server. */
export function serverObjectId(value: unknown, detail: string): string {
  if (typeof value !== "string" || !isObjectId(value)) throw protocolError(detail);
  return value.toLowerCase();
}

export function asRecord(value: unknown, detail: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw protocolError(detail);
  return value as Record<string, unknown>;
}

export function asArray(value: unknown, detail: string): unknown[] {
  if (!Array.isArray(value)) throw protocolError(detail);
  return value;
}

export function asString(value: unknown, detail: string): string {
  if (typeof value !== "string") throw protocolError(detail);
  return value;
}

export function asNumber(value: unknown, detail: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw protocolError(detail);
  return value;
}

export function optionalNumber(value: unknown, detail: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  return asNumber(value, detail);
}

export function asBoolean(value: unknown, detail: string): boolean {
  if (typeof value !== "boolean") throw protocolError(detail);
  return value;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Transaction ids double as commit trailers and (on GitLab) branch names, so
 * they must be opaque UUIDs. The engine owns id generation.
 */
export function assertTransactionId(id: string): string {
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
    throw new SyncError("local", "事务标识必须是 UUID。");
  }
  return id.toLowerCase();
}

export function transactionTrailer(id: string): string {
  return `UGS-Transaction: ${id}`;
}

/**
 * Positive-evidence helper: the trailer must be the final non-empty line and
 * must match exactly (no suffix, no case folding).
 */
export function hasExactTransactionTrailer(message: string, id: string): boolean {
  if (typeof message !== "string" || message.length === 0) return false;
  const lines = message.split(/\r\n|\r|\n/);
  const expected = transactionTrailer(id);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = (lines[index] as string).trimEnd();
    if (line.length === 0) continue;
    return line === expected;
  }
  return false;
}

const RESERVED_SEGMENTS = new Set(["", ".", ".."]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** Rejects absolute, traversing, control-character and empty-segment paths. */
export function assertRelativePath(path: string, label: string): string {
  if (typeof path !== "string" || path.length === 0 || path.length > 4096) {
    throw new SyncError("local", `${label}长度无效。`);
  }
  if (path.includes("\\") || path.startsWith("/") || path.endsWith("/") || CONTROL_CHARACTERS.test(path)) {
    throw new SyncError("local", `${label}必须是合法的相对路径。`);
  }
  for (const segment of path.split("/")) {
    if (RESERVED_SEGMENTS.has(segment)) {
      throw new SyncError("local", `${label}包含空段或相对段。`);
    }
  }
  return path;
}

/** Repository-relative server path: same rules, reported as a protocol error. */
export function serverPath(value: unknown, detail: string): string {
  const path = asString(value, detail);
  if (
    path.length === 0 ||
    path.length > 4096 ||
    path.includes("\\") ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    CONTROL_CHARACTERS.test(path)
  ) {
    throw protocolError(detail);
  }
  for (const segment of path.split("/")) {
    if (RESERVED_SEGMENTS.has(segment)) throw protocolError(detail);
  }
  return path;
}

export function joinRepoPath(prefix: string, path: string): string {
  return prefix.length === 0 ? path : `${prefix}/${path}`;
}

export function joinTreePath(base: string, name: string): string {
  return base.length === 0 ? name : `${base}/${name}`;
}

/**
 * Git object verification for downloaded bytes. The engine also validates the
 * blob id when it knows the format; doing it here stops corrupt reads early.
 * For SHA-256 repositories (64-hex ids) only the size can be checked.
 */
export function verifyBlobBytes(entry: RemoteEntry, bytes: Uint8Array): void {
  if (bytes.length > MAX_FILE_BYTES) {
    throw new SyncError("limit", "文件超过同步大小上限。");
  }
  if (entry.size !== undefined && entry.size !== bytes.length) {
    throw new SyncError("protocol", "文件大小与远端元数据不一致。");
  }
  if (isSha1Hex(entry.oid) && gitBlobOid(bytes) !== entry.oid.toLowerCase()) {
    throw new SyncError("protocol", "文件内容与远端对象校验不一致。");
  }
}

/** Refuses an entry whose recorded size already exceeds the sync budget. */
export function assertReadableSize(entry: RemoteEntry): void {
  if (entry.size !== undefined && entry.size > MAX_FILE_BYTES) {
    throw new SyncError("limit", "文件超过同步大小上限。");
  }
}

/**
 * A documented base64 envelope (`{ sha, size, encoding, content }`). Used only
 * when a provider answers with JSON instead of honouring the raw media type.
 */
export interface Base64Envelope {
  readonly oid: string;
  readonly size: number;
  readonly bytes: Uint8Array;
}

/** Returns the envelope only when every field is present and well-typed. */
export function readBase64Envelope(value: unknown): Base64Envelope | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record["encoding"] !== "base64") return undefined;
  const content = record["content"];
  const sha = record["sha"];
  const size = record["size"];
  if (typeof content !== "string" || typeof sha !== "string" || !isObjectId(sha)) return undefined;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return undefined;
  if (size > MAX_FILE_BYTES) throw new SyncError("limit", "文件超过同步大小上限。");
  return { oid: sha.toLowerCase(), size, bytes: decodeBase64(content) };
}
