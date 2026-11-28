import { Platform, requestUrl } from "obsidian";
import { MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, SyncError } from "./model";
import type { Connection, HttpRequest, HttpResponse, Transport } from "./model";
import { sendDesktopGitHttp } from "./desktop-git-http";

/**
 * Single outbound boundary for every request the plugin makes.
 *
 * The transport owns the destination allowlist, so no adapter — and nothing a
 * server sends back — can widen it:
 *
 *  - REST/OAuth traffic stays on the fixed origins, through CORS `fetch`, or
 *    through Obsidian's native request for the one bootstrap that has no CORS.
 *  - Git Smart HTTP is allowed only for the configured repository and only as
 *    the four exact canonical endpoints `<base>/<group>/<repo>.git/info/refs`
 *    (GET, one `service` value) and `<base>/<group>/<repo>.git/git-<service>`
 *    (POST). Nothing else, on any provider, is a Git destination.
 *  - A Git POST body is binary (`HttpRequest.binaryBody`); the transport holds
 *    the byte budget, copies the bytes into a plain `ArrayBuffer` for `fetch`,
 *    and refuses a binary body anywhere else.
 *  - Credentials never enter a URL, an error message or a log line: a Git
 *    request must carry exactly one `Basic` value whose user is `oauth2`, and
 *    the token is validated but never echoed.
 *  - Redirects are never followed. Desktop Git requests use `node:https` with
 *    no agent and an absolute deadline; browser requests use
 *    `redirect: "error"`. A 3xx is always a stop, never a retry.
 */

/** Only the device-request bootstrap lacks CORS on GitLab.com. Its body contains public fields. */
const PUBLIC_GITLAB_SCOPES = ["api", "read_api", "api write_repository"] as const;

function publicGitLabBootstrap(request: HttpRequest): boolean {
  if (request.method !== "POST" || !request.body || request.body.length > 2048) return false;
  if (request.binaryBody !== undefined) return false;
  if (Object.keys(request.headers ?? {}).some(key => !["accept", "content-type"].includes(key.toLowerCase()))) return false;
  try {
    const data = new URLSearchParams(request.body);
    return data.getAll("client_id").length === 1 && data.getAll("scope").length === 1 &&
      data.getAll("grant_type").length <= 1 && [...data.keys()].every(key => ["client_id", "scope", "grant_type"].includes(key)) &&
      /^[\w-]{4,256}$/.test(data.get("client_id") ?? "") &&
      (PUBLIC_GITLAB_SCOPES as readonly string[]).includes(data.get("scope") ?? "") &&
      (!data.has("grant_type") || data.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code");
  } catch { return false; }
}

function publicHeaders(response: Headers): Record<string, string> {
  const headers: Record<string, string> = {};
  response.forEach((value, name) => { headers[name] = value; });
  return headers;
}

/* ------------------------------------------------------------------ */
/* Git Smart HTTP allowlist                                            */
/* ------------------------------------------------------------------ */

type GitService = "git-upload-pack" | "git-receive-pack";

/** Both services, in advertisement order; a request matches exactly one entry. */
const GIT_SERVICES: readonly GitService[] = ["git-upload-pack", "git-receive-pack"];

/** The only header names a Git request may carry. No cookies, no host, no length. */
const GIT_HEADERS: ReadonlySet<string> = new Set(["accept", "authorization", "content-type", "git-protocol"]);

/** Exactly what a Git Smart HTTP request may say about the wire protocol. */
const GIT_PROTOCOL_V0 = "version=0";

const REPOSITORY_SEGMENT = /^[A-Za-z0-9._-]+$/;


const OAUTH_BASIC = /^Basic ([A-Za-z0-9+/]+={0,2})$/;
const OAUTH_USER = "oauth2";
const OAUTH_TOKEN_MAX = 4096;
// eslint-disable-next-line no-control-regex
const HEADER_VALUE_FORBIDDEN = /[\u0000-\u001f\u007f]/;

interface GitEndpoint {
  readonly service: GitService;
  readonly method: "GET" | "POST";
  /** The complete canonical URL, credential-free and query-pinned. */
  readonly url: string;
}

interface GitAllowlist {
  readonly endpoints: readonly GitEndpoint[];
  /** `<base>/<repo>.git`, used only to make a near-miss fail closed with a clear code. */
  readonly repositoryUrl: string;
}

/** A malformed address is a configuration problem, never a raw URL parser error. */
function parseUrl(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new SyncError("config", "请求地址无效。");
  }
}

function gitConfigError(): SyncError {
  return new SyncError("config", "拒绝把 Git 请求发送到未授权的地址。");
}

function base64Value(code: number): number {
  // Ranges: 'A'-'Z' => 0-25, 'a'-'z' => 26-51, '0'-'9' => 52-61, '+' => 62, '/' => 63.
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26;
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52;
  if (code === 0x2b) return 62;
  if (code === 0x2f) return 63;
  return -1;
}

/** Strict standard base64; `null` for any non-canonical input. */
function decodeBase64Strict(text: string): Uint8Array | null {
  if (text.length === 0 || text.length % 4 !== 0) return null;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array((text.length / 4) * 3 - padding);
  let offset = 0;
  for (let index = 0; index < text.length; index += 4) {
    const last = index + 4 === text.length;
    const values: number[] = [];
    for (let position = 0; position < 4; position += 1) {
      const code = text.charCodeAt(index + position);
      if (code === 0x3d) {
        if (!last || position < 4 - padding) return null;
        values.push(0);
      } else {
        const value = base64Value(code);
        if (value < 0) return null;
        values.push(value);
      }
    }
    const chunk = ((values[0] as number) << 18) | ((values[1] as number) << 12) |
      ((values[2] as number) << 6) | (values[3] as number);
    for (let position = 0; position < 3; position += 1) {
      if (offset >= bytes.length) break;
      bytes[offset] = (chunk >>> (16 - position * 8)) & 0xff;
      offset += 1;
    }
  }
  return offset === bytes.length ? bytes : null;
}

/**
 * True only for GitLab's password-authentication form of Basic: the user must
 * be exactly `oauth2`, and the password must be a printable OAuth token. A
 * personal access token pasted as `user:token`, a bearer token or a cookie is
 * rejected before anything is sent.
 */
function isOAuthBasic(value: string): boolean {
  const match = OAUTH_BASIC.exec(value);
  if (match === null) return false;
  const decoded = decodeBase64Strict(match[1] as string);
  if (decoded === null) return false;
  if (decoded.length <= OAUTH_USER.length + 1) return false;
  for (let index = 0; index < OAUTH_USER.length; index += 1) {
    if (decoded[index] !== OAUTH_USER.charCodeAt(index)) return false;
  }
  if (decoded[OAUTH_USER.length] !== 0x3a) return false;
  for (let index = OAUTH_USER.length + 1; index < decoded.length; index += 1) {
    const byte = decoded[index] as number;
    if (byte < 0x21 || byte > 0x7e) return false;
  }
  return decoded.length - OAUTH_USER.length - 1 <= OAUTH_TOKEN_MAX;
}

/** Desktop only: mobile WebViews have no Node modules and always take the fetch path. */
function isDesktop(): boolean {
  return (Platform as unknown as { isDesktopApp?: boolean } | undefined)?.isDesktopApp === true;
}

/* ------------------------------------------------------------------ */
/* Transport                                                           */
/* ------------------------------------------------------------------ */

export class ObsidianTransport implements Transport {
  private allowlist: GitAllowlist | null | undefined;

  constructor(private readonly connection: Connection) {}

  async send(request: HttpRequest): Promise<HttpResponse> {
    const base = parseUrl(this.connection.baseUrl);
    const url = parseUrl(request.url);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.hash !== "") {
      throw new SyncError("config", "拒绝不安全的请求地址。");
    }
    // Route first, then validate the payload: a credential can never select a
    // different destination, and a binary body can never leave a Git endpoint.
    const endpoint = this.gitEndpoint(request, url, base);
    if (endpoint !== null) return this.sendGit(request, endpoint);
    if (request.binaryBody !== undefined) {
      throw new SyncError("config", "拒绝把二进制请求体发送到 Git 之外的地址。");
    }
    const limit = Math.min(request.limit ?? MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES);
    if (this.connection.provider === "github") {
      if (url.origin === "https://api.github.com") return this.fetchStrict(request, limit);
      if (url.origin === "https://github.com" && !url.search && request.method === "POST" &&
        ["/login/device/code", "/login/oauth/access_token"].includes(url.pathname)) {
        // github.com has no OAuth CORS. Native transport is restricted to these official, fixed routes.
        return this.native(request, limit);
      }
    } else if (url.origin === base.origin) {
      const root = base.pathname.replace(/\/$/, "");
      if (url.pathname.startsWith(root + "/api/v4/")) return this.fetchStrict(request, limit);
      if (url.pathname === root + "/oauth/token" && !url.search && request.method === "POST") {
        return this.fetchStrict(request, limit);
      }
      if (url.pathname === root + "/oauth/authorize_device" && !url.search && publicGitLabBootstrap(request)) {
        return this.native(request, limit);
      }
    }
    throw new SyncError("config", "拒绝把请求发送到未授权的 API 地址。");
  }

  /**
   * The four exact endpoints for the configured repository, or `null` when this
   * connection cannot express a Git endpoint at all (a non-GitLab provider, or a
   * base URL the transport refuses to build a path from).
   */
  private gitAllowlist(base: URL): GitAllowlist | null {
    if (this.allowlist !== undefined) return this.allowlist;
    let allowlist: GitAllowlist | null = null;
    if (this.connection.provider === "gitlab" && base.protocol === "https:" &&
      base.username === "" && base.password === "" && base.search === "" && base.hash === "") {
      const segments = this.connection.repository.split("/");
      // The configured shape only: 2-8 plain path segments, never already
      // suffixed with `.git` (the endpoints add it) and never a traversal step.
      const usable = segments.length >= 2 && segments.length <= 8 && segments.every(segment =>
        REPOSITORY_SEGMENT.test(segment) && segment !== "." && segment !== "..") &&
        !segments[segments.length - 1]?.toLowerCase().endsWith(".git");
      if (usable) {
        const root = base.pathname.replace(/\/+$/, "");
        const repositoryUrl = `${base.origin}${root}/${segments.join("/")}.git`;
        const endpoints: GitEndpoint[] = [];
        for (const service of GIT_SERVICES) {
          endpoints.push({ service, method: "GET", url: `${repositoryUrl}/info/refs?service=${service}` });
          endpoints.push({ service, method: "POST", url: `${repositoryUrl}/${service}` });
        }
        allowlist = { endpoints, repositoryUrl };
      }
    }
    this.allowlist = allowlist;
    return allowlist;
  }

  /**
   * Returns the matching endpoint, `null` for an unrelated destination (the REST
   * and OAuth branches decide) and throws for a Git-shaped near miss. Comparison
   * is on the parsed URL, so `..` segments, an extra query parameter, a
   * different port or an embedded userinfo can never normalise into a match.
   */
  private gitEndpoint(request: HttpRequest, url: URL, base: URL): GitEndpoint | null {
    const allowlist = this.gitAllowlist(base);
    if (allowlist === null) return null;
    const candidate = `${url.origin}${url.pathname}${url.search}`;
    const endpoint = allowlist.endpoints.find(entry => entry.url === candidate);
    if (endpoint === undefined) {
      // Only the configured repository's own `.git` tree is Git-shaped. Anywhere
      // else `.git` is just a path component (a file or folder named `x.git`),
      // so unrelated destinations keep flowing to the REST/OAuth branches.
      const near = candidate === allowlist.repositoryUrl || candidate.startsWith(`${allowlist.repositoryUrl}/`);
      if (near) throw gitConfigError();
      return null;
    }
    if ((request.method ?? "GET") !== endpoint.method) throw gitConfigError();
    return endpoint;
  }

  /** Validates every header of a Git request, then sends it exactly once. */
  private async sendGit(request: HttpRequest, endpoint: GitEndpoint): Promise<HttpResponse> {
    const headers = gitHeaders(request, endpoint);
    const limit = Math.min(request.limit ?? MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES);
    if (!Number.isSafeInteger(limit) || limit < 0) throw new SyncError("config", "Git 请求缺少有效的响应大小上限。");
    if (endpoint.method === "GET") {
      // A GET never carries a body: neither the binary pack nor a text fallback.
      if (request.binaryBody !== undefined || request.body !== undefined) {
        throw new SyncError("config", "Git 读取请求不能携带请求体。");
      }
      // Send the canonical spelling, not the caller's: an uppercase host or an
      // explicit `:443` parses to the same origin but must not reach the wire.
      return this.sendGitHttp(endpoint.url, "GET", headers, undefined, limit);
    }
    if (request.body !== undefined) throw new SyncError("config", "Git 写入请求只接受二进制请求体。");
    const body = request.binaryBody;
    if (!(body instanceof Uint8Array) || body.byteLength === 0) {
      throw new SyncError("config", "Git 写入请求缺少二进制请求体。");
    }
    if (body.byteLength > MAX_REQUEST_BYTES) {
      throw new SyncError("limit", `Git 请求超过单次上限（${MAX_REQUEST_BYTES} 字节），未发送。`);
    }
    return this.sendGitHttp(endpoint.url, "POST", headers, body, limit);
  }

  /**
   * Desktop sends through `node:https` because a GitLab project's Git endpoints
   * answer a public preflight without `access-control-allow-*`, which no browser
   * fetch can satisfy. Mobile uses strict CORS fetch below; a desktop host
   * without Node or a mobile instance without CORS fails closed.
   */
  private async sendGitHttp(url: string, method: "GET" | "POST", headers: Readonly<Record<string, string>>,
    body: Uint8Array | undefined, limit: number): Promise<HttpResponse> {
    if (isDesktop()) return sendDesktopGitHttp({ url, method, headers, body, limit });
    return this.fetchGit(url, method, headers, body, limit);
  }

  /**
   * Browser path: one strict CORS request, no credentials mode, no redirect
   * following and a hard byte cap while streaming. A server without CORS (for
   * example a public GitLab.com project's preflight) makes `fetch` reject with a
   * `TypeError`; that surfaces as a typed network error and is never retried,
   * never downgraded to a native request and never replayed through a proxy.
   */
  private async fetchGit(url: string, method: "GET" | "POST", headers: Readonly<Record<string, string>>,
    body: Uint8Array | undefined, limit: number): Promise<HttpResponse> {
    const controller = new AbortController();
    const timeout = globalThis.setTimeout(() => controller.abort(), 30_000);
    try {
      // `fetch` accepts an ArrayBuffer view, but a subarray view shares a larger
      // buffer; copy so the bytes on the wire are exactly the pkt-line/pack.
      let payload: ArrayBuffer | undefined;
      if (body !== undefined) {
        const copy = new Uint8Array(body.byteLength);
        copy.set(body);
        payload = copy.buffer;
      }
      const response = await fetch(url, { method, headers, body: payload, credentials: "omit", mode: "cors",
        redirect: "error", cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal });
      // `redirect: "error"` already rejects in a real browser; the explicit check
      // keeps a polyfilled or intercepted fetch from handing a redirect back.
      if (response.status >= 300 && response.status < 400) {
        controller.abort();
        throw new SyncError("protocol", "Git 服务返回了重定向，已停止请求。");
      }
      return await readCapped(response, limit, true, () => controller.abort());
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError("network", "Git 请求未完成：浏览器无法访问该 Git 端点（可能缺少 CORS 允许），或网络连接失败。");
    } finally { globalThis.clearTimeout(timeout); }
  }

  private async native(request: HttpRequest, limit: number): Promise<HttpResponse> {
    try {
      const response = await requestUrl({ url: request.url, method: request.method ?? "GET",
        headers: { ...request.headers }, body: request.body, throw: false });
      if (response.arrayBuffer.byteLength > limit) throw new SyncError("limit", "服务器响应超过大小限制。");
      return { status: response.status, headers: response.headers, bytes: new Uint8Array(response.arrayBuffer) };
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError("network", "设备授权请求失败，请检查网络后重试。");
    }
  }

  private async fetchStrict(request: HttpRequest, limit: number): Promise<HttpResponse> {
    const controller = new AbortController();
    const timeout = globalThis.setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(request.url, { method: request.method ?? "GET", headers: request.headers,
        body: request.body, credentials: "omit", mode: "cors", redirect: "error", cache: "no-store",
        referrerPolicy: "no-referrer", signal: controller.signal });
      return await readCapped(response, limit, request.method !== "HEAD", () => controller.abort());
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError("network", "请求未完成：请检查网络、实例的 CORS 设置和 HTTPS 地址是否存在跳转。");
    } finally { globalThis.clearTimeout(timeout); }
  }
}

/** Exact header contract for one Git endpoint. Nothing is defaulted or added. */
function gitHeaders(request: HttpRequest, endpoint: GitEndpoint): Readonly<Record<string, string>> {
  const given = request.headers ?? {};
  const headers: Record<string, string> = {};
  for (const name of Object.keys(given)) {
    // Lowercase only: an `Authorization`/`authorization` pair would otherwise be
    // two credentials on one request, and the wire casing is our decision.
    if (name !== name.toLowerCase()) throw gitConfigError();
    if (!GIT_HEADERS.has(name)) throw gitConfigError();
    const value = given[name];
    if (typeof value !== "string" || value.length === 0 || HEADER_VALUE_FORBIDDEN.test(value)) throw gitConfigError();
    headers[name] = value;
  }
  const accept = endpoint.method === "GET"
    ? `application/x-${endpoint.service}-advertisement`
    : `application/x-${endpoint.service}-result`;
  if (headers["accept"] !== accept) throw gitConfigError();
  if (endpoint.method === "GET") {
    if (headers["content-type"] !== undefined) throw gitConfigError();
  } else if (headers["content-type"] !== `application/x-${endpoint.service}-request`) {
    throw gitConfigError();
  }
  // v0 is the default when the header is absent; `version=2` is never negotiated here.
  if (headers["git-protocol"] !== undefined && headers["git-protocol"] !== GIT_PROTOCOL_V0) throw gitConfigError();
  const authorization = headers["authorization"];
  if (authorization === undefined || !isOAuthBasic(authorization)) {
    throw new SyncError("config", "Git 请求必须携带 GitLab OAuth2 的 Basic 授权。");
  }
  return headers;
}

/**
 * Reads a response body with a hard byte cap. The reader is released on every
 * path, and an oversized body aborts the request instead of buffering it.
 */
async function readCapped(response: Response, limit: number, expectBody: boolean, abort: () => void): Promise<HttpResponse> {
  const length = Number(response.headers.get("content-length"));
  if (expectBody && length > limit) {
    abort();
    throw new SyncError("limit", "服务器响应超过大小限制。");
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > limit) {
          abort();
          throw new SyncError("limit", "服务器响应超过大小限制。");
        }
        chunks.push(next.value);
      }
    } finally { reader.releaseLock(); }
  } else if (expectBody) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > limit) throw new SyncError("limit", "服务器响应超过大小限制。");
    size = buffer.byteLength;
    chunks.push(buffer);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { status: response.status, headers: publicHeaders(response.headers), bytes };
}
