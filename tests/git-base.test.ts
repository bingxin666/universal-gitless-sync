import { describe, expect, it } from "vitest";
import { SyncError } from "../src/model";
import {
  MAX_BASE_PACK_RESPONSE_BYTES,
  buildBaseRequest,
  readBaseTree,
  verifyUploadAdvertisement,
} from "../src/providers/git-base";
import { sha1Hex } from "../src/providers/support";

/**
 * Tests for the bounded read-only upload-pack client.
 *
 * Two layers, deliberately:
 *  - byte-level mocks that pin the exact framing this client accepts or
 *    refuses. These do not need Git, so they cover the adversarial cases (a
 *    dropped flush, a delta object, a corrupt checksum, a substituted commit)
 *    that a real server will never emit on request.
 *  - one end-to-end case that runs real `git upload-pack --strict` against a
 *    temporary bare repository and feeds its actual bytes through the same
 *    public contract. That is what keeps the mocks honest: if Git's framing
 *    drifts, this fails.
 *
 * Node built-ins are loaded through computed specifier imports rather than
 * static `node:` imports. This package intentionally has no `@types/node` (the
 * shipped artifact runs inside an Obsidian WebView, where `node:` types would
 * invite APIs that do not exist), so a literal `import("node:fs/promises")` is
 * a typecheck error here. Keeping the specifier non-literal leaves the runtime
 * call completely ordinary while letting the file stay strictly typed, with
 * small local interfaces describing just the members these tests use.
 */

/* ------------------------------------------------------------------ */
/* Narrow Node interfaces (no @types/node in this package)              */
/* ------------------------------------------------------------------ */

interface SpawnResult {
  readonly status: number | null;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

interface ChildProcessModule {
  spawnSync(command: string, args: readonly string[], options: {
    readonly input?: Uint8Array;
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly maxBuffer?: number;
  }): SpawnResult;
}

interface FsModule {
  mkdtemp(prefix: string): Promise<string>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  writeFile(path: string, data: string): Promise<void>;
  rm(path: string, options: { recursive: true; force: true }): Promise<void>;
}

interface OsModule {
  tmpdir(): string;
}

interface PathModule {
  join(...parts: string[]): string;
}

const loadBuiltin = async <T>(name: string): Promise<T> =>
  (await import(/* @vite-ignore */ "node:" + name)) as T;

/* ------------------------------------------------------------------ */
/* Wire construction helpers                                           */
/* ------------------------------------------------------------------ */

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const EMPTY_OID = "0".repeat(40);
/** capabilities real Git 2.56 advertises, minus `filter` (added per-repo). */
const BASE_CAPABILITIES = [
  "multi_ack",
  "thin-pack",
  "side-band",
  "side-band-64k",
  "ofs-delta",
  "shallow",
  "deepen-since",
  "deepen-not",
  "deepen-relative",
  "no-progress",
  "include-tag",
  "multi_ack_detailed",
  "no-done",
  "object-format=sha1",
  "agent=git/2.56.0",
];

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

function pkt(text: string): Uint8Array {
  const payload = encoder.encode(text);
  const length = payload.length + 4;
  const line = new Uint8Array(length);
  line.set(encoder.encode(length.toString(16).padStart(4, "0")), 0);
  line.set(payload, 4);
  return line;
}

const FLUSH = encoder.encode("0000");

interface AdvertLine {
  readonly oid: string;
  readonly ref: string;
  readonly capabilities?: readonly string[];
}

/** Builds a v0 `GET /info/refs?service=git-upload-pack` body. */
function advertisement(lines: readonly AdvertLine[], options: {
  service?: string;
  trailing?: Uint8Array;
  omitTrailingFlush?: boolean;
} = {}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (options.service !== null) {
    parts.push(pkt(options.service ?? "# service=git-upload-pack\n"));
    parts.push(FLUSH);
  }
  lines.forEach((line, index) => {
    const caps = line.capabilities;
    const suffix = caps === undefined ? "" : `\u0000${caps.join(" ")}`;
    // Only the first ref line may carry capabilities; a test that wants a
    // misplaced list supplies it explicitly on a later line.
    const text = `${line.oid} ${line.ref}${index === 0 || caps === undefined ? suffix : ""}\n`;
    parts.push(pkt(text));
  });
  if (options.omitTrailingFlush !== true) parts.push(FLUSH);
  if (options.trailing !== undefined) parts.push(options.trailing);
  return concat(parts);
}

function capabilitiesWith(extra: readonly string[] = []): string[] {
  const base = BASE_CAPABILITIES.filter((cap) => !extra.includes(cap));
  return [...base, ...extra];
}

/* ------------------------------------------------------------------ */
/* Pack construction helpers                                           */
/* ------------------------------------------------------------------ */

/** zlib (RFC 1950) bytes, via the same Web Compression API the module uses. */
async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const OBJECT_COMMIT = 1;
const OBJECT_TREE = 2;
const OBJECT_OFS_DELTA = 6;

interface PackObject {
  readonly type: number;
  readonly plain?: Uint8Array;
  /** Pre-built body, used for delta and malformed cases. */
  readonly body?: Uint8Array;
  /** Overrides the declared size in the object header. */
  readonly declaredSize?: number;
}

function objectHeader(type: number, size: number): Uint8Array {
  const bytes: number[] = [];
  let remaining = size;
  let byte = (type << 4) | (remaining & 0x0f);
  remaining = Math.floor(remaining / 16);
  while (remaining > 0) {
    bytes.push(byte | 0x80);
    byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
  }
  bytes.push(byte);
  return new Uint8Array(bytes);
}

/** Decodes a hex digest to its raw bytes (a pack trailer is 20 raw bytes). */
function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** Builds a whole packfile: PACK, version, count, objects, SHA-1 trailer. */
async function buildPack(objects: readonly PackObject[], options: {
  version?: number;
  count?: number;
  corruptChecksum?: boolean;
  trailer?: Uint8Array;
  append?: Uint8Array;
} = {}): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(12);
  header.set(encoder.encode("PACK"), 0);
  new DataView(header.buffer).setUint32(4, options.version ?? 2, false);
  new DataView(header.buffer).setUint32(8, options.count ?? objects.length, false);
  parts.push(header);
  for (const object of objects) {
    const plain = object.body ?? object.plain ?? new Uint8Array(0);
    parts.push(objectHeader(object.type, object.declaredSize ?? plain.length));
    parts.push(object.body ?? (await deflate(plain)));
  }
  const body = concat(parts);
  const checksum = hexToBytes(sha1Hex(body));
  if (options.corruptChecksum === true) checksum[0] = checksum[0] === 0x61 ? 0x62 : 0x61;
  const tail = options.trailer ?? checksum;
  return concat(options.append === undefined ? [body, tail] : [body, tail, options.append]);
}

/** A commit object body shaped like real Git output. */
function commitBody(tree: string, message: string, extraHeaders: readonly string[] = []): Uint8Array {
  const headers = [`tree ${tree}`, ...extraHeaders, "author A <a@b.c> 1 +0000", "committer A <a@b.c> 1 +0000"];
  return encoder.encode(`${headers.join("\n")}\n\n${message}\n`);
}

function commitOid(plain: Uint8Array): string {
  return sha1Hex(concat([encoder.encode(`commit ${plain.length}\u0000`), plain]));
}

/** A full, well-formed stateless-rpc reply for one commit. */
async function reply(options: {
  readonly commit: Uint8Array;
  readonly shallow?: string;
  readonly flush?: boolean;
  readonly nak?: string;
  readonly prelude?: readonly Uint8Array[];
  readonly pack?: Uint8Array;
  readonly version?: number;
}): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  if (options.shallow !== undefined) parts.push(pkt(`shallow ${options.shallow}`));
  for (const extra of options.prelude ?? []) parts.push(extra);
  if (options.flush !== false) parts.push(FLUSH);
  parts.push(pkt(`${options.nak ?? "NAK"}\n`));
  parts.push(options.pack ?? (await buildPack([{ type: OBJECT_COMMIT, plain: options.commit }], { version: options.version })));
  return concat(parts);
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const HEAD_OID = "5724a58ff015706fd8106c7f7a62b6e0a8cc59d9";
const PARENT_OID = "121fd1b3a9225ce7ed95dcf8d0e5b3df4c172bf3";
const TREE_OID = "5495ff1db348cc1acd040beee4e2beff9f96a224";
const OTHER_OID = "9f1a2b3c4d5e6f708192a3b4c5d6e7f809a1b2c3";
const BRANCH = "refs/heads/main";

const MESSAGE = "second body line";

function defaultCommit(tree = TREE_OID): Uint8Array {
  return commitBody(tree, MESSAGE, [`parent ${PARENT_OID}`]);
}

function code(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof SyncError ? error.code : `not-a-syncerror:${String(error)}`),
  );
}

function throwsCode(fn: () => void, expected: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SyncError);
    expect((error as SyncError).code).toBe(expected);
    return;
  }
  throw new Error(`expected a SyncError with code ${expected}`);
}

/* ------------------------------------------------------------------ */
/* verifyUploadAdvertisement                                           */
/* ------------------------------------------------------------------ */

describe("verifyUploadAdvertisement", () => {
  it("accepts a real-shaped v0 advertisement at the pinned commit", () => {
    const bytes = advertisement(
      [
        { oid: HEAD_OID, ref: BRANCH, capabilities: capabilitiesWith(["filter"]) },
        { oid: OTHER_OID, ref: "refs/tags/v1" },
      ],
    );
    expect(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID)).not.toThrow();
  });

  it("accepts a single-branch advertisement without a trailing newline", () => {
    const body = concat([
      pkt("# service=git-upload-pack\n"),
      FLUSH,
      pkt(`${HEAD_OID} ${BRANCH}\u0000${capabilitiesWith(["filter"]).join(" ")}`),
      FLUSH,
    ]);
    expect(() => verifyUploadAdvertisement(body, BRANCH, HEAD_OID)).not.toThrow();
  });

  it("reports a moved branch as conflict", () => {
    const bytes = advertisement([{ oid: OTHER_OID, ref: BRANCH, capabilities: capabilitiesWith(["filter"]) }]);
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "conflict");
  });

  it("reports a missing ref as not-found", () => {
    const bytes = advertisement([
      { oid: OTHER_OID, ref: "refs/heads/other", capabilities: capabilitiesWith(["filter"]) },
    ]);
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "not-found");
  });

  it("reports an empty repository as not-found without building a request", () => {
    const bytes = advertisement([
      { oid: EMPTY_OID, ref: "capabilities^{}", capabilities: capabilitiesWith(["filter"]) },
    ]);
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "not-found");
  });

  it("decides an empty repository before the capability gate", () => {
    // A brand-new repository may not advertise `filter` at all; that must still
    // read as "nothing to build on", not as an unsupported protocol.
    const bytes = advertisement([{ oid: EMPTY_OID, ref: "capabilities^{}", capabilities: BASE_CAPABILITIES }]);
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "not-found");
  });

  it("rejects a v2 advertisement before anything is sent", () => {
    const body = concat([pkt("version 2\n"), pkt("agent=git/2.56.0\n"), pkt("ls-refs=unborn\n"), FLUSH]);
    throwsCode(() => verifyUploadAdvertisement(body, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects a SHA-256 repository", () => {
    const sha256 = "a".repeat(64);
    const body = concat([
      pkt("# service=git-upload-pack\n"),
      FLUSH,
      pkt(`${sha256} ${BRANCH}\u0000${capabilitiesWith(["filter"]).join(" ")}\n`),
      FLUSH,
    ]);
    throwsCode(() => verifyUploadAdvertisement(body, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects an explicit non-SHA1 object-format capability", () => {
    const caps = capabilitiesWith(["filter"]).filter((cap) => !cap.startsWith("object-format="));
    const bytes = advertisement([
      { oid: HEAD_OID, ref: BRANCH, capabilities: [...caps, "object-format=sha256"] },
    ]);
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects a server that does not advertise filter", () => {
    const bytes = advertisement([{ oid: HEAD_OID, ref: BRANCH, capabilities: BASE_CAPABILITIES }]);
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects a server that does not advertise shallow", () => {
    const caps = capabilitiesWith(["filter"]).filter((cap) => cap !== "shallow");
    const bytes = advertisement([{ oid: HEAD_OID, ref: BRANCH, capabilities: caps }]);
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects the wrong service line", () => {
    const bytes = advertisement(
      [{ oid: HEAD_OID, ref: BRANCH, capabilities: capabilitiesWith(["filter"]) }],
      { service: "# service=git-receive-pack\n" },
    );
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects a missing service banner", () => {
    const bytes = concat([
      FLUSH,
      pkt(`${HEAD_OID} ${BRANCH}\u0000${capabilitiesWith(["filter"]).join(" ")}\n`),
      FLUSH,
    ]);
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects bytes after the closing flush", () => {
    const bytes = advertisement(
      [{ oid: HEAD_OID, ref: BRANCH, capabilities: capabilitiesWith(["filter"]) }],
      { trailing: pkt("junk\n") },
    );
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects a missing closing flush", () => {
    const bytes = advertisement(
      [{ oid: HEAD_OID, ref: BRANCH, capabilities: capabilitiesWith(["filter"]) }],
      { omitTrailingFlush: true },
    );
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects capabilities on a line after the first", () => {
    const body = concat([
      pkt("# service=git-upload-pack\n"),
      FLUSH,
      pkt(`${HEAD_OID} ${BRANCH}\u0000${capabilitiesWith(["filter"]).join(" ")}\n`),
      pkt(`${OTHER_OID} refs/heads/other\u0000filter\n`),
      FLUSH,
    ]);
    throwsCode(() => verifyUploadAdvertisement(body, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects a ref advertised twice", () => {
    const body = concat([
      pkt("# service=git-upload-pack\n"),
      FLUSH,
      pkt(`${HEAD_OID} ${BRANCH}\u0000${capabilitiesWith(["filter"]).join(" ")}\n`),
      pkt(`${HEAD_OID} ${BRANCH}\n`),
      FLUSH,
    ]);
    throwsCode(() => verifyUploadAdvertisement(body, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects a reserved pkt-line length", () => {
    const malformed = concat([pkt("# service=git-upload-pack\n"), encoder.encode("0002"), FLUSH]);
    throwsCode(() => verifyUploadAdvertisement(malformed, BRANCH, HEAD_OID), "protocol");
  });

  it("rejects an empty body", () => {
    throwsCode(() => verifyUploadAdvertisement(new Uint8Array(0), BRANCH, HEAD_OID), "protocol");
  });

  it("rejects an oversized advertisement as a limit", () => {
    const huge = new Uint8Array(13 * 1024 * 1024);
    huge.set(pkt("# service=git-upload-pack\n"), 0);
    throwsCode(() => verifyUploadAdvertisement(huge, BRANCH, HEAD_OID), "limit");
  });

  it("validates the caller's ref and commit before reading", () => {
    const bytes = advertisement([{ oid: HEAD_OID, ref: BRANCH, capabilities: capabilitiesWith(["filter"]) }]);
    throwsCode(() => verifyUploadAdvertisement(bytes, "main", HEAD_OID), "config");
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID.toUpperCase()), "config");
    throwsCode(() => verifyUploadAdvertisement(bytes, BRANCH, EMPTY_OID), "config");
    throwsCode(() => verifyUploadAdvertisement(bytes, "refs/heads/a b", HEAD_OID), "config");
  });

  it("never leaks remote text into an error message", () => {
    const secret = "https://user:token@example.invalid/x";
    const bytes = advertisement([
      { oid: OTHER_OID, ref: BRANCH, capabilities: capabilitiesWith(["filter"]) },
      { oid: OTHER_OID, ref: `refs/heads/${secret}` },
    ]);
    try {
      verifyUploadAdvertisement(bytes, BRANCH, HEAD_OID);
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SyncError);
      const message = (error as SyncError).message;
      expect(message).not.toContain(secret);
      expect(message).not.toContain("token");
      expect(message).not.toContain("example.invalid");
    }
  });
});

/* ------------------------------------------------------------------ */
/* buildBaseRequest                                                    */
/* ------------------------------------------------------------------ */

describe("buildBaseRequest", () => {
  it("builds exactly one bounded want: shallow + filter, deepen 1, tree:0, done", () => {
    expect(decoder.decode(buildBaseRequest(HEAD_OID))).toBe(
      `0041want ${HEAD_OID} shallow filter\n` +
        "000ddeepen 1\n" +
        "0012filter tree:0\n" +
        "0000" +
        "0009done\n",
    );
  });

  it("requests no side-band, thin pack, negotiation or history window", () => {
    const text = decoder.decode(buildBaseRequest(HEAD_OID));
    for (const forbidden of [
      "side-band",
      "thin-pack",
      "multi_ack",
      "ofs-delta",
      "deepen-since",
      "deepen-not",
      "deepen-relative",
      "include-tag",
      "no-progress",
      "done=never",
    ]) {
      expect(text).not.toContain(forbidden);
    }
    expect(text.match(/want /g)).toHaveLength(1);
    expect(text.match(/deepen /g)).toHaveLength(1);
    expect(text).toContain("deepen 1\n");
  });

  it("rejects a non-SHA1 or zero commit", () => {
    throwsCode(() => buildBaseRequest(HEAD_OID.toUpperCase()), "config");
    throwsCode(() => buildBaseRequest("abc"), "config");
    throwsCode(() => buildBaseRequest(EMPTY_OID), "config");
  });
});

/* ------------------------------------------------------------------ */
/* readBaseTree: accepted shapes                                       */
/* ------------------------------------------------------------------ */

describe("readBaseTree", () => {
  it("returns the tree of a shallow reply", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const bytes = await reply({ commit, shallow: oid });
    await expect(readBaseTree(bytes, oid)).resolves.toBe(TREE_OID);
  });

  it("accepts a pack v3 reply", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const bytes = await reply({ commit, shallow: oid, version: 3 });
    await expect(readBaseTree(bytes, oid)).resolves.toBe(TREE_OID);
  });

  it("reads only the anchored tree header, never a tree line in the body", async () => {
    const decoy = "b".repeat(40);
    const commit = commitBody(TREE_OID, `tree ${decoy}\ntree ${decoy}`);
    const oid = commitOid(commit);
    await expect(readBaseTree(await reply({ commit, shallow: oid }), oid)).resolves.toBe(TREE_OID);
  });

  it("ignores the commit body entirely, however odd its bytes", async () => {
    const commit = concat([defaultCommit(), new Uint8Array([0x00, 0xff, 0x0a])]);
    const oid = commitOid(commit);
    await expect(readBaseTree(await reply({ commit, shallow: oid }), oid)).resolves.toBe(TREE_OID);
  });

  it("accepts a reply with no shallow line (a root commit)", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    await expect(readBaseTree(await reply({ commit }), oid)).resolves.toBe(TREE_OID);
  });
});

/* ------------------------------------------------------------------ */
/* readBaseTree: rejected frames                                       */
/* ------------------------------------------------------------------ */

describe("readBaseTree rejections", () => {
  async function failing(
    bytes: Uint8Array,
    expected: string,
    expectedCode: string,
  ): Promise<void> {
    await expect(code(readBaseTree(bytes, expected))).resolves.toBe(expectedCode);
  }

  it("rejects a commit the caller did not pin", async () => {
    const commit = defaultCommit();
    // A valid pack for a valid commit; it is simply not the pinned one. No
    // shallow line, so the commit id check is what must catch it.
    const bytes = await reply({ commit });
    await failing(bytes, HEAD_OID, "conflict");
  });

  it("rejects a substituted commit inside an otherwise valid pack", async () => {
    const commit = defaultCommit("c".repeat(40));
    const genuine = defaultCommit();
    const pack = await buildPack([{ type: OBJECT_COMMIT, plain: commit }]);
    await failing(await reply({ commit: genuine, shallow: HEAD_OID, pack }), HEAD_OID, "conflict");
  });

  it("rejects a corrupt pack checksum", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const pack = await buildPack([{ type: OBJECT_COMMIT, plain: commit }], { corruptChecksum: true });
    await failing(await reply({ commit, shallow: oid, pack }), oid, "protocol");
  });

  it("rejects extra bytes appended after the checksum", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    // A well-formed pack plus a stray tail: the trailer is no longer last, so
    // the checksum window shifts and the pack must be refused.
    const pack = await buildPack([{ type: OBJECT_COMMIT, plain: commit }], { append: encoder.encode("00") });
    await failing(await reply({ commit, shallow: oid, pack }), oid, "protocol");
  });

  it("rejects more than one object, which means history came along", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const pack = await buildPack([
      { type: OBJECT_COMMIT, plain: commit },
      { type: OBJECT_COMMIT, plain: commitBody(TREE_OID, "ancestor") },
    ]);
    await failing(await reply({ commit, shallow: oid, pack }), oid, "protocol");
  });

  it("rejects a declared object count of zero", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const pack = await buildPack([{ type: OBJECT_COMMIT, plain: commit }], { count: 0 });
    await failing(await reply({ commit, shallow: oid, pack }), oid, "protocol");
  });

  it("rejects a delta object", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const pack = await buildPack([{ type: OBJECT_OFS_DELTA, body: new Uint8Array([0x01, 0x00]) }]);
    await failing(await reply({ commit, shallow: oid, pack }), oid, "protocol");
  });

  it("rejects a non-commit object", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const pack = await buildPack([{ type: OBJECT_TREE, plain: encoder.encode("tree body") }]);
    await failing(await reply({ commit, shallow: oid, pack }), oid, "protocol");
  });

  it("rejects a missing flush, which would mean deepen was ignored", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const pack = await buildPack([{ type: OBJECT_COMMIT, plain: commit }]);
    const bytes = concat([pkt(`shallow ${oid}`), pkt("NAK\n"), pack]);
    await failing(bytes, oid, "protocol");
  });

  it("rejects an ERR packet where NAK belongs", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const pack = await buildPack([{ type: OBJECT_COMMIT, plain: commit }]);
    const bytes = concat([FLUSH, pkt("ERR upload-pack: not our ref\n"), pack]);
    await failing(bytes, oid, "protocol");
  });

  it("rejects a side-band framed payload", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const pack = await buildPack([{ type: OBJECT_COMMIT, plain: commit }]);
    const framed = concat([new Uint8Array([0x01]), pack.subarray(0, 16)]);
    const bytes = concat([FLUSH, pkt("NAK\n"), pkt("side-band-64k"), pkt("00"), framed]);
    await failing(bytes, oid, "protocol");
  });

  it("rejects a shallow boundary that is not the pinned commit", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    await failing(await reply({ commit, shallow: OTHER_OID }), oid, "protocol");
  });

  it("rejects more than one shallow boundary", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const bytes = await reply({
      commit,
      shallow: oid,
      prelude: [pkt(`shallow ${OID_SHALLOW_SECOND}`)],
    });
    await failing(bytes, oid, "protocol");
  });

  it("rejects a pack whose version is unknown", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    await failing(await reply({ commit, shallow: oid, version: 4 }), oid, "protocol");
  });

  it("rejects a truncated pack", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const pack = await buildPack([{ type: OBJECT_COMMIT, plain: commit }]);
    const bytes = concat([pkt(`shallow ${oid}`), FLUSH, pkt("NAK\n"), pack.subarray(0, pack.length - 8)]);
    await failing(bytes, oid, "protocol");
  });

  it("rejects a commit without the tree header", async () => {
    const commit = encoder.encode("parent 121f\n\nmessage\n");
    const oid = commitOid(commit);
    await failing(await reply({ commit, shallow: oid }), oid, "protocol");
  });

  it("rejects a tree line that is not anchored at the start", async () => {
    const commit = encoder.encode(`parent 121f\ntree ${TREE_OID}\n\nmessage\n`);
    const oid = commitOid(commit);
    await failing(await reply({ commit, shallow: oid }), oid, "protocol");
  });

  it("rejects an uppercase or short tree id", async () => {
    const commit = commitBody(TREE_OID.toUpperCase(), MESSAGE);
    const oid = commitOid(commit);
    await failing(await reply({ commit, shallow: oid }), oid, "protocol");
  });

  it("rejects a commit inflating to a different size than declared", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const pack = await buildPack([{ type: OBJECT_COMMIT, plain: commit, declaredSize: commit.length + 4 }]);
    await failing(await reply({ commit, shallow: oid, pack }), oid, "protocol");
  });

  it("rejects a compressed stream with trailing junk", async () => {
    const commit = defaultCommit();
    const oid = commitOid(commit);
    const compressed = await deflate(commit);
    const pack = await buildPack([
      { type: OBJECT_COMMIT, body: concat([compressed, new Uint8Array([0x09, 0x09])]) },
    ]);
    await failing(await reply({ commit, shallow: oid, pack }), oid, "protocol");
  });

  it("rejects an empty body", async () => {
    await failing(new Uint8Array(0), HEAD_OID, "protocol");
  });

  it("rejects a response over the pack budget", async () => {
    const oversized = new Uint8Array(MAX_BASE_PACK_RESPONSE_BYTES + 1);
    await failing(oversized, HEAD_OID, "limit");
  });

  it("validates the caller's commit before reading", async () => {
    await failing(new Uint8Array(0), "not-a-commit", "config");
  });

  it("never leaks remote text into an error message", async () => {
    const secret = "ERR permission denied for user:token@example.invalid";
    const bytes = concat([FLUSH, pkt(`${secret}\n`), pkt("NAK\n")]);
    try {
      await readBaseTree(bytes, HEAD_OID);
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SyncError);
      const message = (error as SyncError).message;
      expect(message).not.toContain("token");
      expect(message).not.toContain("example.invalid");
      expect(message).not.toContain("permission denied");
    }
  });
});

/** Second boundary id for the "too many shallow lines" case. */
const OID_SHALLOW_SECOND = "d".repeat(40);

/* ------------------------------------------------------------------ */
/* Real Git end-to-end                                                */
/* ------------------------------------------------------------------ */

interface Git {
  init(cwd: string, args: readonly string[]): void;
  run(cwd: string, args: readonly string[], input?: Uint8Array): SpawnResult;
  out(cwd: string, args: readonly string[]): string;
}

/**
 * End-to-end against the real `git upload-pack`, which is the only way to know
 * that the framing this module accepts is the framing Git actually emits. The
 * repository is a throwaway bare repo under the OS temp directory, populated
 * through a temporary work tree; nothing outside it is touched and no remote is
 * contacted.
 */
describe("real git upload-pack", () => {
  it("verifies the advertisement and reads the pinned parent's tree", async () => {
    const { spawnSync } = await loadBuiltin<ChildProcessModule>("child_process");
    const fs = await loadBuiltin<FsModule>("fs/promises");
    const os = await loadBuiltin<OsModule>("os");
    const path = await loadBuiltin<PathModule>("path");

    const probe = spawnSync("git", ["--version"], {});
    if (probe.status !== 0) {
      // A machine without Git cannot run this layer; the byte mocks above still
      // cover the contract. Fail loudly rather than pretend it passed silently.
      throw new Error("git is required for the end-to-end upload-pack test but was not found on PATH");
    }

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ugs-git-base-"));
    const bare = path.join(root, "remote.git");
    const work = path.join(root, "work");
    // Author/committer identity and "no prompting, no signing, no user config"
    // are passed as `-c` flags on every command rather than through `process.env`,
    // so this file needs neither @types/node nor a mutated global environment.
    const config = [
      "-c", "user.name=Test",
      "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgsign=false",
      "-c", "init.defaultBranch=main",
      "-c", "protocol.file.allow=always",
    ];
    const git: Git = {
      init(cwd, args) {
        const result = spawnSync("git", [...config, ...args], { cwd });
        if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${decoder.decode(result.stderr)}`);
      },
      run(cwd, args, input) {
        return spawnSync("git", [...config, ...args], { cwd, input, maxBuffer: 8 * 1024 * 1024 });
      },
      out(cwd, args) {
        const result = git.run(cwd, args);
        if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${decoder.decode(result.stderr)}`);
        return decoder.decode(result.stdout).trim();
      },
    };

    try {
      await fs.mkdir(work, { recursive: true });
      await fs.mkdir(bare, { recursive: true });
      git.init(root, ["init", "--quiet", "--bare", "--initial-branch=main", bare]);
      git.init(root, ["init", "--quiet", "--initial-branch=main", work]);

      // Two commits, so the pinned head has a real parent to deepen against.
      await fs.writeFile(path.join(work, "a.txt"), "hello\n");
      git.run(work, ["add", "-A"]);
      git.run(work, ["commit", "--quiet", "-m", "first"]);
      await fs.writeFile(path.join(work, "b.txt"), "tree 0000000000000000000000000000000000000000\n");
      git.run(work, ["add", "-A"]);
      git.run(work, ["commit", "--quiet", "-m", "second\n\ntree 1111111111111111111111111111111111111111"]);

      git.run(work, ["push", "--quiet", bare, "main"]);
      // Modern Git only advertises `filter` when the repository allows it.
      git.run(bare, ["config", "uploadpack.allowFilter", "true"]);

      const head = git.out(bare, ["rev-parse", "main"]);
      const tree = git.out(bare, ["rev-parse", "main^{tree}"]);
      expect(head).toMatch(/^[0-9a-f]{40}$/);
      expect(tree).toMatch(/^[0-9a-f]{40}$/);

      // 1. The real advertisement must satisfy the verifier.
      //    `--advertise-refs` emits the raw ref advertisement only; a Smart HTTP
      //    server prepends the service banner and its flush to form the response
      //    body, so this reconstructs the body the client actually receives.
      const advertised = git.run(root, ["upload-pack", "--strict", "--advertise-refs", bare]);
      expect(advertised.status).toBe(0);
      const advertisementBody = concat([pkt("# service=git-upload-pack\n"), FLUSH, advertised.stdout]);
      expect(() => verifyUploadAdvertisement(advertisementBody, BRANCH, head)).not.toThrow();

      // A different pinned commit on the same advertisement is a conflict.
      expect(() => verifyUploadAdvertisement(advertisementBody, BRANCH, PARENT_OID)).toThrow(SyncError);
      try {
        verifyUploadAdvertisement(advertisementBody, BRANCH, PARENT_OID);
      } catch (error) {
        expect((error as SyncError).code).toBe("conflict");
      }

      // 2. The real stateless-rpc reply must parse to the real tree.
      const request = buildBaseRequest(head);
      const replyBytes = git.run(root, ["upload-pack", "--strict", "--stateless-rpc", bare], request);
      expect(replyBytes.status).toBe(0);
      expect(replyBytes.stdout.length).toBeGreaterThan(0);
      expect(replyBytes.stdout.length).toBeLessThanOrEqual(MAX_BASE_PACK_RESPONSE_BYTES);
      await expect(readBaseTree(replyBytes.stdout, head)).resolves.toBe(tree);

      // 3. The same reply must not be accepted for any other commit.
      await expect(code(readBaseTree(replyBytes.stdout, PARENT_OID))).resolves.toBe("conflict");

      // 4. `deepen 1` really bounded the pack: exactly one object came back,
      //    which is what makes this cheaper than listing history.
      const packAt = replyBytes.stdout.indexOf(0x50);
      expect(packAt).toBeGreaterThan(0);
      const view = new DataView(replyBytes.stdout.buffer, replyBytes.stdout.byteOffset + packAt);
      expect(view.getUint32(8, false)).toBe(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
