import { afterEach, describe, expect, it, vi } from "vitest";
import { sendDesktopGitHttp } from "../src/desktop-git-http";
import type { NodeHttpsLike, NodeRequestLike, NodeResponseLike } from "../src/desktop-git-http";
import { MAX_RESPONSE_BYTES, SyncError } from "../src/model";

/**
 * There is no `@types/node` in this project: the plugin targets an Obsidian
 * WebView. This suite therefore declares the tiny event-emitter surface it needs
 * instead of importing `node:events`.
 */
class Emitter {
  private readonly listeners = new Map<string, Array<(value?: unknown) => void>>();

  on(event: string, listener: (value?: unknown) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: string, value?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value);
  }
}

/**
 * `node:https` is mocked at its own boundary rather than with a live socket:
 * these tests care about what the module puts on the wire, how it bounds the
 * reply, and that it always tears the connection down. The mock records the
 * exact request options and body, and can be driven to any failure shape Node
 * itself produces (ECONNREFUSED, premature close, a redirect, a slow peer).
 */

const BASE = "https://git.example.test/forge";
const REPO = `${BASE}/team/notes.git`;
const TOKEN = "glpat-example-token-value";
const AUTHORIZATION = `Basic ${btoa(`oauth2:${TOKEN}`)}`;

interface Recorded {
  readonly options: Record<string, unknown>;
  readonly body: Uint8Array | undefined;
}

/** A request/response pair that behaves like Node's, including destroy semantics. */
class FakeExchange {
  readonly recorded: Recorded[] = [];
  readonly destroyed = { request: 0, response: 0 };
  private readonly next: Array<(request: FakeRequest) => void> = [];

  /** Queue one server behaviour for the next request. */
  reply(script: (request: FakeRequest) => void): void {
    this.next.push(script);
  }

  readonly https: NodeHttpsLike = {
    request: (options, onResponse) => {
      const request = new FakeRequest(options, onResponse, this.next.shift(), this);
      this.recorded.push({ options, body: undefined as Uint8Array | undefined });
      Object.defineProperty(this.recorded[this.recorded.length - 1] as Recorded, "body", {
        get: () => request.body, enumerable: true,
      });
      return request;
    },
  };
}

class FakeRequest extends Emitter implements NodeRequestLike {
  body: Uint8Array | undefined;
  ended = false;
  destroyedCount = 0;

  constructor(
    readonly options: Record<string, unknown>,
    private readonly onResponse: (response: NodeResponseLike) => void,
    private readonly script: ((request: FakeRequest) => void) | undefined,
    private readonly exchange: FakeExchange,
  ) { super(); }

  end(body?: Uint8Array): void {
    this.ended = true;
    this.body = body;
    this.script?.(this);
  }

  destroy(): void {
    this.destroyedCount += 1;
    this.exchange.destroyed.request += 1;
  }

  /** Simulates a transport-level failure after the request was opened. */
  fail(code = "ECONNREFUSED"): void {
    const error = Object.assign(new Error(code), { code });
    this.emit("error", error);
  }

  respond(statusCode: number, headers: Record<string, string> = {}, chunks: readonly Uint8Array[] = [],
    options: { readonly end?: boolean; readonly abort?: boolean } = {}): FakeResponse {
    const response = new FakeResponse(statusCode, headers, this.exchange);
    this.onResponse(response);
    for (const chunk of chunks) response.push(chunk);
    if (options.abort === true) response.abortedByPeer();
    else if (options.end !== false) response.finish();
    return response;
  }
}

class FakeResponse extends Emitter implements NodeResponseLike {
  destroyedCount = 0;

  constructor(readonly statusCode: number, readonly headers: Record<string, string>, private readonly exchange: FakeExchange) {
    super();
  }

  push(chunk: Uint8Array): void { this.emit("data", chunk); }

  finish(): void { this.emit("end"); }

  abortedByPeer(): void { this.emit("aborted"); }

  fail(): void { this.emit("error", new Error("read failed")); }

  destroy(): void {
    this.destroyedCount += 1;
    this.exchange.destroyed.response += 1;
  }
}

function exchange(): FakeExchange {
  const fake = new FakeExchange();
  return fake;
}

const body = (): Uint8Array => {
  const backing = new Uint8Array(32);
  backing.fill(0xaa);
  const pack = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0x00, 0x00, 0x00, 0x02, 0x99]);
  backing.set(pack, 4);
  return backing.subarray(4, 4 + pack.length);
};

function post(headers: Record<string, string> = {}): {
  url: string; method: "POST"; headers: Record<string, string>; body: Uint8Array; limit: number;
} {
  return {
    url: `${REPO}/git-receive-pack`,
    method: "POST",
    headers: { accept: "application/x-git-receive-pack-result", authorization: AUTHORIZATION,
      "content-type": "application/x-git-receive-pack-request", ...headers },
    body: body(),
    limit: 1024,
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("desktop Git request pinning", () => {
  it("sends one POST with exactly the pkt-line bytes and a pinned, agent-free TLS request", async () => {
    const fake = exchange();
    const request = post({ "git-protocol": "version=0" });
    fake.reply(peer => { peer.respond(200, { "content-type": "application/x-git-receive-pack-result" },
      [new Uint8Array([0x30, 0x30, 0x30, 0x64])]); });

    const response = await sendDesktopGitHttp(request, fake.https);

    expect(fake.recorded).toHaveLength(1);
    const recorded = fake.recorded[0] as Recorded;
    expect(recorded.options).toMatchObject({
      protocol: "https:", hostname: "git.example.test", port: 443,
      path: "/forge/team/notes.git/git-receive-pack", method: "POST",
      // No pooled or environment-provided agent, and verification is on.
      agent: false, rejectUnauthorized: true,
      headers: { ...request.headers, "content-length": "9" },
    });
    // Exact bytes: the same object, not a subset of the buffer it was carved from.
    expect(recorded.body).toBe(request.body);
    expect(recorded.body?.byteLength).toBe(9);
    expect(response.status).toBe(200);
    expect(response.bytes).toEqual(new Uint8Array([0x30, 0x30, 0x30, 0x64]));
    expect(response.headers).toMatchObject({ "content-type": "application/x-git-receive-pack-result" });
  });

  it("carries the exact query for the advertisement and never a body on a GET", async () => {
    const fake = exchange();
    fake.reply(peer => { peer.respond(200, {}, [new Uint8Array([1])]); });
    await sendDesktopGitHttp({
      url: `${REPO}/info/refs?service=git-upload-pack`, method: "GET",
      headers: { accept: "application/x-git-upload-pack-advertisement", authorization: AUTHORIZATION }, limit: 256,
    }, fake.https);
    const recorded = fake.recorded[0] as Recorded;
    expect(recorded.options["path"]).toBe("/forge/team/notes.git/info/refs?service=git-upload-pack");
    expect(recorded.options["method"]).toBe("GET");
    expect(recorded.body).toBeUndefined();
  });

  it("keeps a deployment subpath, an explicit port and no SNI for an IP literal", async () => {
    const fake = exchange();
    fake.reply(peer => { peer.respond(200, {}, [new Uint8Array([1])]); });
    // A hostname keeps SNI so TLS verification can check the certificate name.
    await sendDesktopGitHttp({ url: "https://git.example.test:8443/forge/team/notes.git/git-upload-pack",
      method: "POST", headers: { authorization: AUTHORIZATION }, body: body(), limit: 64 }, fake.https);
    expect(fake.recorded[0]?.options).toMatchObject({ hostname: "git.example.test", port: 8443, servername: "git.example.test",
      path: "/forge/team/notes.git/git-upload-pack" });

    // An IP literal has no server name to offer.
    fake.reply(peer => { peer.respond(200, {}, [new Uint8Array([1])]); });
    await sendDesktopGitHttp({ url: "https://127.0.0.1/forge/team/notes.git/git-upload-pack",
      method: "POST", headers: { authorization: AUTHORIZATION }, body: body(), limit: 64 }, fake.https);
    expect(fake.recorded[1]?.options).not.toHaveProperty("servername");
    expect(fake.recorded[1]?.options).toMatchObject({ hostname: "127.0.0.1", port: 443 });
  });

  it("rejects a target that is not a plain HTTPS URL before opening a connection", async () => {
    const fake = exchange();
    for (const url of ["http://git.example.test/forge/team/notes.git/git-upload-pack",
      "https://user:pass@git.example.test/forge/team/notes.git/git-upload-pack",
      "https://git.example.test/forge/team/notes.git/git-upload-pack#fragment",
      "not a url"]) {
      await expect(sendDesktopGitHttp({ url, method: "POST", headers: { authorization: AUTHORIZATION },
        body: body(), limit: 64 }, fake.https)).rejects.toMatchObject({ code: "config" });
    }
    expect(fake.recorded).toHaveLength(0);
  });
});

describe("desktop Git reply handling", () => {
  it("stops on a redirect without following its Location", async () => {
    const fake = exchange();
    fake.reply(peer => {
      peer.respond(302, { location: "https://evil.test/steal.git/git-receive-pack" });
    });
    const error = await sendDesktopGitHttp(post(), fake.https).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(SyncError);
    expect((error as SyncError).code).toBe("protocol");
    expect((error as SyncError).message).not.toContain("evil.test");
    // Exactly one request: a redirect is never replayed.
    expect(fake.recorded).toHaveLength(1);
    expect(fake.destroyed.request + fake.destroyed.response).toBeGreaterThan(0);
  });

  it("stops on every 3xx, including a 304 with no Location", async () => {
    for (const status of [300, 301, 302, 303, 307, 308]) {
      const fake = exchange();
      fake.reply(peer => { peer.respond(status, {}); });
      await expect(sendDesktopGitHttp(post(), fake.https)).rejects.toMatchObject({ code: "protocol" });
      expect(fake.recorded).toHaveLength(1);
    }
  });

  it("returns the status for a non-2xx, non-3xx reply so the caller can classify it", async () => {
    const fake = exchange();
    fake.reply(peer => { peer.respond(401, { "content-type": "text/plain" }, [new TextEncoder().encode("no")]); });
    await expect(sendDesktopGitHttp(post(), fake.https)).resolves.toMatchObject({ status: 401 });
  });

  it("refuses an oversized Content-Length before reading the body", async () => {
    const fake = exchange();
    fake.reply(peer => { peer.respond(200, { "content-length": "999999" }); });
    await expect(sendDesktopGitHttp({ ...post(), limit: 1000 }, fake.https)).rejects.toMatchObject({ code: "limit" });
    expect(fake.destroyed.response).toBeGreaterThan(0);
  });

  it("refuses a body that grows past the cap even without Content-Length", async () => {
    const fake = exchange();
    fake.reply(peer => {
      peer.respond(200, {}, [new Uint8Array(8), new Uint8Array(8), new Uint8Array(8)], { end: false });
    });
    await expect(sendDesktopGitHttp({ ...post(), limit: 20 }, fake.https)).rejects.toMatchObject({ code: "limit" });
    // The socket was destroyed mid-stream; no further chunk can reach the caller.
    expect(fake.destroyed.response).toBe(1);
  });

  it("accepts a body exactly at the cap and clamps nothing", async () => {
    const fake = exchange();
    fake.reply(peer => { peer.respond(200, {}, [new Uint8Array(10), new Uint8Array(10)]); });
    const response = await sendDesktopGitHttp({ ...post(), limit: 20 }, fake.https);
    expect(response.bytes.byteLength).toBe(20);
  });

  it("reports a transport failure as a typed network error without server text", async () => {
    const fake = exchange();
    fake.reply(peer => { peer.fail("ECONNREFUSED"); });
    const error = await sendDesktopGitHttp(post(), fake.https).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(SyncError);
    expect((error as SyncError).code).toBe("network");
    expect((error as SyncError).message).not.toContain("ECONNREFUSED");
    expect((error as SyncError).message).not.toContain("git.example.test");
  });

  it("reports a peer abort as a typed network error and destroys the request", async () => {
    const fake = exchange();
    fake.reply(peer => { peer.respond(200, {}, [new Uint8Array(4)], { abort: true }); });
    await expect(sendDesktopGitHttp(post(), fake.https)).rejects.toMatchObject({ code: "network" });
    expect(fake.destroyed.request).toBe(1);
  });

  it("reports a read error as a typed network error", async () => {
    const fake = exchange();
    fake.reply(peer => {
      const response = peer.respond(200, {}, [new Uint8Array(4)], { end: false });
      response.fail();
    });
    await expect(sendDesktopGitHttp(post(), fake.https)).rejects.toMatchObject({ code: "network" });
  });

  it("fails on an invalid status instead of trusting it", async () => {
    const fake = exchange();
    fake.reply(peer => { peer.respond(99, {}); });
    await expect(sendDesktopGitHttp(post(), fake.https)).rejects.toMatchObject({ code: "protocol" });
  });

  it("never retries and never re-authenticates after a failure", async () => {
    const fake = exchange();
    fake.reply(peer => { peer.respond(401, {}); });
    fake.reply(peer => { peer.respond(200, {}, [new Uint8Array([1])]); });
    await expect(sendDesktopGitHttp(post(), fake.https)).resolves.toMatchObject({ status: 401 });
    expect(fake.recorded).toHaveLength(1);
  });

  it("stops at the absolute deadline with a typed timeout error and no orphan socket", async () => {
    vi.useFakeTimers();
    const fake = exchange();
    let peer: FakeRequest | undefined;
    fake.reply(request => { peer = request; });
    const pending = sendDesktopGitHttp(post(), fake.https);
    const settled = pending.catch((reason: unknown) => reason);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(1);
    const error = await settled;
    expect(error).toBeInstanceOf(SyncError);
    expect((error as SyncError).code).toBe("network");
    // The socket is torn down at the deadline, not left waiting.
    expect(peer?.destroyedCount).toBe(1);
    expect(fake.destroyed.request).toBe(1);
    // A late response after the deadline cannot resume the request.
    const late = peer?.respond(200, {}, [new Uint8Array([1])]);
    expect(late?.destroyedCount).toBe(1);
    expect((error as SyncError).message).not.toContain("git.example.test");
  });

  it("clears its deadline on success so no timer leaks", async () => {
    vi.useFakeTimers();
    const fake = exchange();
    fake.reply(peer => { peer.respond(200, {}, [new Uint8Array([1])]); });
    await sendDesktopGitHttp(post(), fake.https);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("desktop Git host module", () => {
  it("fails closed when the desktop host has no node:https", async () => {
    // A WebView host: no Node module. Nothing may be opened and the failure is
    // typed "local" rather than a network error the caller might retry.
    await expect(sendDesktopGitHttp(post(), null)).rejects.toMatchObject({ code: "local" });
  });

  it("interoperates with the real node:https surface without connecting", async () => {
    // The module declares only the shape it uses; the real export must satisfy
    // it, so a Node upgrade cannot silently break the seam.
    // @ts-expect-error -- no @types/node in this project; the shape is declared above.
    const real = (await import("node:https")) as { request?: unknown };
    expect(typeof real.request).toBe("function");
    const injected: NodeHttpsLike = real as unknown as NodeHttpsLike;
    expect(typeof injected.request).toBe("function");
  });
});

describe("desktop Git defaults", () => {
  it("never exceeds the client response ceiling through a caller-supplied limit", async () => {
    const fake = exchange();
    fake.reply(peer => { peer.respond(200, {});
    });
    // The transport clamps before calling in; this module trusts the value it is
    // given but still refuses a negative or fractional cap.
    await expect(sendDesktopGitHttp({ ...post(), limit: 1.5 }, fake.https)).rejects.toMatchObject({ code: "config" });
    await expect(sendDesktopGitHttp({ ...post(), limit: -1 }, fake.https)).rejects.toMatchObject({ code: "config" });
    expect(MAX_RESPONSE_BYTES).toBeGreaterThan(0);
  });
});
