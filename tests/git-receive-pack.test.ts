import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { SyncEngine } from "../src/engine";
import type { LocalVault } from "../src/engine";
import { MAX_REQUEST_BYTES, SyncError } from "../src/model";
import type { Connection, HttpRequest, HttpResponse, Transport } from "../src/model";
import { buildReceiveRequest, parseReceiveAdvertisement, parseReceiveResult } from "../src/providers/git-receive-pack";
import { encodeBase64, sha1Hex } from "../src/providers/support";
import { createSyncRepository } from "../src/repository";
import { bindingKeys, ObsidianState } from "../src/storage";

/**
 * The plugin has no `@types/node`: it targets an Obsidian WebView, where these
 * modules do not exist. This suite needs them only to drive a local Git binary,
 * so it declares exactly the surface it uses instead of adding a dependency.
 */
interface NodeRuntime {
  readonly spawnSync: (command: string, args: string[], options: {
    readonly env?: Record<string, string | undefined>;
    readonly input?: Uint8Array;
    readonly maxBuffer?: number;
  }) => { readonly status: number | null; readonly stdout?: Uint8Array; readonly stderr?: Uint8Array };
  readonly mkdtempSync: (prefix: string) => string;
  readonly rmSync: (path: string, options: { recursive: boolean; force: boolean }) => void;
  readonly writeFileSync: (path: string, text: string, encoding: string) => void;
  readonly chmodSync: (path: string, mode: number) => void;
  readonly tmpdir: () => string;
  readonly join: (...parts: string[]) => string;
}

// @ts-expect-error -- no @types/node in this project; the surface is declared above.
const { spawnSync } = (await import("node:child_process")) as NodeRuntime;
// @ts-expect-error -- see above.
const { chmodSync, mkdtempSync, rmSync, writeFileSync } = (await import("node:fs")) as NodeRuntime;
// @ts-expect-error -- see above.
const { tmpdir } = (await import("node:os")) as NodeRuntime;
// @ts-expect-error -- see above.
const { join } = (await import("node:path")) as NodeRuntime;

declare const process: { readonly env: Record<string, string | undefined> };

/**
 * Two layers of coverage:
 *  1. hand-built byte fixtures pinning exact pkt-line framing, including shapes
 *     real Git writes that a naive parser would accept or reject wrongly.
 *  2. a real-Git fixture: a throwaway bare repository whose advertisement comes
 *     from `git http-backend` (the component Smart HTTP uses, and the only one
 *     that emits the `# service=` banner) and whose report comes from
 *     `git receive-pack --stateless-rpc`. No network, no daemon, no socket.
 */

const REF = "refs/heads/main";
/** Hex letters are meaningful here: digits cannot test case canonicalisation. */
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const OTHER = "c".repeat(40);
const ZERO = "0".repeat(40);
const CAPS = "report-status report-status-v2 delete-refs side-band-64k quiet atomic ofs-delta object-format=sha1 agent=git/2.43.0";
const FLUSH = new TextEncoder().encode("0000");
const decoder = new TextDecoder();

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function bytes(...parts: Array<string | Uint8Array>): Uint8Array {
  const chunks = parts.map((part) => (typeof part === "string" ? utf8(part) : part));
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function pkt(payload: string | Uint8Array): Uint8Array {
  const body = typeof payload === "string" ? utf8(payload) : payload;
  return bytes((body.length + 4).toString(16).padStart(4, "0"), body);
}

/** A well-formed v0 advertisement: first line NUL-separated, LF-terminated. */
function advertisement(lines: Array<[string, string]>, caps = CAPS): Uint8Array {
  const parts: Uint8Array[] = [pkt("# service=git-receive-pack\n"), FLUSH];
  lines.forEach(([oid, ref], index) => {
    parts.push(pkt(index === 0 ? `${oid} ${ref}\u0000${caps}\n` : `${oid} ${ref}\n`));
  });
  parts.push(FLUSH);
  return bytes(...parts);
}

/** A `report-status` v1 body: unpack line, one ref status, then the trailer. */
function report(unpack: string, status: string, trailer: Uint8Array = FLUSH): Uint8Array {
  return bytes(pkt(unpack), pkt(status), trailer);
}

function binaryFromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index += 1) out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return out;
}

/** Minimal structurally valid pack v2: header, zero objects, SHA-1 trailer. */
function emptyPack(): Uint8Array {
  const header = bytes("PACK", new Uint8Array([0, 0, 0, 2, 0, 0, 0, 0]));
  return bytes(header, binaryFromHex(sha1Hex(header)));
}

/** Every rejection is identified by its case, so a failure names what broke. */
function rejection(label: string, run: () => unknown, expected: string, forbidden: string[] = []): SyncError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(SyncError);
  const sync = caught as SyncError;
  expect(sync.code, label).toBe(expected);
  for (const text of forbidden) expect(sync.message, label).not.toContain(text);
  return sync;
}

// ---------------------------------------------------------------------------
// Advertisement
// ---------------------------------------------------------------------------

describe("receive advertisement", () => {
  it("accepts a real v0 body while the branch still points at the expected commit", () => {
    expect(() => parseReceiveAdvertisement(advertisement([[OLD, REF]]), REF, OLD)).not.toThrow();
    const multi = advertisement([[OLD, "refs/heads/feature"], [OLD, REF], [OLD, "refs/tags/v1"]]);
    expect(() => parseReceiveAdvertisement(multi, REF, OLD)).not.toThrow();
  });

  it("requires the exact service banner and its flush before any ref line", () => {
    const good = advertisement([[OLD, REF]]);
    rejection("no banner", () => parseReceiveAdvertisement(good.subarray(4), REF, OLD), "protocol");
    const wrongService = good.slice();
    wrongService.set(utf8("# service=git-upload-pack\n"), 4);
    rejection("upload-pack banner", () => parseReceiveAdvertisement(wrongService, REF, OLD), "protocol");
    rejection("banner without flush", () => parseReceiveAdvertisement(bytes(pkt("# service=git-receive-pack\n"),
      pkt(`${OLD} ${REF}\u0000${CAPS}\n`), FLUSH), REF, OLD), "protocol");
    rejection("body starts with flush", () => parseReceiveAdvertisement(bytes(FLUSH,
      pkt(`${OLD} ${REF}\u0000${CAPS}\n`), FLUSH), REF, OLD), "protocol");
    // The banner is byte-identical in v0: a CRLF variant is a different service.
    rejection("CRLF banner", () => parseReceiveAdvertisement(bytes(pkt("# service=git-receive-pack\r\n"), FLUSH,
      pkt(`${OLD} ${REF}\u0000${CAPS}\n`), FLUSH), REF, OLD), "protocol");
  });

  it("reports a missing branch as not-found and a duplicate target as protocol", () => {
    rejection("no refs", () => parseReceiveAdvertisement(bytes(pkt("# service=git-receive-pack\n"), FLUSH, FLUSH), REF, OLD), "not-found");
    rejection("other branch", () => parseReceiveAdvertisement(advertisement([[OLD, "refs/heads/release"]]), REF, OLD), "not-found");
    rejection("duplicate", () => parseReceiveAdvertisement(advertisement([[OLD, REF], [OTHER, REF]]), REF, OLD), "protocol");
  });

  it("classifies a moved branch as a conflict, never as a force opportunity", () => {
    rejection("moved", () => parseReceiveAdvertisement(advertisement([[NEW, REF]]), REF, OLD), "conflict");
  });

  it("reads an empty repository's zero-OID capabilities sentinel as not-found", () => {
    // Real Git's only ref line for a ref-less repo is this sentinel.
    const empty = bytes(pkt("# service=git-receive-pack\n"), FLUSH, pkt(`${ZERO} capabilities^{}\u0000${CAPS}\n`), FLUSH);
    rejection("empty repo", () => parseReceiveAdvertisement(empty, REF, OLD), "not-found");
    rejection("zero oid on a ref", () => parseReceiveAdvertisement(advertisement([[ZERO, REF]]), REF, OLD), "protocol");
    rejection("sentinel after a real ref", () => parseReceiveAdvertisement(
      advertisement([[OLD, "refs/heads/feature"], [ZERO, "capabilities^{}"]]), REF, OLD), "protocol");
  });

  it("rejects unsupported object formats and malformed object names", () => {
    rejection("sha256 capability", () => parseReceiveAdvertisement(
      advertisement([[OLD, REF]], "report-status object-format=sha256"), REF, OLD), "protocol");
    rejection("sha256 ref line", () => parseReceiveAdvertisement(bytes(pkt("# service=git-receive-pack\n"), FLUSH,
      pkt(`${"d".repeat(64)} ${REF}\u0000${CAPS}\n`), FLUSH), REF, OLD), "protocol");
    for (const oid of ["A".repeat(40), "a".repeat(39), "a".repeat(41), `${"a".repeat(39)}g`, `x${"a".repeat(39)}`]) {
      rejection(`oid ${oid.length}/${oid.slice(0, 2)}`, () => parseReceiveAdvertisement(
        advertisement([[oid, REF]]), REF, OLD), "protocol");
    }
  });

  it("fails closed without report-status instead of assuming it may push", () => {
    rejection("no report-status", () => parseReceiveAdvertisement(
      advertisement([[OLD, REF]], "delete-refs side-band-64k quiet object-format=sha1"), REF, OLD), "protocol");
    rejection("empty capability list", () => parseReceiveAdvertisement(advertisement([[OLD, REF]], ""), REF, OLD), "protocol");
  });

  it("rejects extraneous framing: trailing bytes, missing flush, truncation, bad lengths", () => {
    const good = advertisement([[OLD, REF]]);
    rejection("trailing flush", () => parseReceiveAdvertisement(bytes(good, FLUSH), REF, OLD), "protocol");
    rejection("trailing text", () => parseReceiveAdvertisement(bytes(good, "junk"), REF, OLD), "protocol");
    rejection("missing flush", () => parseReceiveAdvertisement(good.subarray(0, good.length - 4), REF, OLD), "protocol");
    rejection("truncated", () => parseReceiveAdvertisement(good.subarray(0, good.length - 1), REF, OLD), "protocol");
    rejection("bad hex header", () => parseReceiveAdvertisement(utf8("zzzz"), REF, OLD), "protocol");
    rejection("empty body", () => parseReceiveAdvertisement(new Uint8Array(0), REF, OLD), "protocol");
    for (const reserved of ["0001", "0002", "0003", "ffff"]) {
      rejection(`trailer ${reserved}`, () => parseReceiveAdvertisement(bytes(pkt("# service=git-receive-pack\n"), FLUSH,
        pkt(`${OLD} ${REF}\u0000${CAPS}\n`), utf8(reserved)), REF, OLD), "protocol");
    }
  });

  it("rejects capabilities on a non-first line, a missing NUL, or an extra NUL", () => {
    rejection("caps on second line", () => parseReceiveAdvertisement(bytes(pkt("# service=git-receive-pack\n"), FLUSH,
      pkt(`${OLD} ${REF}\u0000${CAPS}\n`), pkt(`${OLD} refs/heads/other\u0000report-status\n`), FLUSH), REF, OLD), "protocol");
    rejection("no NUL", () => parseReceiveAdvertisement(bytes(pkt("# service=git-receive-pack\n"), FLUSH,
      pkt(`${OLD} ${REF}\n`), FLUSH), REF, OLD), "protocol");
    rejection("extra NUL", () => parseReceiveAdvertisement(bytes(pkt("# service=git-receive-pack\n"), FLUSH,
      pkt(`${OLD} ${REF}\u0000report-status\u0000x\n`), FLUSH), REF, OLD), "protocol");
  });

  it("refuses a ref outside refs/heads or an injected name", () => {
    const good = advertisement([[OLD, REF]]);
    for (const bad of ["refs/tags/v1", "main", "refs/heads/main\n0000", "refs/heads/a b", "refs/heads/-x", "",
      "refs/heads/", "refs/heads/x/../y", "refs/heads/x.lock", "refs/heads/x\u0000y", "refs/heads/.hidden/x"]) {
      rejection(`ref ${JSON.stringify(bad)}`, () => parseReceiveAdvertisement(good, bad, OLD), "config");
    }
  });

  it("refuses a baseline it could not have produced: non-canonical, zero, or absent", () => {
    const good = advertisement([[OLD, REF]]);
    for (const bad of [ZERO, "A".repeat(40), "a".repeat(39), "", "g".repeat(40)]) {
      rejection(`baseline ${JSON.stringify(bad.slice(0, 6))}`, () => parseReceiveAdvertisement(good, REF, bad), "config");
    }
    rejection("baseline moved", () => parseReceiveAdvertisement(good, REF, NEW), "conflict");
  });
});

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

describe("receive request", () => {
  it("emits exactly one pkt-line command, a flush, then the pack bytes", () => {
    const pack = emptyPack();
    const request = buildReceiveRequest(REF, OLD, NEW, pack);
    const body = `${OLD} ${NEW} ${REF}\u0000 report-status\n`;
    expect(decoder.decode(request.subarray(0, 4))).toBe((body.length + 4).toString(16).padStart(4, "0"));
    expect(decoder.decode(request.subarray(4, 4 + body.length))).toBe(body);
    expect(decoder.decode(request.subarray(4 + body.length, 8 + body.length))).toBe("0000");
    expect(request.subarray(8 + body.length)).toEqual(pack);
    expect(request.length).toBe(8 + body.length + pack.length);

    const text = decoder.decode(request);
    expect(text.match(/refs\/heads\//g)).toHaveLength(1);
    expect(text.match(/\n/g)).toHaveLength(1);
    expect(text).not.toContain(`+${REF}`);
    expect(text).not.toContain(ZERO);
  });

  it("requests report-status v1 only: no side-band, delta, atomic, quiet or v2", () => {
    const request = buildReceiveRequest(REF, OLD, NEW, emptyPack());
    const command = decoder.decode(request.subarray(4, Number.parseInt(decoder.decode(request.subarray(0, 4)), 16)));
    expect(command.slice(command.indexOf("\u0000") + 1).trim()).toBe("report-status");
    expect(command.endsWith("\n")).toBe(true);
  });

  it("refuses create, delete, no-op and any non-canonical object id", () => {
    const pack = emptyPack();
    for (const [old, next] of [[ZERO, NEW], [OLD, ZERO], [OLD, OLD], [OLD, "A".repeat(40)]]) {
      rejection(`old ${(old as string).slice(0, 4)} new ${(next as string).slice(0, 4)}`,
        () => buildReceiveRequest(REF, old as string, next as string, pack), "config");
    }
    for (const bad of ["A".repeat(40), "a".repeat(39), "a".repeat(41), "", "g".repeat(40), ` ${OLD}`]) {
      rejection(`old ${JSON.stringify(bad.slice(0, 4))}`, () => buildReceiveRequest(REF, bad, NEW, pack), "config");
      rejection(`new ${JSON.stringify(bad.slice(0, 4))}`, () => buildReceiveRequest(REF, OLD, bad, pack), "config");
    }
  });

  it("cannot be made to emit a second command or a malformed line through the ref", () => {
    const pack = emptyPack();
    const injects = [`${REF}\u00000000`, `${REF}\n0000`, `${REF} ${NEW}`, `${REF}\u0000`, "refs/heads/a\u0000b",
      "refs/heads/x\r\n", "refs/tags/main", "refs/heads/main~1", "refs/heads/main:evil", "refs/heads/main^",
      "refs/heads/main\\x", "refs/heads/main?x", "refs/heads/main*", "refs/heads/main[", "refs/heads/main@{0}",
      "refs/heads//main", "refs/heads/main/", "refs/heads/.hidden/x", "refs/heads/main.", "refs/heads/a//b"];
    for (const injected of injects) {
      const error = rejection(`ref ${JSON.stringify(injected)}`, () => buildReceiveRequest(injected, OLD, NEW, pack), "config");
      expect(error.message).not.toContain("0000");
    }
  });

  it("rejects a pack that is not a complete PACK v2/v3 stream with a matching trailer", () => {
    const pack = emptyPack();
    rejection("truncated", () => buildReceiveRequest(REF, OLD, NEW, pack.subarray(0, pack.length - 1)), "config");
    rejection("bad magic", () => buildReceiveRequest(REF, OLD, NEW, bytes("XXXX", pack.subarray(4))), "config");
    const badSum = pack.slice();
    badSum[pack.length - 1] = (badSum[pack.length - 1] as number) ^ 0xff;
    rejection("bad checksum", () => buildReceiveRequest(REF, OLD, NEW, badSum), "config");
    rejection("bad version", () => buildReceiveRequest(REF, OLD, NEW,
      bytes("PACK", new Uint8Array([0, 0, 0, 9]), pack.subarray(8))), "config");
    rejection("empty pack", () => buildReceiveRequest(REF, OLD, NEW, new Uint8Array(0)), "config");
  });

  it("bounds the whole request body with the shared model limit", () => {
    const pack = emptyPack();
    const overhead = buildReceiveRequest(REF, OLD, NEW, pack).length - pack.length;
    const atLimit = growPack(pack, MAX_REQUEST_BYTES - overhead);
    expect(buildReceiveRequest(REF, OLD, NEW, atLimit).length).toBe(MAX_REQUEST_BYTES);
    const error = rejection("over limit", () => buildReceiveRequest(REF, OLD, NEW, growPack(pack, MAX_REQUEST_BYTES - overhead + 1)), "limit");
    expect(error.message).toContain(String(MAX_REQUEST_BYTES));
  });
});

/** Pads a valid pack before its trailer and recomputes the trailer hash. */
function growPack(seed: Uint8Array, size: number): Uint8Array {
  const body = new Uint8Array(size);
  body.set(seed);
  body.set(binaryFromHex(sha1Hex(body.subarray(0, size - 20))), size - 20);
  return body;
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

describe("receive result", () => {
  it("accepts the exact real-Git success report, with or without trailing LF", () => {
    expect(() => parseReceiveResult(report("unpack ok\n", `ok ${REF}\n`), REF)).not.toThrow();
    expect(() => parseReceiveResult(report("unpack ok", `ok ${REF}`), REF)).not.toThrow();
    expect(() => parseReceiveResult(report("unpack ok\n", `ok ${REF}`), REF)).not.toThrow();
    expect(() => parseReceiveResult(report("unpack ok", `ok ${REF}\n`), REF)).not.toThrow();
    rejection("missing terminal flush", () => parseReceiveResult(bytes(pkt("unpack ok\n"), pkt(`ok ${REF}\n`)), REF), "unknown-write");
  });

  it("accepts CRLF status lines, which some proxies rewrite", () => {
    expect(() => parseReceiveResult(report("unpack ok\r\n", `ok ${REF}\r\n`), REF)).not.toThrow();
  });

  it("turns a successful unpack plus ng into a refusal, never success", () => {
    const forbidden = ["incorrect old value provided", "non-fast-forward", "hook declined", "hidden detail", "secret"];
    for (const reason of ["incorrect old value provided", "failed to update ref", "stale info", "cannot lock ref",
      "non-fast-forward", "not a fast forward", "fetch first"]) {
      rejection(`conflict via ${reason}`, () => parseReceiveResult(report("unpack ok\n", `ng ${REF} ${reason}\n`), REF),
        "conflict", forbidden);
    }
    for (const reason of ["pre-receive hook declined", "protected branch hook declined", "hidden detail", "secret", ""]) {
      rejection(`denied via ${reason || "no reason"}`, () => parseReceiveResult(report("unpack ok\n", `ng ${REF} ${reason}\n`), REF),
        "permission", forbidden);
    }
    rejection("ng without reason", () => parseReceiveResult(report("unpack ok\n", `ng ${REF}`), REF), "permission");
  });

  it("treats an explicit unpack failure plus ng as a definite rejection", () => {
    const error = rejection("unpack failed", () => parseReceiveResult(
      report("unpack unpack-objects abnormal exit\n", `ng ${REF} unpacker error\n`), REF), "limit");
    expect(error.message).not.toContain("unpack-objects");
    expect(error.message).toContain("目标分支未写入");
  });

  it("never accepts a bare, truncated or contradictory payload", () => {
    const cases: Array<[string, Uint8Array]> = [
      ["status for another ref", report("unpack ok\n", `ok refs/heads/other\n`)],
      ["ng for another ref", report("unpack ok\n", `ng refs/heads/other incorrect old value\n`)],
      ["ok with extra field", report("unpack ok\n", `ok ${REF} extra\n`)],
      ["missing unpack keyword", report("ok\n", `ok ${REF}\n`)],
      ["unpack with no detail", report("unpack\n", `ok ${REF}\n`)],
      ["unpack with blank detail", report("unpack \n", `ok ${REF}\n`)],
      ["upper-case ok", report("unpack ok\n", `OK ${REF}\n`)],
      ["unpack failed but ok", report("unpack index-pack failed\n", `ok ${REF}\n`)],
      ["two unpack lines", report("unpack ok\n", "unpack ok\n")],
      ["double flush", report("unpack ok\n", `ok ${REF}\n`, bytes(FLUSH, FLUSH))],
      ["trailing text", report("unpack ok\n", `ok ${REF}\n`, utf8("junk"))],
      ["reserved packet", report("unpack ok\n", `ok ${REF}\n`, utf8("0001"))],
      ["three status lines", bytes(pkt("unpack ok\n"), pkt(`ok ${REF}\n`), pkt(`ok ${REF}\n`), FLUSH)],
      ["flush as a line", bytes(pkt("unpack ok\n"), pkt("0000\n"), FLUSH)],
      ["swapped lines", bytes(pkt(`ok ${REF}\n`), pkt("unpack ok\n"), FLUSH)],
      ["only unpack", bytes(pkt("unpack ok\n"), FLUSH)],
      ["only status", bytes(pkt(`ok ${REF}\n`), FLUSH)],
      ["only flush", bytes(FLUSH)],
      ["empty body", new Uint8Array(0)],
      ["short body", utf8("ok")],
      ["side-band byte", bytes(pkt("unpack ok\n"), pkt(`ok ${REF}\n`), utf8("\u0001"), FLUSH)],
      ["ERR packet", bytes(pkt("ERR something went wrong\n"), FLUSH)],
      ["NUL inside a line", bytes(pkt("unpack ok\u0000x\n"), pkt(`ok ${REF}\n`), FLUSH)],
    ];
    for (const [label, payload] of cases) rejection(label, () => parseReceiveResult(payload, REF), "unknown-write");
  });

  it("drops server text from every message it can produce", () => {
    for (const payload of [report("unpack ok\n", `ng ${REF} secret-reason\n`), report("unpack secret\n", `ng ${REF} other\n`)]) {
      let message = "";
      try {
        parseReceiveResult(payload, REF);
      } catch (error) {
        message = (error as SyncError).message;
      }
      expect(message).not.toContain("secret");
      expect(message).not.toContain("other");
      expect(message.length).toBeGreaterThan(0);
    }
  });

  it("bounds the response and refuses a ref it could not have pushed", () => {
    rejection("oversized", () => parseReceiveResult(new Uint8Array(12 * 1024 * 1024 + 1), REF), "unknown-write");
    // A report naming another branch cannot confirm our ref, so it stays ambiguous.
    rejection("report for another branch", () => parseReceiveResult(report("unpack ok\n", `ok ${REF}\n`), "refs/heads/other"), "unknown-write");
    rejection("non-branch ref", () => parseReceiveResult(report("unpack ok\n", `ng ${REF}\n`), "refs/tags/main"), "config");
  });
});

// ---------------------------------------------------------------------------
// Real Git fixture
// ---------------------------------------------------------------------------

interface GitResult {
  readonly status: number | null;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}

/**
 * A throwaway bare repository with its own config, hooks and identity, so no
 * fixture can read or write anything outside this directory.
 */
class Fixture {
  readonly root: string;
  readonly bare: string;
  readonly hooks: string;
  readonly env: Record<string, string | undefined>;

  constructor() {
    this.root = mkdtempSync(join(tmpdir(), "gitless-receive-"));
    this.bare = join(this.root, "remote.git");
    this.hooks = join(this.bare, "hooks");
    this.env = {
      PATH: process.env.PATH,
      HOME: this.root,
      USERPROFILE: this.root,
      XDG_CONFIG_HOME: join(this.root, "xdg"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(this.root, "gitconfig"),
      GIT_CONFIG_SYSTEM: join(this.root, "no-system-gitconfig"),
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
    };
    this.git(["init", "--quiet", "--bare", "--initial-branch=main", this.bare]);
    // Smart HTTP refuses receive-pack service unless the repository opts in.
    this.git(["-C", this.bare, "config", "http.receivepack", "true"]);
  }

  destroy(): void {
    rmSync(this.root, { recursive: true, force: true });
  }

  run(args: string[], stdin?: Uint8Array, extraEnv?: Record<string, string | undefined>): GitResult {
    const result = spawnSync("git", args.map((arg) => (arg === "@repo" ? this.bare : arg)), {
      env: extraEnv ? { ...this.env, ...extraEnv } : this.env,
      input: stdin,
      maxBuffer: MAX_REQUEST_BYTES * 2,
    });
    return {
      status: result.status,
      stdout: result.stdout ? new Uint8Array(result.stdout) : new Uint8Array(0),
      stderr: result.stderr ? decoder.decode(result.stderr) : "",
    };
  }

  git(args: string[], stdin?: Uint8Array, extraEnv?: Record<string, string | undefined>): Uint8Array {
    const result = this.run(args, stdin, extraEnv);
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout;
  }

  /** Objects go straight into the bare store; no working tree is needed. */
  hashObject(content: string): string {
    return decoder.decode(this.git(["-C", "@repo", "hash-object", "-w", "--stdin"], utf8(content))).trim();
  }

  tree(files: Record<string, string>): string {
    const listing = Object.entries(files)
      .map(([path, content]) => `100644 blob ${this.hashObject(content)}\t${path}\n`)
      .join("");
    return decoder.decode(this.git(["-C", "@repo", "mktree"], utf8(listing))).trim();
  }

  commit(files: Record<string, string>, parent?: string, label = "fixture"): string {
    return this.commitTree(this.tree(files), parent, label);
  }

  commitTree(tree: string, parent?: string, label = "fixture"): string {
    const args = ["-C", "@repo", "commit-tree", tree];
    if (parent) args.push("-p", parent);
    args.push("-m", label);
    return decoder.decode(this.git(args)).trim();
  }

  setHead(oid: string, ref = REF): void {
    this.git(["-C", "@repo", "update-ref", ref, oid]);
  }

  head(ref = REF): string {
    return decoder.decode(this.git(["-C", "@repo", "rev-parse", "--verify", ref])).trim();
  }

  /** Git's actual Smart HTTP CGI, without a socket or a network request. */
  http(service: "git-upload-pack" | "git-receive-pack", body?: Uint8Array): HttpResponse {
    const raw = this.git(["http-backend"], body, {
      GIT_PROJECT_ROOT: this.root,
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: body ? "POST" : "GET",
      PATH_INFO: `/remote.git/${body ? service : "info/refs"}`,
      QUERY_STRING: body ? "" : `service=${service}`,
      ...(body && { CONTENT_LENGTH: String(body.byteLength), CONTENT_TYPE: `application/x-${service}-request` }),
    });
    const separator = findBytes(raw, utf8("\r\n\r\n"));
    if (separator < 0) throw new Error("http-backend response had no header terminator");
    const headers: Record<string, string> = {};
    let status = 200;
    for (const line of decoder.decode(raw.subarray(0, separator)).split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon < 1) throw new Error("Invalid CGI response header");
      const name = line.slice(0, colon).toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (name === "status") status = Number(value.slice(0, 3));
      else headers[name] = value;
    }
    return { status, headers, bytes: raw.subarray(separator + 4) };
  }

  advertise(): Uint8Array { return this.http("git-receive-pack").bytes; }

  /** A pack with only the objects reachable from `tip` but not from `base`. */
  packFor(tip: string, base?: string): Uint8Array {
    const args = ["-C", "@repo", "rev-list", "--objects", "--no-object-names", tip];
    if (base) args.push("--not", base);
    const listed = decoder.decode(this.git(args));
    return this.git(["-C", "@repo", "pack-objects", "--stdout", "--revs"], utf8(listed));
  }

  /** The exact bytes a stateless `POST /git-receive-pack` request reaches. */
  receive(request: Uint8Array): GitResult {
    return this.run(["-C", "@repo", "receive-pack", "--stateless-rpc", this.bare], request);
  }

  hook(name: string, script: string): void {
    const path = join(this.hooks, name);
    writeFileSync(path, script, "utf8");
    try {
      chmodSync(path, 0o755);
    } catch {
      // Windows keeps no executable bit; Git for Windows runs the shell shim anyway.
    }
    this.git(["-C", "@repo", "config", "core.hooksPath", this.hooks]);
  }
}

function findBytes(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let index = 0; index + needle.length <= haystack.length; index += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[index + offset] !== needle[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

const GIT = (() => {
  const probe = spawnSync("git", ["--version"], { env: { PATH: process.env.PATH } });
  return probe.status === 0;
})();

describe.skipIf(!GIT)("receive-pack against a real Git fixture", () => {
  it("round-trips one conditional fast-forward end to end", () => {
    const fixture = new Fixture();
    try {
      const seed = fixture.commit({ "file.txt": "seed\n" });
      fixture.setHead(seed);
      const next = fixture.commit({ "file.txt": "next\n" }, seed, "next");

      const advertised = fixture.advertise();
      expect(decoder.decode(advertised.subarray(0, 4))).toBe("001f");
      expect(() => parseReceiveAdvertisement(advertised, REF, seed)).not.toThrow();
      rejection("stale baseline", () => parseReceiveAdvertisement(advertised, REF, next), "conflict");

      const request = buildReceiveRequest(REF, seed, next, fixture.packFor(next, seed));
      const response = fixture.receive(request);
      expect(response.status).toBe(0);
      expect(decoder.decode(response.stdout)).toContain("unpack ok");
      expect(() => parseReceiveResult(response.stdout, REF)).not.toThrow();
      expect(fixture.head()).toBe(next);
    } finally {
      fixture.destroy();
    }
  });

  it("rejects a competing update made after the advertisement, even to a descendant", () => {
    const fixture = new Fixture();
    try {
      const seed = fixture.commit({ "file.txt": "seed\n" });
      fixture.setHead(seed);
      // Our commit and pack are prepared against the advertised head.
      const ours = fixture.commit({ "file.txt": "ours\n" }, seed, "ours");
      const pack = fixture.packFor(ours, seed);
      expect(() => parseReceiveAdvertisement(fixture.advertise(), REF, seed)).not.toThrow();

      // A competing writer advances the branch to its own commit, which is a
      // descendant of `seed`; a force push would silently overwrite it.
      const theirs = fixture.commit({ "file.txt": "theirs\n" }, seed, "theirs");
      fixture.setHead(theirs);
      expect(fixture.head()).toBe(theirs);

      // The stale advertisement is detectably wrong before anything is sent.
      rejection("stale ad", () => parseReceiveAdvertisement(fixture.advertise(), REF, seed), "conflict");

      // Sent anyway, the old-OID precondition makes the server refuse, and the
      // reply is classified as a conflict rather than a success.
      const response = fixture.receive(buildReceiveRequest(REF, seed, ours, pack));
      expect(response.status).toBe(0);
      const text = decoder.decode(response.stdout);
      expect(text).toContain("unpack ok");
      expect(text).toContain(`ng ${REF}`);
      expect(text).not.toContain(`ok ${REF}`);
      rejection("stale push", () => parseReceiveResult(response.stdout, REF), "conflict");
      expect(fixture.head()).toBe(theirs);

      // The remedy is a fresh baseline, never a force push.
      expect(() => parseReceiveAdvertisement(fixture.advertise(), REF, theirs)).not.toThrow();
    } finally {
      fixture.destroy();
    }
  });

  it("reports a server-enforced non-fast-forward as a conflict", () => {
    const fixture = new Fixture();
    try {
      const root = fixture.commit({ "file.txt": "seed\n" });
      // Two siblings of `root`: neither is an ancestor of the other.
      const current = fixture.commit({ "file.txt": "current\n" }, root, "current");
      const sibling = fixture.commit({ "file.txt": "sibling\n" }, root, "sibling");
      fixture.setHead(current);
      fixture.git(["-C", "@repo", "config", "receive.denyNonFastForwards", "true"]);

      const response = fixture.receive(buildReceiveRequest(REF, current, sibling, fixture.packFor(sibling, current)));
      expect(response.status).toBe(0);
      expect(decoder.decode(response.stdout)).toContain("non-fast-forward");
      rejection("deny non-ff", () => parseReceiveResult(response.stdout, REF), "conflict");
      expect(fixture.head()).toBe(current);
    } finally {
      fixture.destroy();
    }
  });

  it("classifies a pre-receive decline as a denial without echoing its text", () => {
    const fixture = new Fixture();
    try {
      const seed = fixture.commit({ "file.txt": "seed\n" });
      fixture.setHead(seed);
      const next = fixture.commit({ "file.txt": "next\n" }, seed, "next");
      fixture.hook("pre-receive", "#!/bin/sh\necho 'hidden detail' >&2\nexit 1\n");

      const response = fixture.receive(buildReceiveRequest(REF, seed, next, fixture.packFor(next, seed)));
      expect(response.status).toBe(0);
      expect(decoder.decode(response.stdout)).toContain("pre-receive hook declined");
      rejection("hook decline", () => parseReceiveResult(response.stdout, REF), "permission", ["hidden detail", "pre-receive", "hook"]);
      expect(fixture.head()).toBe(seed);
    } finally {
      fixture.destroy();
    }
  });

  it("treats a corrupt pack as a definite rejection with the ref untouched", () => {
    const fixture = new Fixture();
    try {
      const seed = fixture.commit({ "file.txt": "seed\n" });
      fixture.setHead(seed);
      const next = fixture.commit({ "file.txt": "next\n" }, seed, "next");
      const good = fixture.packFor(next, seed);
      const corrupt = good.subarray(0, good.length - 25);
      rejection("client refuses corrupt pack", () => buildReceiveRequest(REF, seed, next, corrupt), "config");

      // Only a hand-built request can carry a pack the client would refuse.
      const wire = bytes(pkt(`${seed} ${next} ${REF}\u0000 report-status\n`), FLUSH, corrupt);
      const response = fixture.receive(wire);
      expect(response.status).toBe(0);
      rejection("unpack failure", () => parseReceiveResult(response.stdout, REF), "limit");
      expect(fixture.head()).toBe(seed);
    } finally {
      fixture.destroy();
    }
  });

  it("reads a real empty repository as not-found rather than a create", () => {
    const fixture = new Fixture();
    try {
      const advertised = fixture.advertise();
      expect(decoder.decode(advertised)).toContain("capabilities^{}");
      rejection("empty repo", () => parseReceiveAdvertisement(advertised, REF, OLD), "not-found");
    } finally {
      fixture.destroy();
    }
  });

  it("pushes only the target branch and leaves other refs untouched", () => {
    const fixture = new Fixture();
    try {
      const seed = fixture.commit({ "file.txt": "seed\n" });
      const next = fixture.commit({ "file.txt": "next\n" }, seed, "next");
      fixture.setHead(seed);
      fixture.setHead(seed, "refs/heads/keep");

      const response = fixture.receive(buildReceiveRequest(REF, seed, next, fixture.packFor(next, seed)));
      expect(() => parseReceiveResult(response.stdout, REF)).not.toThrow();
      expect(fixture.head()).toBe(next);
      expect(fixture.head("refs/heads/keep")).toBe(seed);
    } finally {
      fixture.destroy();
    }
  });
});

const gitlab: Connection = { provider: "gitlab", baseUrl: "https://git.example.test/lab", repository: "team/remote",
  branch: "main", prefix: "vault", clientId: "PublicFixtureClient", access: "write" };
const fixtureToken = "fake-device-bearer";
const project = "/lab/api/v4/projects/42";
const gitRoute = "/lab/team/remote.git/";

/** REST responses are projections of the same bare repo that processes the real Git exchanges. */
class GitLabFixture implements Transport {
  readonly routes: string[] = [];
  pushes = 0;
  loseReply = false;
  beforeReceive?: () => Promise<void>;

  constructor(private readonly fixture: Fixture) {}

  async send(request: HttpRequest): Promise<HttpResponse> {
    const url = new URL(request.url);
    if (url.origin !== "https://git.example.test") throw new Error("unbound origin");
    const path = url.pathname;
    this.routes.push(path);
    const json = (value: unknown, status = 200) => ({ status, headers: { "content-type": "application/json", "x-next-page": "" },
      bytes: utf8(JSON.stringify(value)) });
    if (path.startsWith(gitRoute)) {
      expect(request.headers?.authorization).toBe(`Basic ${encodeBase64(utf8(`oauth2:${fixtureToken}`))}`);
      const service = path.endsWith("/info/refs") ? url.searchParams.get("service") : path.slice(gitRoute.length);
      if (service !== "git-upload-pack" && service !== "git-receive-pack") throw new Error("unrecognized Git service");
      if (request.method === "GET") return this.fixture.http(service);
      if (request.method !== "POST" || !request.binaryBody || request.body !== undefined) throw new Error("not a binary POST");
      if (service === "git-receive-pack") {
        this.pushes++;
        await this.beforeReceive?.();
      }
      const reply = this.fixture.http(service, request.binaryBody);
      if (service === "git-receive-pack" && this.loseReply) throw new Error("model a successful write with a lost reply");
      return reply;
    }

    expect(request.method ?? "GET").toBe("GET");
    expect(request.headers?.authorization).toBe(`Bearer ${fixtureToken}`);
    if (path === "/lab/api/v4/user") return json({ name: "同步测试", commit_email: "commit@example.invalid" });
    if (path === "/lab/api/v4/projects/team%2Fremote") return json({ id: 42, path_with_namespace: "team/remote", visibility: "private" });
    if (path === `${project}/repository/branches/main`) return json({ commit: { id: this.fixture.head() } });
    if (path.startsWith(`${project}/repository/commits/`)) {
      const oid = path.slice(`${project}/repository/commits/`.length);
      const commit = this.fixture.run(["-C", "@repo", "cat-file", "-t", oid]);
      return commit.status === 0 && decoder.decode(commit.stdout).trim() === "commit" ? json({ id: oid }) : json({}, 404);
    }
    if (path === `${project}/repository/merge_base`) {
      const [first, second] = url.searchParams.getAll("refs[]");
      if (!first || !second) throw new Error("missing pinned inputs");
      const ancestor = this.fixture.run(["-C", "@repo", "merge-base", first, second]);
      return ancestor.status === 0 ? json({ id: decoder.decode(ancestor.stdout).trim() }) : json({}, 404);
    }
    if (path === `${project}/repository/tree`) {
      const oid = url.searchParams.get("ref") ?? "";
      expect(oid).toMatch(/^[a-f0-9]{40}$/);
      expect(url.searchParams.get("recursive")).toBe("true");
      const raw = this.fixture.git(["-C", "@repo", "ls-tree", "-r", "-t", "-z", oid]);
      return json(decoder.decode(raw).split("\0").filter(Boolean).map(row => {
        const match = /^([0-7]{6}) (tree|blob|commit) ([a-f0-9]{40})\t(.+)$/.exec(row);
        if (!match) throw new Error("unexpected ls-tree record");
        return { mode: match[1], type: match[2], id: match[3], path: match[4] };
      }));
    }
    throw new Error("unexpected fixture endpoint (no REST writes or staging)");
  }
}

async function exerciseGitLab(fixture: Fixture) {
  fixture.git(["-C", "@repo", "config", "uploadpack.allowFilter", "true"]);
  // Make CAS, not an optional non-fast-forward policy, decide the stale case.
  fixture.git(["-C", "@repo", "config", "receive.denyNonFastForwards", "false"]);
  const note = fixture.hashObject("old note\n");
  const trackedMissing = fixture.hashObject("retained despite local deletion\n");
  const exec = fixture.hashObject("#!/bin/sh\nexit 0\n");
  const link = fixture.hashObject("note.md");
  const scope = decoder.decode(fixture.git(["-C", "@repo", "mktree"], utf8(
    `120000 blob ${link}\tlink.md\n100644 blob ${note}\tnote.md\n100644 blob ${trackedMissing}\tolder.md\n`))).trim();
  const tree = decoder.decode(fixture.git(["-C", "@repo", "mktree"], utf8(
    `100755 blob ${exec}\trun.sh\n040000 tree ${scope}\tvault\n`))).trim();
  const parent = fixture.commitTree(tree);
  fixture.setHead(parent);
  fixture.setHead(parent, "refs/heads/keep");

  const saved = new Map([["note.md", utf8("new note\n")], ["second.md", utf8("second note\n")]]);
  const vault: LocalVault = { configDir: ".obsidian",
    list: () => [...saved].map(([path, contents]) => ({ path, size: contents.length })),
    read: async path => saved.get(path) ?? null,
    write: async () => { throw new Error("unexpected local write"); } };
  const local = new Map<string, string>();
  const app = { vault: { configDir: ".obsidian" },
    loadLocalStorage: (name: string) => JSON.parse(local.get(name) ?? "null") as unknown,
    saveLocalStorage: (name: string, value: unknown) => { local.set(name, JSON.stringify(value)); } } as unknown as App;
  const keys = await bindingKeys(gitlab);
  const openState = () => new ObsidianState(app, gitlab, keys.state);
  await openState().save({ version: 1, repositoryId: "42", head: parent,
    anchors: [["note.md", note], ["older.md", trackedMissing]], foregroundApproval: keys.auth });
  const transport = new GitLabFixture(fixture);
  const restart = () => new SyncEngine(gitlab, createSyncRepository(gitlab, transport, async () => fixtureToken), vault, openState());
  const job = { approval: keys.auth, mayUpload: () => true };
  return { parent, tree, transport, restart, openState, job };
}

describe.skipIf(!GIT)("GitLab provider and journal with real Smart HTTP", () => {
  it("pushes two notes as one commit, preserving other objects and refusing automatic deletes", async () => {
    const fixture = new Fixture();
    try {
      const h = await exerciseGitLab(fixture);
      let persisted: string | undefined;
      h.transport.beforeReceive = async () => { persisted = (await h.openState().load()).pending?.expectedOid; };
      const { result } = await h.restart().syncForeground(h.job);
      const published = fixture.head();
      expect(result).toMatchObject({ uploaded: 2, publication: { mode: "direct", oid: published } });
      expect(published).toBe(persisted);
      expect(h.transport.pushes).toBe(1);
      expect(decoder.decode(fixture.git(["-C", "@repo", "rev-list", "--parents", "-n", "1", published])).trim())
        .toBe(`${published} ${h.parent}`);
      const diff = decoder.decode(fixture.git(["-C", "@repo", "diff-tree", "--no-commit-id", "--name-status", "-r", h.parent, published]));
      expect(diff.trim().split("\n")).toEqual(["M\tvault/note.md", "A\tvault/second.md"]);
      expect(decoder.decode(fixture.git(["-C", "@repo", "show", `${published}:vault/note.md`]))).toBe("new note\n");
      expect(decoder.decode(fixture.git(["-C", "@repo", "show", `${published}:vault/second.md`]))).toBe("second note\n");
      expect(decoder.decode(fixture.git(["-C", "@repo", "show", "-s", "--format=%an <%ae>", published])).trim())
        .toBe("同步测试 <commit@example.invalid>");
      expect(fixture.head("refs/heads/keep")).toBe(h.parent);
      expect((await h.openState().load()).pending).toBeUndefined();
      fixture.git(["-C", "@repo", "fsck", "--strict"]);
    } finally { fixture.destroy(); }
  }, 30_000);

  it("leaves the competing commit in place when the branch moves after the last advertisement", async () => {
    const fixture = new Fixture();
    try {
      const h = await exerciseGitLab(fixture);
      const competitor = fixture.commitTree(h.tree, h.parent, "competitor");
      h.transport.beforeReceive = async () => {
        expect((await h.openState().load()).pending?.parent).toBe(h.parent);
        fixture.setHead(competitor);
      };
      await expect(h.restart().syncForeground(h.job)).rejects.toMatchObject({ code: "conflict" });
      expect(h.transport.pushes).toBe(1);
      expect(fixture.head()).toBe(competitor);
      expect((await h.openState().load()).pending).toBeUndefined();
    } finally { fixture.destroy(); }
  }, 30_000);

  it("recovers the exact lost push beneath a newer head without resending", async () => {
    const fixture = new Fixture();
    try {
      const h = await exerciseGitLab(fixture);
      h.transport.loseReply = true;
      await expect(h.restart().syncForeground(h.job)).rejects.toMatchObject({ code: "unknown-write" });
      const landed = fixture.head();
      const journal = await h.openState().load();
      expect(journal.pending?.expectedOid).toBe(landed);
      expect(journal.head).toBe(h.parent);
      const tree = fixture.head(`${landed}^{tree}`);
      const successor = fixture.commitTree(tree, landed, "new remote tip");
      fixture.setHead(successor);
      const recovered = await h.restart().syncForeground(h.job);
      expect(recovered.plan.pending).toBeUndefined();
      expect(recovered.result.uploaded).toBe(0);
      expect(h.transport.pushes).toBe(1);
      expect(h.transport.routes.some(path => path.includes("ugs-sync"))).toBe(false);
      expect((await h.openState().load()).head).toBe(successor);
    } finally { fixture.destroy(); }
  }, 30_000);
});
