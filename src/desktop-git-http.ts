import { SyncError } from "./model";
import type { HttpResponse } from "./model";

/**
 * Desktop-only binary transport for Git Smart HTTP.
 *
 * Browser `fetch` cannot reach a GitLab project's Git endpoints: a public
 * project's preflight is answered without `access-control-*`, so the browser
 * blocks the request before a single byte leaves. Obsidian on desktop still has
 * Node, so Git is sent over `node:https` as one pinned, single-shot request:
 *
 *  - the target is the already canonical Smart HTTP URL, never a redirect
 *    target and never a response-supplied address;
 *  - redirects are not followed (Node never follows them) and a 3xx stops the
 *    request with a typed error instead of being replayed elsewhere;
 *  - one absolute deadline covers connect, headers and body together;
 *  - TLS verification stays ordinary: no custom CA, no relaxed identity check,
 *    and no proxy or Agent from the environment;
 *  - there is exactly one attempt: no retry, no re-authentication;
 *  - the response is capped while streaming and the socket is destroyed as soon
 *    as the cap, the deadline or a redirect is seen, so no orphan socket stays
 *    behind;
 *  - `node:https` is required lazily, so mobile bundles never load it and this
 *    module never runs outside the desktop host.
 *
 * Errors are typed and generic: no URL, token, header value or server text is
 * ever copied into a message.
 */

const ABSOLUTE_TIMEOUT_MS = 30_000;
const TIMEOUT_MESSAGE = "Git 直连请求超时，已停止，请检查网络后重试。";
const NETWORK_MESSAGE = "Git 直连请求未完成，请检查网络与实例的 HTTPS 配置。";
const REDIRECT_MESSAGE = "Git 服务返回了重定向，已停止请求。";

export interface GitHttpTransportRequest {
  /** The exact canonical Smart HTTP URL that was already validated upstream. */
  readonly url: string;
  readonly method: "GET" | "POST";
  /** Exactly the protocol headers: lowercase names, no cookies, no extra fields. */
  readonly headers: Readonly<Record<string, string>>;
  /** The exact pkt-line/pack bytes for a POST; absent for a GET. */
  readonly body?: Uint8Array;
  /** Hard cap for the response body, enforced while streaming. */
  readonly limit: number;
}

export interface NodeResponseLike {
  readonly statusCode?: number;
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  on(event: string, listener: (value?: unknown) => void): unknown;
  destroy(): void;
}

export interface NodeRequestLike {
  on(event: string, listener: (value?: unknown) => void): unknown;
  end(body?: Uint8Array): void;
  destroy(): void;
}

/** The only surface of `node:https` this module uses, declared structurally. */
export interface NodeHttpsLike {
  request(options: Readonly<Record<string, unknown>>, onResponse: (response: NodeResponseLike) => void): NodeRequestLike;
}

declare const require: undefined | ((name: "node:https") => NodeHttpsLike);

function loadHttps(): NodeHttpsLike {
  if (typeof require !== "function") {
    throw new SyncError("local", "当前桌面宿主无法建立 Git 直连，已停止。");
  }
  try {
    // Kept external and lazy: nothing else in the plugin loads this module.
    return require("node:https");
  } catch {
    throw new SyncError("local", "当前桌面宿主无法加载 Git 直连模块，已停止。");
  }
}

interface PinnedTarget {
  readonly hostname: string;
  readonly port: number;
  readonly path: string;
  /** An IP literal is never an SNI server name. */
  readonly literal: boolean;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Validates the pinned URL and splits it into connect options. Never resolves a redirect. */
function pinTarget(raw: string): PinnedTarget {
  let url: URL;
  try { url = new URL(raw); } catch { throw new SyncError("config", "Git 直连地址无效。"); }
  if (url.protocol !== "https:") throw new SyncError("config", "Git 直连必须使用 HTTPS。");
  if (url.username !== "" || url.password !== "" || url.hash !== "") {
    throw new SyncError("config", "Git 直连地址无效。");
  }
  const bracketed = url.hostname.startsWith("[") && url.hostname.endsWith("]");
  const hostname = bracketed ? url.hostname.slice(1, -1) : url.hostname;
  if (hostname === "") throw new SyncError("config", "Git 直连地址无效。");
  const port = url.port === "" ? 443 : Number(url.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new SyncError("config", "Git 直连地址无效。");
  }
  return { hostname, port, path: `${url.pathname}${url.search}`, literal: bracketed || IPV4.test(hostname) };
}

function requestOptions(target: PinnedTarget, request: GitHttpTransportRequest): Record<string, unknown> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) headers[name] = value;
  if (request.method === "POST" && request.body) headers["content-length"] = String(request.body.byteLength);
  const options: Record<string, unknown> = {
    protocol: "https:",
    hostname: target.hostname,
    port: target.port,
    path: target.path,
    method: request.method,
    headers,
    // One connection for this request only: no pool, no shared agent, and no
    // agent that could pick up a proxy from the environment.
    agent: false,
    // Ordinary TLS verification, explicitly on.
    rejectUnauthorized: true,
  };
  // SNI is the DNS name of the pinned host; an IP literal carries none.
  if (!target.literal) options["servername"] = target.hostname;
  return options;
}

function toBytes(chunk: unknown): Uint8Array | null {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return null;
}

function flattenHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue;
    const key = name.toLowerCase();
    if (key in flat) continue;
    flat[key] = typeof value === "string" ? value : value.join(", ");
  }
  return flat;
}

/**
 * Sends one Git Smart HTTP request and returns the bounded reply.
 *
 * Returns the upstream status except 3xx; a redirect, an invalid status, an
 * oversized body, a timeout or a transport failure rejects with a
 * typed error and never produce a retry.
 */
export async function sendDesktopGitHttp(
  request: GitHttpTransportRequest,
  /** Test seam for the host module; `null` states that the host has none. */
  httpsModule?: NodeHttpsLike | null,
): Promise<HttpResponse> {
  const target = pinTarget(request.url);
  const limit = request.limit;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new SyncError("config", "Git 直连请求缺少响应大小上限。");
  }
  // Resolved before the promise starts so an unavailable host module fails
  // closed without opening anything.
  const client = httpsModule === undefined ? loadHttps() : httpsModule;
  if (client === null) throw new SyncError("local", "当前桌面宿主无法加载 Git 直连模块，已停止。");
  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    let inFlight: NodeRequestLike | undefined;
    let incoming: NodeResponseLike | undefined;
    const timer = globalThis.setTimeout(() => { stop(new SyncError("network", TIMEOUT_MESSAGE)); }, ABSOLUTE_TIMEOUT_MS);

    function stop(error: SyncError): void {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      // Tear the socket down immediately: no orphan connection and no late
      // chunk can reach the caller after a rejection.
      incoming?.destroy();
      inFlight?.destroy();
      reject(error);
    }

    function finish(response: HttpResponse): void {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      resolve(response);
    }

    function onResponse(response: NodeResponseLike): void {
      incoming = response;
      if (settled) { response.destroy(); return; }
      const status = response.statusCode;
      const headers = flattenHeaders(response.headers);
      if (typeof status !== "number" || !Number.isSafeInteger(status) || status < 100 || status > 599) {
        stop(new SyncError("protocol", "Git 直连返回了无效的状态码。"));
        return;
      }
      if (status >= 300 && status < 400) {
        // A redirect is a stop, not an instruction: its Location is never used.
        stop(new SyncError("protocol", REDIRECT_MESSAGE));
        return;
      }
      const declared = Number(headers["content-length"]);
      if (Number.isFinite(declared) && declared > limit) {
        stop(new SyncError("limit", "Git 响应超过大小限制。"));
        return;
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      response.on("data", value => {
        if (settled) return;
        const bytes = toBytes(value);
        if (bytes === null) { stop(new SyncError("protocol", "Git 直连响应无法读取。")); return; }
        size += bytes.byteLength;
        if (size > limit) { stop(new SyncError("limit", "Git 响应超过大小限制。")); return; }
        chunks.push(bytes);
      });
      response.on("end", () => {
        if (settled) return;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        finish({ status, headers, bytes });
      });
      response.on("aborted", () => stop(new SyncError("network", NETWORK_MESSAGE)));
      response.on("error", () => stop(new SyncError("network", NETWORK_MESSAGE)));
    }

    try {
      const pending = client.request(requestOptions(target, request), onResponse);
      inFlight = pending;
      pending.on("error", () => stop(new SyncError("network", NETWORK_MESSAGE)));
      // The whole body goes out once; there is no streaming retry.
      pending.end(request.body);
    } catch {
      stop(new SyncError("network", NETWORK_MESSAGE));
    }
  });
}
