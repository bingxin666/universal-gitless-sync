import { MAX_RESPONSE_BYTES, SyncError, header, retryAfter } from "../model";
import type { HttpResponse, Transport } from "../model";

/**
 * Minimal HTTP layer shared by both adapters.
 *
 * Rules enforced here, so no adapter has to remember them:
 *  - requests are built from a fixed origin plus an already-encoded path;
 *  - credentials never enter a URL, a message or an error;
 *  - a write that may have reached the server reports `unknown-write`, never a
 *    concrete failure, and is never retried here;
 *  - server-provided text is never surfaced (messages stay generic).
 */

export type RequestPhase = "read" | "write";

export interface ApiInit {
  readonly method?: "GET" | "POST" | "PUT" | "HEAD";
  readonly body?: string;
  readonly accept?: string;
  readonly contentType?: string;
  readonly limit?: number;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  /** Runs after token acquisition, just before transport. A thrown guard means no send. */
  readonly beforeSend?: () => void | Promise<void>;
}

const DEFAULT_LIMIT = MAX_RESPONSE_BYTES;

export function unknownWrite(detail = "写入结果未知，请在恢复连接后核对远端。"): SyncError {
  return new SyncError("unknown-write", detail);
}

function isRateLimited(response: HttpResponse): boolean {
  const remaining = header(response, "x-ratelimit-remaining");
  if (remaining !== undefined && remaining.trim() === "0") return true;
  return header(response, "retry-after") !== undefined;
}

/** Maps a non-success status to a typed error. `write` phases may be indeterminate. */
export function classifyStatus(status: number, response: HttpResponse, phase: RequestPhase): SyncError {
  const wait = retryAfter(response);
  if (status === 401) return new SyncError("auth", "授权已失效，请重新登录。");
  if (status === 429 || (status === 403 && isRateLimited(response))) {
    return new SyncError("rate-limit", "请求过于频繁，请稍后再试。", wait);
  }
  if (status === 403) return new SyncError("permission", "当前账号没有访问该仓库的权限。");
  if (status === 404) return new SyncError("not-found", "仓库、分支或对象不存在。");
  if (status === 409) return new SyncError("conflict", "远端内容已变化，请重新同步。");
  if (status === 422 || (status === 400 && phase === "write")) {
    return new SyncError("conflict", "远端拒绝了这次写入，请检查分支状态、权限和提交限制。");
  }
  if (status === 413) return new SyncError("limit", "请求内容超过远端允许的大小。");
  if (status === 408) {
    // A request timeout may still have been executed by the server.
    return phase === "write" ? unknownWrite() : new SyncError("network", "请求超时，请稍后再试。", wait);
  }
  if (status >= 500) {
    return phase === "write" ? unknownWrite() : new SyncError("network", "服务器暂时不可用，请稍后再试。", wait);
  }
  if (status >= 300 && status < 400) {
    return new SyncError("protocol", "服务器返回了意外的重定向，已停止请求。");
  }
  return new SyncError("protocol", `服务器返回了未预期的状态（HTTP ${status}）。`);
}

function assertSafePath(path: string): void {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new SyncError("protocol", "内部请求路径无效。");
  }
  if (path.includes("\\") || path.includes("#")) {
    throw new SyncError("protocol", "内部请求路径无效。");
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f]/.test(path)) {
    throw new SyncError("protocol", "内部请求路径包含非法字符。");
  }
}

export interface ApiClientOptions {
  readonly transport: Transport;
  readonly getAccessToken: () => Promise<string>;
  /** Fixed origin, e.g. `https://api.github.com` or `https://gitlab.example/api/v4`. */
  readonly origin: string;
}

export class ApiClient {
  private readonly origin: string;

  constructor(private readonly options: ApiClientOptions) {
    this.origin = options.origin.replace(/\/+$/, "");
  }

  url(path: string): string {
    assertSafePath(path);
    return `${this.origin}${path}`;
  }

  /**
   * Sends one request. `phase` decides how an indeterminate result is reported:
   * a read failure stays a typed error, a write failure becomes `unknown-write`.
   */
  async send(path: string, init: ApiInit, phase: RequestPhase): Promise<HttpResponse> {
    const url = this.url(path);
    const limit = init.limit ?? DEFAULT_LIMIT;
    const token = await this.accessToken();
    const headers: Record<string, string> = {
      accept: init.accept ?? "application/json",
      authorization: `Bearer ${token}`,
      ...init.extraHeaders,
    };
    if (init.contentType !== undefined) headers["content-type"] = init.contentType;
    const method = init.method ?? "GET";
    if (init.beforeSend) await init.beforeSend();

    let response: HttpResponse;
    try {
      response = await this.options.transport.send({
        url,
        method,
        headers,
        body: init.body,
        limit,
      });
    } catch {
      // A thrown transport error cannot prove the request was never delivered.
      throw phase === "write"
        ? unknownWrite()
        : new SyncError("network", "网络请求失败，请检查连接。");
    }

    if (!Number.isSafeInteger(response.status) || response.status < 100) {
      throw phase === "write" ? unknownWrite() : new SyncError("protocol", "服务器返回的状态无效。");
    }
    if (response.status >= 200 && response.status < 300) {
      if (response.bytes.length > limit) {
        throw phase === "write"
          ? unknownWrite()
          : new SyncError("limit", "服务器返回的内容超过大小上限。");
      }
      return response;
    }
    throw classifyStatus(response.status, response, phase);
  }

  private async accessToken(): Promise<string> {
    let token: string;
    try {
      token = await this.options.getAccessToken();
    } catch (error) {
      if (error instanceof SyncError) throw error;
      // Token acquisition happens before any request is built, so this is a
      // definite failure and never an indeterminate write.
      throw new SyncError("auth", "无法获取访问令牌，请重新登录。");
    }
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new SyncError("auth", "无法获取访问令牌，请重新登录。");
    }
    return token.trim();
  }
}
