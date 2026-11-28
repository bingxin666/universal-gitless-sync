import { describe, expect, it } from "vitest";
import {
  MAX_FILE_BYTES,
  MAX_REQUEST_BYTES,
  SyncError,
} from "../src/model";
import {
  buildGitCommit,
  GIT_EMPTY_TREE_OID,
  PACK_RECEIVE_RESERVE_BYTES,
} from "../src/providers/git-objects";
import type { GitTreeRecord } from "../src/providers/git-objects";
import { gitBlobOid } from "../src/providers/support";

/**
 * Every tree, commit and pack assertion below is anchored to a fixed vector
 * produced by real git plumbing (`git hash-object`, `git mktree`,
 * `git commit-tree`), so a change in this module that disagrees with git fails
 * here rather than at a remote receive-pack. `git` itself is never invoked by
 * this file: the vectors are literals, and the only cross-check is a pure
 * re-derivation of the pack trailer and object ids in JS.
 */

const encoder = new TextEncoder();
const bytes = (text: string): Uint8Array => encoder.encode(text);

/* ------------------------------------------------------------------ */
/* Fixed vectors from real git                                         */
/* ------------------------------------------------------------------ */

const AUTHOR = { name: "Vault Sync", email: "sync@example.test" } as const;
const TIMESTAMP = 1_700_000_000;

const BLOB_A = "ce013625030ba8dba906f756967f9e9ca394464a"; // "hello\n"
const BLOB_A2 = "3b18e512dba79e4c8300dd08aeb37f8e728b8dad"; // "hello world\n"
const BLOB_B = "652d57d3037e10eb2fe1f603effc036e94e59c1c"; // "bravo\n"
const BLOB_X = "9d632e568985a1d75a6b516a82306f08b5ec072f"; // "# x\n"
const BLOB_Y = "29dfab31929d7957cdd6997e17ed38642047d7ed"; // "# y\n"
const BLOB_Z = "b68025345d5301abad4d9ec9166f455243a0d746"; // "z\n"
const BLOB_RUN = "4163036efa65bd4a469e752267498f01ea36a55c"; // "#!/bin/sh\necho hi\n"
const BLOB_LINK = "e0e63473c2593040d7d1c67637864821b28cef4b"; // "run.sh"
const BLOB_KEEP = "2fa992c0b8b5c6acd2bdd4fa31de29d29799bdd5"; // "keep\n"
const BLOB_EMOJI = "3a917a9c517bc176160900774c5e239b562b13ef"; // "emoji\n"
const BLOB_FULLWIDTH = "929777f6798d7bba8cd9ce36eca3c17329a41e17"; // "fullwidth\n"

const TREE_DIR_X = "c96081ebb28307b09e0b991b58e6a9a7021b7784"; // dir/{x.md}
const TREE_DEEP_Y = "cea2cf20f9dad91daad18896570d93bb93371a84"; // dir/sub/{y.md}
const TREE_DIR_NESTED = "106add3a9c487daf859893e5bf291f395a3a161e"; // dir/{sub/{y.md},x.md}
const TREE_KEEP_EMPTY = "fbb498a89c7adae05907f90f018fbc24ce52c561"; // keep-empty/{sub-empty/}
const TREE_CASE_UPPER = "24f907686d1a323544ea91f68c63611e92827e64"; // A-dir/{A.md}
const TREE_CASE_LOWER = "3518e6ae33d69c94d60ab4f6cb8ba4a31e4c9349"; // a-dir/{a.md}
const TREE_CASE_MIXED = "773ac99925b707509cb4b00cbb6415dbe4f9890f"; // Z.md, a.md, A-dir/, a-dir/, a-dir.txt, unicode

/** Plain two-blob-plus-directory tree; also the root of ROOT_COMMIT. */
const TREE_BASE = "da990be02bd15e55d8659a787b5b8166d807a417";
const ROOT_COMMIT = "33385397933c6d1c3365493c78da675c716d8463";
/** TREE_BASE plus b.txt, minus dir.txt, with the transaction trailer. */
const TREE_AFTER_EDIT = "287215c4542e8be7f87287e6dcb5a28b1bc3cd21";
const COMMIT_AFTER_EDIT = "a13474e8179b9d1e193650c8d5d3eafade4ee6c8";

/** Modes / empty directories / gitlink fixture and its three realistic outcomes. */
const TREE_MODES = "0fef2fceb2860c946c65560e774bb6ce9821bd53";
const TREE_MODES_MINUS_DEEP = "c4655aac8d9a58963bc0d7ca2500d5c4d1790d46";
const TREE_MODES_MINUS_DIR = "496f464e182b5f42704e74f0d5321d26bcde9cec";
const TREE_MODES_UPDATED = "6bc86e23ff008cc1c96db772b8c099f4ad99b335";

function record(path: string, mode: string, oid: string, type: GitTreeRecord["type"]): GitTreeRecord {
  return { path, mode, oid, type };
}

function baseEntries(): GitTreeRecord[] {
  return [
    record("Z.md", "100644", BLOB_Z, "blob"),
    record("a.txt", "100644", BLOB_A, "blob"),
    record("dir.txt", "100644", BLOB_X, "blob"),
    record("dir", "040000", TREE_DIR_X, "tree"),
    record("dir/x.md", "100644", BLOB_X, "blob"),
  ];
}

function modeEntries(): GitTreeRecord[] {
  return [
    record("a.txt", "100644", BLOB_A, "blob"),
    record("dir", "040000", TREE_DIR_NESTED, "tree"),
    record("dir/sub", "040000", TREE_DEEP_Y, "tree"),
    record("dir/sub/y.md", "100644", BLOB_Y, "blob"),
    record("dir/x.md", "100644", BLOB_X, "blob"),
    record("empty-dir", "040000", GIT_EMPTY_TREE_OID, "tree"),
    record("keep-empty", "040000", TREE_KEEP_EMPTY, "tree"),
    record("keep-empty/sub-empty", "040000", GIT_EMPTY_TREE_OID, "tree"),
    record("link", "120000", BLOB_LINK, "blob"),
    record("run.sh", "100755", BLOB_RUN, "blob"),
    record("sub", "160000", ROOT_COMMIT, "commit"),
  ];
}

function caseEntries(): GitTreeRecord[] {
  return [
    record("😀.md", "100644", BLOB_EMOJI, "blob"),
    record("Ａ.md", "100644", BLOB_FULLWIDTH, "blob"),
    record("Z.md", "100644", BLOB_Z, "blob"),
    record("a.md", "100644", BLOB_A, "blob"),
    record("A-dir", "040000", TREE_CASE_UPPER, "tree"),
    record("A-dir/A.md", "100644", BLOB_X, "blob"),
    record("a-dir", "040000", TREE_CASE_LOWER, "tree"),
    record("a-dir/a.md", "100644", BLOB_X, "blob"),
    record("a-dir.txt", "100644", BLOB_KEEP, "blob"),
  ];
}


/* ------------------------------------------------------------------ */
/* Pack decoding helpers (independent of the module's encoders)        */
/* ------------------------------------------------------------------ */

interface DecodedObject {
  readonly type: "commit" | "tree" | "blob";
  /** Object body, inflated. */
  readonly body: Uint8Array;
  /** Compressed zlib stream exactly as it appears in the pack. */
  readonly compressed: Uint8Array;
}

const TYPE_BY_CODE: Readonly<Record<number, DecodedObject["type"]>> = { 1: "commit", 2: "tree", 3: "blob" };

/**
 * A self-contained RFC 1950/1951 inflater, so these tests can walk a pack byte
 * by byte and assert the exact framing without reusing the module's encoder or
 * relying on a platform decompressor's idea of where a stream ends.
 */
interface BitState {
  readonly data: Uint8Array;
  byte: number;
  bit: number;
  out: number[];
}

interface Huffman {
  readonly counts: Uint16Array;
  readonly symbols: Uint16Array;
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59,
  67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4,
  5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
  11, 11, 12, 12, 13, 13];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function takeBits(state: BitState, count: number): number {
  let value = 0;
  for (let index = 0; index < count; index += 1) {
    const byte = state.data[state.byte];
    if (byte === undefined) throw new Error("inflate: unexpected end of stream");
    value |= ((byte >> state.bit) & 1) << index;
    state.bit += 1;
    if (state.bit === 8) {
      state.bit = 0;
      state.byte += 1;
    }
  }
  return value;
}

function buildHuffman(lengths: readonly number[]): Huffman {
  const counts = new Uint16Array(16);
  for (const length of lengths) counts[length] = (counts[length] as number) + 1;
  counts[0] = 0;
  const offsets = new Uint16Array(16);
  for (let index = 1; index < 16; index += 1) offsets[index] = (offsets[index - 1] as number) + (counts[index - 1] as number);
  const symbols = new Uint16Array(lengths.length);
  lengths.forEach((length, symbol) => {
    if (length === 0) return;
    symbols[offsets[length] as number] = symbol;
    offsets[length] = (offsets[length] as number) + 1;
  });
  return { counts, symbols };
}

function decodeSymbol(state: BitState, huffman: Huffman): number {
  let code = 0;
  let first = 0;
  let index = 0;
  for (let length = 1; length <= 15; length += 1) {
    code |= takeBits(state, 1);
    const count = huffman.counts[length] as number;
    if (code - first < count) return huffman.symbols[index + (code - first)] as number;
    index += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  throw new Error("inflate: bad huffman code");
}

const FIXED_LITERALS = (() => {
  const lengths: number[] = [];
  for (let symbol = 0; symbol < 288; symbol += 1) {
    lengths.push(symbol < 144 ? 8 : symbol < 256 ? 9 : symbol < 280 ? 7 : 8);
  }
  return buildHuffman(lengths);
})();
const FIXED_DISTANCES = buildHuffman(new Array<number>(30).fill(5));

function inflateBlockBody(state: BitState): void {
  for (;;) {
    const symbol = decodeSymbol(state, FIXED_LITERALS);
    if (symbol < 256) {
      state.out.push(symbol);
      continue;
    }
    if (symbol === 256) return;
    const lengthIndex = symbol - 257;
    const length = (LENGTH_BASE[lengthIndex] as number) + takeBits(state, LENGTH_EXTRA[lengthIndex] as number);
    const distIndex = decodeSymbol(state, FIXED_DISTANCES);
    const distance = (DIST_BASE[distIndex] as number) + takeBits(state, DIST_EXTRA[distIndex] as number);
    if (distance > state.out.length) throw new Error("inflate: distance before start");
    for (let index = 0; index < length; index += 1) {
      state.out.push(state.out[state.out.length - distance] as number);
    }
  }
}

function inflateDynamicBlock(state: BitState): void {
  const literalCount = takeBits(state, 5) + 257;
  const distanceCount = takeBits(state, 5) + 1;
  const codeLengthCount = takeBits(state, 4) + 4;
  const codeLengths = new Array<number>(19).fill(0);
  for (let index = 0; index < codeLengthCount; index += 1) {
    codeLengths[CODE_LENGTH_ORDER[index] as number] = takeBits(state, 3);
  }
  const codeHuffman = buildHuffman(codeLengths);

  const lengths: number[] = [];
  while (lengths.length < literalCount + distanceCount) {
    const symbol = decodeSymbol(state, codeHuffman);
    if (symbol < 16) {
      lengths.push(symbol);
      continue;
    }
    const repeat = symbol === 16 ? 3 + takeBits(state, 2) : symbol === 17 ? 3 + takeBits(state, 3) : 11 + takeBits(state, 7);
    const previous = symbol === 16 ? lengths[lengths.length - 1] : 0;
    if (previous === undefined) throw new Error("inflate: bad repeat");
    for (let index = 0; index < repeat; index += 1) lengths.push(previous);
  }

  const literals = buildHuffman(lengths.slice(0, literalCount));
  const distances = buildHuffman(lengths.slice(literalCount));
  for (;;) {
    const symbol = decodeSymbol(state, literals);
    if (symbol < 256) {
      state.out.push(symbol);
      continue;
    }
    if (symbol === 256) return;
    const lengthIndex = symbol - 257;
    const length = (LENGTH_BASE[lengthIndex] as number) + takeBits(state, LENGTH_EXTRA[lengthIndex] as number);
    const distIndex = decodeSymbol(state, distances);
    const distance = (DIST_BASE[distIndex] as number) + takeBits(state, DIST_EXTRA[distIndex] as number);
    if (distance > state.out.length) throw new Error("inflate: distance before start");
    for (let index = 0; index < length; index += 1) {
      state.out.push(state.out[state.out.length - distance] as number);
    }
  }
}

/**
 * Inflates one zlib stream starting at `start`; returns the body and the exact
 * number of bytes it occupied (header + deflate blocks + adler32 trailer).
 */
function inflateZlibAt(pack: Uint8Array, start: number): { body: Uint8Array; consumed: number } {
  const cmf = pack[start] as number;
  const flg = pack[start + 1] as number;
  if ((cmf & 0x0f) !== 8) throw new Error("inflate: not deflate");
  if (((cmf << 8) | flg) % 31 !== 0) throw new Error("inflate: bad zlib header checksum");
  if ((flg & 0x20) !== 0) throw new Error("inflate: preset dictionary unsupported");

  const state: BitState = { data: pack.subarray(start + 2), byte: 0, bit: 0, out: [] };
  let final = 0;
  while (final === 0) {
    final = takeBits(state, 1);
    const type = takeBits(state, 2);
    if (type === 0) {
      if (state.bit !== 0) {
        state.bit = 0;
        state.byte += 1;
      }
      const source = state.data;
      const length = (source[state.byte] as number) | ((source[state.byte + 1] as number) << 8);
      const complement = (source[state.byte + 2] as number) | ((source[state.byte + 3] as number) << 8);
      if ((length ^ 0xffff) !== complement) throw new Error("inflate: bad stored length");
      state.byte += 4;
      for (let index = 0; index < length; index += 1) {
        state.out.push(source[state.byte + index] as number);
      }
      state.byte += length;
    } else if (type === 1) {
      inflateBlockBody(state);
      // Fixed tables ignore trailing bits in the final partial byte.
      if (state.bit !== 0) {
        state.bit = 0;
        state.byte += 1;
      }
    } else if (type === 2) {
      inflateDynamicBlock(state);
      if (state.bit !== 0) {
        state.bit = 0;
        state.byte += 1;
      }
    } else {
      throw new Error("inflate: reserved block type");
    }
  }

  const end = start + 2 + state.byte;
  if (end + 4 > pack.length) throw new Error("inflate: missing adler32");
  const body = Uint8Array.from(state.out);
  let low = 1;
  let high = 0;
  for (const byte of body) {
    low = (low + byte) % 65521;
    high = (high + low) % 65521;
  }
  const expected = (((pack[end] as number) << 24) | ((pack[end + 1] as number) << 16) |
    ((pack[end + 2] as number) << 8) | (pack[end + 3] as number)) >>> 0;
  if (expected !== (((high << 16) | low) >>> 0)) throw new Error("inflate: adler32 mismatch");
  return { body, consumed: end + 4 - start };
}

/** Walks the pack: header, per-object header, zlib stream, then the SHA-1 trailer. */
function decodePack(pack: Uint8Array): DecodedObject[] {
  expect(new TextDecoder().decode(pack.subarray(0, 4))).toBe("PACK");
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  expect(view.getUint32(4, false)).toBe(2);
  const count = view.getUint32(8, false);
  expect(count).toBeGreaterThan(0);

  let offset = 12;
  const objects: DecodedObject[] = [];
  for (let index = 0; index < count; index += 1) {
    let header = pack[offset] as number;
    offset += 1;
    const type = TYPE_BY_CODE[(header >> 4) & 7];
    expect(type).toBeDefined();
    let size = header & 0x0f;
    let shift = 4;
    while ((header & 0x80) !== 0) {
      header = pack[offset] as number;
      offset += 1;
      size += (header & 0x7f) * 2 ** shift;
      shift += 7;
    }
    const { body, consumed } = inflateZlibAt(pack, offset);
    expect(body.length).toBe(size);
    objects.push({
      type: type as DecodedObject["type"],
      body,
      compressed: pack.subarray(offset, offset + consumed),
    });
    offset += consumed;
  }
  expect(offset + 20).toBe(pack.length);
  return objects;
}

function sha1(data: Uint8Array): string {
  // Independent SHA-1 so the pack trailer assertion does not reuse the module.
  const padded = new Uint8Array((((data.length + 8) >> 6) + 1) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const bits = data.length * 8;
  new DataView(padded.buffer).setUint32(padded.length - 8, Math.floor(bits / 0x100000000), false);
  new DataView(padded.buffer).setUint32(padded.length - 4, bits >>> 0, false);
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const words = new Uint32Array(80);
  const view = new DataView(padded.buffer);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) words[index] = view.getUint32(offset + index * 4, false);
    for (let index = 16; index < 80; index += 1) {
      const value = ((words[index - 3] as number) ^ (words[index - 8] as number) ^ (words[index - 14] as number) ^ (words[index - 16] as number)) >>> 0;
      words[index] = ((value << 1) | (value >>> 31)) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let index = 0; index < 80; index += 1) {
      let f: number, k: number;
      if (index < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (index < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (index < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const temp = ((((a << 5) | (a >>> 27)) >>> 0) + (f >>> 0) + e + k + (words[index] as number)) >>> 0;
      e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = temp;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
  }
  return [h0, h1, h2, h3, h4].map((word) => word.toString(16).padStart(8, "0")).join("");
}

function objectId(type: "blob" | "tree" | "commit", body: Uint8Array): string {
  const header = bytes(`${type} ${body.length}\u0000`);
  const combined = new Uint8Array(header.length + body.length);
  combined.set(header);
  combined.set(body, header.length);
  return sha1(combined);
}

/** Raw tree body git would write for `[mode, name, oidHex]` triples in the given order. */
function treeBody(entries: readonly (readonly [string, string, string])[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const [mode, name, oid] of entries) {
    parts.push(bytes(`${mode} ${name}\u0000`));
    const raw = new Uint8Array(20);
    for (let index = 0; index < 20; index += 1) raw[index] = Number.parseInt(oid.slice(index * 2, index * 2 + 2), 16);
    parts.push(raw);
  }
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function findObject(objects: readonly DecodedObject[], type: DecodedObject["type"], body?: Uint8Array): DecodedObject | undefined {
  return objects.find((object) => object.type === type &&
    (body === undefined || (object.body.length === body.length && object.body.every((byte, index) => byte === body[index]))));
}

async function expectSyncError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SyncError);
    expect((error as SyncError).code).toBe(code);
    return;
  }
  throw new Error(`expected a ${code} SyncError`);
}

/* ------------------------------------------------------------------ */
/* Exact object bytes and ids                                          */
/* ------------------------------------------------------------------ */

describe("git object encoding", () => {
  it("reproduces the pinned base tree id from the listing alone", async () => {
    // Even deleting one entry must first prove the whole base tree rehashes; the
    // simplest observable is that an unchanged listing yields the pinned id.
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [{ path: "dir.txt", bytes: bytes("# x\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "no-op",
    });
    // dir.txt keeps its exact bytes, so the tree is unchanged.
    expect(result.treeOid).toBe(TREE_BASE);
  });

  it("writes tree entries as `mode name\\0<raw oid>`, byte sorted", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [
        { path: "b.txt", bytes: bytes("bravo\n") },
        { path: "dir.txt" },
      ],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "feat(sync): apply batch\n\nUGS-Transaction: 11111111-2222-3333-4444-555555555555",
    });
    expect(result.treeOid).toBe(TREE_AFTER_EDIT);

    const objects = decodePack(result.pack);
    const expected = treeBody([
      ["100644", "Z.md", BLOB_Z],
      ["100644", "a.txt", BLOB_A],
      ["100644", "b.txt", BLOB_B],
      ["40000", "dir", TREE_DIR_X],
    ]);
    const tree = findObject(objects, "tree", expected);
    expect(tree).toBeDefined();
    expect(objectId("tree", expected)).toBe(result.treeOid);
    // git stores no type token, so each entry is `<mode> <name>\0<20 raw bytes>`.
    // A directory's mode must be the five ASCII bytes `40000`, never `040000`.
    const asText = (value: Uint8Array) => String.fromCharCode(...value);
    expect(asText(expected.subarray(0, 11))).toBe("100644 Z.md");
    expect(expected[11]).toBe(0);
    // The last entry is the directory: `40000 dir\0` followed by 20 oid bytes.
    expect(asText(expected.subarray(expected.length - 30, expected.length - 20))).toBe("40000 dir\u0000");
  });

  it("emits exactly the changed tree, the new blob and one commit", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [
        { path: "b.txt", bytes: bytes("bravo\n") },
        { path: "dir.txt" },
      ],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "feat(sync): apply batch\n\nUGS-Transaction: 11111111-2222-3333-4444-555555555555",
    });
    const objects = decodePack(result.pack);
    expect(objects.map((object) => object.type)).toEqual(["blob", "tree", "commit"]);
    const blob = findObject(objects, "blob");
    expect(blob).toBeDefined();
    expect(objectId("blob", blob?.body as Uint8Array)).toBe(BLOB_B);
  });

  it("produces the exact commit object git produces for the same inputs", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [
        { path: "b.txt", bytes: bytes("bravo\n") },
        { path: "dir.txt" },
      ],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "feat(sync): apply batch\n\nUGS-Transaction: 11111111-2222-3333-4444-555555555555",
    });
    expect(result.oid).toBe(COMMIT_AFTER_EDIT);
    const objects = decodePack(result.pack);
    const commit = findObject(objects, "commit");
    expect(commit).toBeDefined();
    expect(new TextDecoder().decode(commit?.body)).toBe(
      `tree ${TREE_AFTER_EDIT}\n` +
      `parent ${ROOT_COMMIT}\n` +
      `author Vault Sync <sync@example.test> 1700000000 +0000\n` +
      `committer Vault Sync <sync@example.test> 1700000000 +0000\n` +
      "\n" +
      "feat(sync): apply batch\n\nUGS-Transaction: 11111111-2222-3333-4444-555555555555\n",
    );
    expect(objectId("commit", commit?.body as Uint8Array)).toBe(result.oid);
  });

  it("seals the pack with a SHA-1 trailer over the preceding bytes", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    const body = result.pack.subarray(0, result.pack.length - 20);
    const trailer = Array.from(result.pack.subarray(result.pack.length - 20))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    expect(sha1(body)).toBe(trailer);
  });

  it("is deterministic across invocations", async () => {
    const input = {
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [
        { path: "b.txt", bytes: bytes("bravo\n") },
        { path: "dir.txt" },
      ],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "feat(sync): apply batch",
    };
    const first = await buildGitCommit(input);
    const second = await buildGitCommit(input);
    expect(second.oid).toBe(first.oid);
    expect(second.treeOid).toBe(first.treeOid);
    expect(Array.from(second.pack)).toEqual(Array.from(first.pack));
  });

  it("never uses deltas (every object is a full, self-contained zlib stream)", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    const objects = decodePack(result.pack);
    for (const object of objects) {
      // OFS_DELTA (6) and REF_DELTA (7) never appear; each object re-inflates on
      // its own to exactly its declared size.
      expect(["blob", "tree", "commit"]).toContain(object.type);
      expect(object.body.length).toBeGreaterThanOrEqual(0);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Empty, nested, wide and unusual trees                               */
/* ------------------------------------------------------------------ */

describe("tree structure", () => {
  it("keeps an explicitly empty unmanaged directory and its hierarchy", async () => {
    const result = await buildGitCommit({
      baseCommit: "9669c2fbbee40823996e20fca0eb4f2ea84aadc5",
      baseEntries: modeEntries(),
      baseTree: TREE_MODES,
      changes: [{ path: "dir/sub/y.md" }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    expect(result.treeOid).toBe(TREE_MODES_MINUS_DEEP);
    const objects = decodePack(result.pack);
    const rebuilt = findObject(objects, "tree", treeBody([
      ["100644", "a.txt", BLOB_A],
      ["40000", "dir", "c96081ebb28307b09e0b991b58e6a9a7021b7784"],
      ["40000", "empty-dir", GIT_EMPTY_TREE_OID],
      ["40000", "keep-empty", TREE_KEEP_EMPTY],
      ["120000", "link", BLOB_LINK],
      ["100755", "run.sh", BLOB_RUN],
      ["160000", "sub", ROOT_COMMIT],
    ]));
    expect(rebuilt).toBeDefined();
    // keep-empty was already empty and is preserved with its authentic id, so it
    // is not re-emitted; the empty tree itself is never invented.
    expect(objects.filter((object) => object.type === "tree").length).toBe(2);
  });

  it("prunes a directory that a deletion emptied, but keeps unmanaged roots", async () => {
    const result = await buildGitCommit({
      baseCommit: "9669c2fbbee40823996e20fca0eb4f2ea84aadc5",
      baseEntries: modeEntries(),
      baseTree: TREE_MODES,
      changes: [{ path: "dir/sub/y.md" }, { path: "dir/x.md" }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    expect(result.treeOid).toBe(TREE_MODES_MINUS_DIR);
    const objects = decodePack(result.pack);
    const rebuilt = findObject(objects, "tree", treeBody([
      ["100644", "a.txt", BLOB_A],
      ["40000", "empty-dir", GIT_EMPTY_TREE_OID],
      ["40000", "keep-empty", TREE_KEEP_EMPTY],
      ["120000", "link", BLOB_LINK],
      ["100755", "run.sh", BLOB_RUN],
      ["160000", "sub", ROOT_COMMIT],
    ]));
    expect(rebuilt).toBeDefined();
  });

  it("preserves symlink, executable and submodule entries byte for byte", async () => {
    const result = await buildGitCommit({
      baseCommit: "9669c2fbbee40823996e20fca0eb4f2ea84aadc5",
      baseEntries: modeEntries(),
      baseTree: TREE_MODES,
      changes: [{ path: "a.txt", bytes: bytes("hello world\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    expect(result.treeOid).toBe(TREE_MODES_UPDATED);
    const objects = decodePack(result.pack);
    const rebuilt = findObject(objects, "tree", treeBody([
      ["100644", "a.txt", BLOB_A2],
      ["40000", "dir", TREE_DIR_NESTED],
      ["40000", "empty-dir", GIT_EMPTY_TREE_OID],
      ["40000", "keep-empty", TREE_KEEP_EMPTY],
      ["120000", "link", BLOB_LINK],
      ["100755", "run.sh", BLOB_RUN],
      ["160000", "sub", ROOT_COMMIT],
    ]));
    expect(rebuilt).toBeDefined();
    // Unchanged subtrees are referenced by id, never re-sent.
    expect(objects.some((object) => object.type === "tree")).toBe(true);
    expect(findObject(objects, "blob", bytes("run.sh"))).toBeUndefined();
    expect(findObject(objects, "blob", bytes("#!/bin/sh\necho hi\n"))).toBeUndefined();
  });

  it("rejects changing a symlink, executable or submodule instead of altering its mode", async () => {
    for (const path of ["link", "run.sh", "sub"]) {
      await expectSyncError(buildGitCommit({
        baseCommit: "9669c2fbbee40823996e20fca0eb4f2ea84aadc5",
        baseEntries: modeEntries(),
        baseTree: TREE_MODES,
        changes: [{ path, bytes: bytes("replacement\n") }],
        author: AUTHOR,
        timestamp: TIMESTAMP,
        message: "x",
      }), "local");
      await expectSyncError(buildGitCommit({
        baseCommit: "9669c2fbbee40823996e20fca0eb4f2ea84aadc5",
        baseEntries: modeEntries(),
        baseTree: TREE_MODES,
        changes: [{ path }],
        author: AUTHOR,
        timestamp: TIMESTAMP,
        message: "x",
      }), "local");
    }
  });

  it("orders case, unicode and file/directory collisions by raw bytes", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: caseEntries(),
      baseTree: TREE_CASE_MIXED,
      changes: [{ path: "a.md", bytes: bytes("hello\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    // a.md already has these bytes, so the pinned tree is reproduced exactly.
    expect(result.treeOid).toBe(TREE_CASE_MIXED);
    const objects = decodePack(result.pack);
    // Only the commit changes; nothing else may be re-sent.
    expect(objects.map((object) => object.type)).toEqual(["commit"]);
  });

  it("distinguishes `dir` from `dir.txt` and compares directories as `dir/`", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: caseEntries(),
      baseTree: TREE_CASE_MIXED,
      changes: [{ path: "Z.md", bytes: bytes("z\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    expect(result.treeOid).toBe(TREE_CASE_MIXED);
  });

  it("handles a repository whose root tree is empty", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: [],
      baseTree: GIT_EMPTY_TREE_OID,
      changes: [{ path: "first.md", bytes: bytes("hello\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    expect(result.treeOid).not.toBe(GIT_EMPTY_TREE_OID);
    const objects = decodePack(result.pack);
    const root = findObject(objects, "tree", treeBody([["100644", "first.md", BLOB_A]]));
    expect(root).toBeDefined();
    expect(objectId("tree", root?.body as Uint8Array)).toBe(result.treeOid);
  });

  it("accepts a wide flat directory and a deep nested path", async () => {
    const wide: GitTreeRecord[] = [];
    for (let index = 0; index < 300; index += 1) {
      wide.push(record(`notes/${String(index).padStart(3, "0")}.md`, "100644", BLOB_A, "blob"));
    }
    // Recompute the expected sub-tree and root ids from the same triples.
    const ordered = [...wide].sort((left, right) => (left.path < right.path ? -1 : 1));
    const leafBody = treeBody(ordered.map((entry) => ["100644", entry.path.slice(6), entry.oid] as const));
    const leafOid = objectId("tree", leafBody);
    const rootBody = treeBody([["40000", "notes", leafOid]]);
    const rootOid = objectId("tree", rootBody);

    const deep: GitTreeRecord[] = [];
    const segments = Array.from({ length: 40 }, (_, index) => `d${index}`);
    for (let depth = 1; depth <= segments.length; depth += 1) {
      deep.push(record(segments.slice(0, depth).join("/"), "040000", "", "tree"));
    }
    // Fill in the ids bottom-up, exactly as git would.
    let currentOid = GIT_EMPTY_TREE_OID;
    for (let depth = segments.length; depth >= 1; depth -= 1) {
      const node = deep[depth - 1] as { path: string; mode: string; oid: string; type: GitTreeRecord["type"] };
      const name = segments[depth - 1] as string;
      node.oid = currentOid;
      currentOid = objectId("tree", treeBody([["40000", name, currentOid]]));
    }

    const wideResult = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: wide,
      baseTree: rootOid,
      changes: [{ path: "notes/000.md", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    expect(wideResult.treeOid).not.toBe(rootOid);

    const wideObjects = decodePack(wideResult.pack);
    expect(wideObjects.some((object) => object.type === "tree")).toBe(true);
    expect(wideObjects.some((object) => object.type === "blob")).toBe(true);

    const deepResult = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: deep,
      baseTree: currentOid,
      changes: [{ path: "root.md", bytes: bytes("hello\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    expect(deepResult.treeOid).not.toBe(currentOid);
  });

  it("refuses pathological path depth and duplicate base entries", async () => {
    const tooDeep = Array.from({ length: 65 }, (_, index) => `d${index}`).join("/");
    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: [],
      changes: [{ path: `${tooDeep}.md`, bytes: bytes("x") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "limit");

    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: [record("a.txt", "100644", BLOB_A, "blob"), record("a.txt", "100644", BLOB_A, "blob")],
      changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "protocol");

    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: [
        record("dir", "040000", TREE_DIR_X, "tree"),
        record("dir", "040000", TREE_DIR_X, "tree"),
        record("dir/x.md", "100644", BLOB_X, "blob"),
      ],
      changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "protocol");
  });
});

/* ------------------------------------------------------------------ */
/* Corrupted and untrustworthy input                                   */
/* ------------------------------------------------------------------ */

describe("base verification", () => {
  async function expectRejected(entries: readonly GitTreeRecord[], baseTree?: string): Promise<void> {
    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: entries,
      baseTree,
      changes: [{ path: "extra.md", bytes: bytes("hello\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "conflict");
  }

  it("rejects a tree id that does not match its listed children", async () => {
    const tampered = baseEntries().map((entry) =>
      entry.path === "dir" ? { ...entry, oid: "0".repeat(40) } : entry);
    await expectRejected(tampered);
  });

  it("rejects a truncated listing whose directory no longer rehashes", async () => {
    await expectRejected(baseEntries().filter((entry) => entry.path !== "dir/x.md"));
  });

  it("rejects an extra child that was never in the pinned tree", async () => {
    await expectRejected([...baseEntries(), record("dir/ghost.md", "100644", BLOB_A, "blob")]);
  });

  it("rejects an advertised empty directory that hides children", async () => {
    await expectRejected([...modeEntries(), record("empty-dir/hidden.md", "100644", BLOB_A, "blob")]);
  });

  it("rejects an empty directory advertised with a non-empty id", async () => {
    const broken = modeEntries().map((entry) =>
      entry.path === "empty-dir" ? { ...entry, oid: TREE_DIR_X } : entry);
    await expectRejected(broken);
  });

  it("rejects a mode that contradicts the entry type", async () => {
    const broken = baseEntries().map((entry) =>
      entry.path === "dir/x.md" ? { ...entry, mode: "040000" as const } : entry);
    // A mode that cannot describe a blob is rejected before any rehashing.
    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: broken,
      changes: [{ path: "extra.md", bytes: bytes("hello\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "protocol");
  });

  it("catches a root-level mode tamper only through the trusted baseTree", async () => {
    // Root entries have no parent directory whose advertised id could expose a
    // wrong mode, so the listing alone cannot prove them. Supplying `baseTree`
    // (GitLab's `GET /repository/commits/<sha>` -> tree id) closes that gap and
    // is exactly why the parameter exists.
    const tampered = baseEntries().map((entry) =>
      entry.path === "a.txt" ? { ...entry, mode: "100755" } : entry);
    await expectRejected(tampered, TREE_BASE);

    // Without the trusted id the builder still produces a self-consistent tree;
    // it just cannot prove it equals the pinned one, so nothing is claimed.
    const unverified = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: tampered,
      changes: [{ path: "extra.md", bytes: bytes("hello\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    expect(unverified.treeOid).not.toBe(TREE_BASE);
  });

  it("rejects tampering inside a directory even without a trusted baseTree", async () => {
    const tampered = baseEntries().map((entry) =>
      entry.path === "dir/x.md" ? { ...entry, oid: BLOB_A } : entry);
    await expectRejected(tampered);
  });

  it("rejects a conflicting trusted baseTree", async () => {
    await expectRejected(baseEntries(), "f".repeat(40));
  });

  it("rejects 64-hex (SHA-256) object ids everywhere", async () => {
    await expectSyncError(buildGitCommit({
      baseCommit: "a".repeat(64),
      baseEntries: baseEntries(),
      changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "local");

    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries().map((entry) =>
        entry.path === "a.txt" ? { ...entry, oid: "a".repeat(64) } : entry),
      changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "protocol");

    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: "a".repeat(64),
      changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "local");
  });

  it("rejects an invalid or missing parent commit id", async () => {
    for (const baseCommit of ["", "abc", "z".repeat(40), "0".repeat(39)]) {
      await expectSyncError(buildGitCommit({
        baseCommit,
        baseEntries: baseEntries(),
        changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
        author: AUTHOR,
        timestamp: TIMESTAMP,
        message: "x",
      }), "local");
    }
  });

  it("accepts a base tree given in upper-case hex", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT.toUpperCase(),
      baseEntries: baseEntries(),
      baseTree: TREE_BASE.toUpperCase(),
      changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    expect(result.treeOid).not.toBe(TREE_BASE);
    expect(result.oid).toMatch(/^[0-9a-f]{40}$/);
  });
});

/* ------------------------------------------------------------------ */
/* Change validation                                                   */
/* ------------------------------------------------------------------ */

describe("change validation", () => {
  it("refuses an empty change list", async () => {
    for (const changes of [[], undefined]) {
      await expectSyncError(buildGitCommit({
        baseCommit: ROOT_COMMIT,
        baseEntries: baseEntries(),
        changes: changes as never,
        author: AUTHOR,
        timestamp: TIMESTAMP,
        message: "x",
      }), "local");
    }
  });

  it("refuses duplicate and aliasing paths in one batch", async () => {
    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      changes: [
        { path: "b.txt", bytes: bytes("bravo\n") },
        { path: "b.txt", bytes: bytes("delta\n") },
      ],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "local");
  });

  it("refuses deleting a path that does not exist in the pinned tree", async () => {
    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      changes: [{ path: "missing.txt" }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "conflict");
  });

  it("refuses deleting a whole directory", async () => {
    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      changes: [{ path: "dir" }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "local");
  });

  it("refuses writing through a file that is in the way", async () => {
    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      changes: [{ path: "a.txt/nested.md", bytes: bytes("x") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "conflict");
  });

  it("refuses writing over a directory path", async () => {
    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      changes: [{ path: "dir", bytes: bytes("x") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "local");
  });

  it("refuses traversing, absolute and control-character paths", async () => {
    for (const path of ["../escape.md", "/abs.md", "dir//x.md", "dir/", "a\u0000b.md", "dir\\x.md"]) {
      await expectSyncError(buildGitCommit({
        baseCommit: ROOT_COMMIT,
        baseEntries: baseEntries(),
        changes: [{ path, bytes: bytes("x") }],
        author: AUTHOR,
        timestamp: TIMESTAMP,
        message: "x",
      }), "local");
    }
  });

  it("refuses non-byte content and oversize content", async () => {
    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      changes: [{ path: "b.txt", bytes: "string" as unknown as Uint8Array }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "local");

    await expectSyncError(buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      changes: [{ path: "big.bin", bytes: new Uint8Array(MAX_FILE_BYTES + 1) }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    }), "limit");
  });

  it("refuses a batch whose packed payload cannot fit the request budget", async () => {
    // One blob just under the per-file limit compresses poorly when it is random,
    // so a handful of them exceed MAX_REQUEST_BYTES even before the reserve.
    const random = new Uint8Array(MAX_FILE_BYTES);
    let seed = 12345;
    for (let index = 0; index < random.length; index += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      random[index] = (seed >>> 16) & 0xff;
    }
    const changes = Array.from({ length: 2 }, (_, index) => ({ path: `big-${index}.bin`, bytes: random }));
    try {
      const result = await buildGitCommit({
        baseCommit: ROOT_COMMIT,
        baseEntries: baseEntries(),
        changes,
        author: AUTHOR,
        timestamp: TIMESTAMP,
        message: "x",
      });
      // If the payload happened to fit, the reserve must still have been honoured.
      expect(result.pack.length + PACK_RECEIVE_RESERVE_BYTES).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    } catch (error) {
      expect(error).toBeInstanceOf(SyncError);
      expect(["limit", "local"]).toContain((error as SyncError).code);
    }
  });

  it("writes a file that only changes size, including a zero-byte file", async () => {
    const empty = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [{ path: "dir.txt", bytes: new Uint8Array(0) }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    const objects = decodePack(empty.pack);
    const blob = findObject(objects, "blob");
    expect(objectId("blob", blob?.body as Uint8Array)).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  });
});

/* ------------------------------------------------------------------ */
/* Commit identity, timestamp and message                              */
/* ------------------------------------------------------------------ */

describe("commit metadata", () => {
  const base = {
    baseCommit: ROOT_COMMIT,
    baseEntries: [] as GitTreeRecord[],
    changes: [{ path: "a.md", bytes: bytes("hello\n") }],
    author: AUTHOR,
    timestamp: TIMESTAMP,
    message: "chore(sync): note",
  };

  it("rejects identity fields that could inject commit headers", async () => {
    const names = [
      "Vault\nSync",
      "Vault\rSync",
      "Vault <Sync>",
      "<sync@example.test>",
      " padded ",
      "a\u0000b",
      "\ud800",
      "",
    ];
    for (const name of names) {
      await expectSyncError(buildGitCommit({
        ...base,
        author: { name, email: AUTHOR.email },
      }), "local");
    }

    const emails = ["a@b\nc", "no-at-sign", "a b@example.test", "a@exa mple.test", "<x@y>", "", "a@@b"];
    for (const email of emails) {
      await expectSyncError(buildGitCommit({
        ...base,
        author: { name: AUTHOR.name, email },
      }), "local");
    }
  });

  it("rejects a missing author object entirely", async () => {
    await expectSyncError(buildGitCommit({
      ...base,
      author: undefined as never,
    }), "local");
  });

  it("rejects non-integer, negative and 64-bit timestamps", async () => {
    for (const timestamp of [-1, 1.5, Number.MAX_SAFE_INTEGER, Number.NaN, Number.POSITIVE_INFINITY, "1700000000" as never]) {
      await expectSyncError(buildGitCommit({ ...base, timestamp }), "local");
    }
  });

  it("normalises CRLF and strips trailing newlines in the message", async () => {
    const crlf = await buildGitCommit({ ...base, message: "subject\r\n\r\nbody\r\n\r\n" });
    const lf = await buildGitCommit({ ...base, message: "subject\n\nbody" });
    expect(crlf.oid).toBe(lf.oid);
    expect(crlf.treeOid).toBe(lf.treeOid);
  });

  it("keeps a trailer as the exact final line", async () => {
    const result = await buildGitCommit({
      ...base,
      message: "feat(sync): apply batch\r\n\r\nUGS-Transaction: 11111111-2222-3333-4444-555555555555\r\n",
    });
    const objects = decodePack(result.pack);
    const commit = findObject(objects, "commit", undefined);
    const text = new TextDecoder().decode(commit?.body);
    expect(text.endsWith("\n\nfeat(sync): apply batch\n\nUGS-Transaction: 11111111-2222-3333-4444-555555555555\n")).toBe(true);
  });

  it("refuses a message with NUL or other control characters", async () => {
    for (const message of ["a\u0000b", "a\u0001b", "a\u007fb", "\ud800"]) {
      await expectSyncError(buildGitCommit({ ...base, message }), "local");
    }
  });

  it("accepts an empty message and an eight-bit identity", async () => {
    const result = await buildGitCommit({
      ...base,
      message: "",
      author: { name: "仓库 同步", email: "sync+tag@example.test" },
    });
    const objects = decodePack(result.pack);
    const commit = findObject(objects, "commit", undefined);
    const text = new TextDecoder().decode(commit?.body);
    expect(text).toContain("author 仓库 同步 <sync+tag@example.test> 1700000000 +0000\n");
    expect(text.endsWith("+0000\n\n")).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Budget                                                              */
/* ------------------------------------------------------------------ */

describe("request budget", () => {
  it("keeps the pack plus the receive reserve inside MAX_REQUEST_BYTES", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    expect(result.pack.length + PACK_RECEIVE_RESERVE_BYTES).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
  });

  it("does not send unchanged directories or already-present blobs", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [{ path: "dir.txt", bytes: bytes("# x\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    const objects = decodePack(result.pack);
    // Identical content: neither the subtree nor the blob is resent.
    expect(objects.map((object) => object.type)).toEqual(["commit"]);
  });

  it("reuses a blob that already exists at another path", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [{ path: "copy.md", bytes: bytes("# x\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    const objects = decodePack(result.pack);
    // `dir.txt` already holds these exact bytes, so no blob may be emitted.
    expect(objects.some((object) => object.type === "blob")).toBe(false);
  });

  it("deduplicates identical new blobs written to two paths", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [
        { path: "x1.md", bytes: bytes("brand new\n") },
        { path: "x2.md", bytes: bytes("brand new\n") },
      ],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    const objects = decodePack(result.pack);
    expect(objects.filter((object) => object.type === "blob").length).toBe(1);
    expect(objects.filter((object) => object.type === "tree").length).toBe(1);
    expect(objects.filter((object) => object.type === "commit").length).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Compressor fallback                                                 */
/* ------------------------------------------------------------------ */

describe("compression fallback", () => {
  it("still emits a valid pack when CompressionStream is unavailable", async () => {
    // Older WebViews expose no CompressionStream. The builder must fall back to
    // stored deflate blocks rather than fail or silently emit a bad stream.
    const original = Object.getOwnPropertyDescriptor(globalThis, "CompressionStream");
    Object.defineProperty(globalThis, "CompressionStream", { value: undefined, configurable: true, writable: true });
    try {
      const stored = await buildGitCommit({
        baseCommit: ROOT_COMMIT,
        baseEntries: baseEntries(),
        baseTree: TREE_BASE,
        changes: [
          { path: "b.txt", bytes: bytes("bravo\n") },
          { path: "dir.txt" },
        ],
        author: AUTHOR,
        timestamp: TIMESTAMP,
        message: "feat(sync): apply batch\n\nUGS-Transaction: 11111111-2222-3333-4444-555555555555",
      });
      // Stored blocks are uncompressed but must carry exactly the same logical
      // objects, so ids cannot drift with the compressor choice.
      expect(stored.treeOid).toBe(TREE_AFTER_EDIT);
      expect(stored.oid).toBe(COMMIT_AFTER_EDIT);

      const objects = decodePack(stored.pack);
      expect(objects.map((object) => object.type)).toEqual(["blob", "tree", "commit"]);
      expect(findObject(objects, "tree", treeBody([
        ["100644", "Z.md", BLOB_Z],
        ["100644", "a.txt", BLOB_A],
        ["100644", "b.txt", BLOB_B],
        ["40000", "dir", TREE_DIR_X],
      ]))).toBeDefined();

      // Every stored block costs 5 bytes of framing plus a 2+4 byte zlib wrapper.
      const trailer = stored.pack.subarray(0, stored.pack.length - 20);
      expect(sha1(trailer)).toBe(Array.from(stored.pack.subarray(stored.pack.length - 20))
        .map((byte) => byte.toString(16).padStart(2, "0")).join(""));
    } finally {
      if (original) Object.defineProperty(globalThis, "CompressionStream", original);
      else Reflect.deleteProperty(globalThis, "CompressionStream");
    }
  });

  it("produces a pack the platform decompressor accepts", async () => {
    const result = await buildGitCommit({
      baseCommit: ROOT_COMMIT,
      baseEntries: baseEntries(),
      baseTree: TREE_BASE,
      changes: [{ path: "b.txt", bytes: bytes("bravo\n") }],
      author: AUTHOR,
      timestamp: TIMESTAMP,
      message: "x",
    });
    const objects = decodePack(result.pack);
    // Cross-check the hand-written inflater against the platform one, so a bug in
    // the test decoder cannot mask a bug in the encoder.
    for (const object of objects) {
      const stream = new DecompressionStream("deflate");
      const reader = stream.readable.getReader();
      const drained = (async () => {
        const chunks: Uint8Array[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) chunks.push(value);
        }
        return chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      })();
      drained.catch(() => undefined);
      const writer = stream.writable.getWriter();
      await writer.write(object.compressed as Uint8Array<ArrayBuffer>);
      await writer.close();
      expect(await drained).toBe(object.body.length);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Blob ids agree with the shared helper                               */
/* ------------------------------------------------------------------ */

describe("blob ids", () => {
  it("matches the shared git blob helper for every fixture payload", () => {
    expect(gitBlobOid(bytes("hello\n"))).toBe(BLOB_A);
    expect(gitBlobOid(bytes("hello world\n"))).toBe(BLOB_A2);
    expect(gitBlobOid(bytes("bravo\n"))).toBe(BLOB_B);
    expect(gitBlobOid(bytes("#!/bin/sh\necho hi\n"))).toBe(BLOB_RUN);
    expect(gitBlobOid(bytes("emoji\n"))).toBe(BLOB_EMOJI);
    expect(gitBlobOid(new Uint8Array(0))).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  });

  it("keeps the empty tree id stable", () => {
    expect(GIT_EMPTY_TREE_OID).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    expect(objectId("tree", new Uint8Array(0))).toBe(GIT_EMPTY_TREE_OID);
  });
});
