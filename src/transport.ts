import { requestUrl } from "obsidian";
import { MAX_RESPONSE_BYTES, SyncError } from "./model";
import type { Connection, HttpRequest, HttpResponse, Transport } from "./model";

/** Only the device-request bootstrap lacks CORS on GitLab.com. Its body contains public fields. */
function publicGitLabBootstrap(request: HttpRequest): boolean {
  if (request.method !== "POST" || !request.body || request.body.length > 2048) return false;
  if (Object.keys(request.headers ?? {}).some(key => !["accept", "content-type"].includes(key.toLowerCase()))) return false;
  try {
    const data = new URLSearchParams(request.body);
    return data.getAll("client_id").length === 1 && data.getAll("scope").length === 1 &&
      data.getAll("grant_type").length <= 1 && [...data.keys()].every(key => ["client_id", "scope", "grant_type"].includes(key)) &&
      /^[\w-]{4,256}$/.test(data.get("client_id") ?? "") && ["api", "read_api"].includes(data.get("scope") ?? "") &&
      (!data.has("grant_type") || data.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code");
  } catch { return false; }
}

function publicHeaders(response: Headers): Record<string, string> {
  const headers: Record<string, string> = {};
  response.forEach((value, name) => { headers[name] = value; });
  return headers;
}

export class ObsidianTransport implements Transport {
  constructor(private readonly connection: Connection) {}

  async send(request: HttpRequest): Promise<HttpResponse> {
    const base = new URL(this.connection.baseUrl);
    const url = new URL(request.url);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) {
      throw new SyncError("config", "拒绝不安全的请求地址。");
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
      const length = Number(response.headers.get("content-length"));
      if (request.method !== "HEAD" && length > limit) {
        controller.abort();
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
              controller.abort();
              throw new SyncError("limit", "服务器响应超过大小限制。");
            }
            chunks.push(next.value);
          }
        } finally { reader.releaseLock(); }
      } else if (request.method !== "HEAD") {
        const buffer = new Uint8Array(await response.arrayBuffer());
        if (buffer.byteLength > limit) throw new SyncError("limit", "服务器响应超过大小限制。");
        size = buffer.byteLength;
        chunks.push(buffer);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return { status: response.status, headers: publicHeaders(response.headers), bytes };
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError("network", "请求未完成：请检查网络、实例的 CORS 设置和 HTTPS 地址是否存在跳转。");
    } finally { globalThis.clearTimeout(timeout); }
  }
}
