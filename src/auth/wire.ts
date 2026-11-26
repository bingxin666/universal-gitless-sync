import { retryAfter, SyncError, type ErrorCode, type HttpResponse } from "../model";
import { asRecord } from "./values";

export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const REFRESH_GRANT_TYPE = "refresh_token";

export function encodeForm(fields: Readonly<Record<string, string>>): string {
  return Object.entries(fields)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
}

function decodeComponent(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    throw new SyncError("protocol", "授权服务器返回了无法解码的响应。");
  }
}

function parseForm(text: string): Record<string, unknown> {
  if (!text.includes("=")) {
    throw new SyncError("protocol", "授权服务器返回了无法解析的响应。");
  }
  const result: Record<string, string> = {};
  for (const pair of text.split("&")) {
    if (pair === "") continue;
    const index = pair.indexOf("=");
    const key = decodeComponent(index === -1 ? pair : pair.slice(0, index));
    const value = index === -1 ? "" : decodeComponent(pair.slice(index + 1));
    result[key] = value;
  }
  return result;
}

/** Parses a body that is either JSON (preferred) or a form-encoded OAuth response. */
export function decodePayload(response: HttpResponse): Record<string, unknown> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(response.bytes);
  } catch {
    throw new SyncError("protocol", "授权服务器返回了无法解码的响应。");
  }
  const trimmed = text.trim();
  if (trimmed === "") throw new SyncError("protocol", "授权服务器返回了空响应。");
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new SyncError("protocol", "授权服务器返回了无效的 JSON。");
    }
    const record = asRecord(parsed);
    if (record === null) throw new SyncError("protocol", "授权服务器返回了无效的 JSON。");
    return record;
  }
  if (trimmed.startsWith("[")) throw new SyncError("protocol", "授权服务器返回了无效的响应。");
  return parseForm(trimmed);
}

export interface OAuthError {
  readonly code: string;
  readonly description: string | undefined;
}

/** An OAuth error carried inside an HTTP 200 (GitHub) or HTTP 400 (GitLab) body. */
export function oauthErrorOf(payload: Readonly<Record<string, unknown>>): OAuthError | null {
  const raw = payload["error"];
  if (typeof raw !== "string") return null;
  const sanitized = raw.trim().toLowerCase().replace(/[^a-z0-9_.:-]/g, "").slice(0, 64);
  const code = sanitized === "" ? "unknown" : sanitized;
  const description = payload["error_description"];
  return {
    code,
    description: typeof description === "string" ? description.slice(0, 200) : undefined,
  };
}

export type DeviceDecision =
  | { readonly kind: "pending" }
  | { readonly kind: "slow-down" }
  | { readonly kind: "terminal"; readonly code: ErrorCode; readonly message: string };

/** RFC 8628 §3.5 plus the provider-specific spellings of the same conditions. */
export function classifyDeviceError(code: string): DeviceDecision {
  switch (code) {
    case "authorization_pending":
      return { kind: "pending" };
    case "slow_down":
      return { kind: "slow-down" };
    case "access_denied":
      return { kind: "terminal", code: "auth", message: "授权被拒绝或已取消，请重新开始授权。" };
    case "expired_token":
    case "token_expired":
      return { kind: "terminal", code: "auth", message: "验证码已过期，请重新开始授权。" };
    case "incorrect_device_code":
    case "bad_verification_code":
    case "invalid_grant":
      return { kind: "terminal", code: "auth", message: "设备验证码无效，请重新开始授权。" };
    case "incorrect_client_credentials":
    case "invalid_client":
    case "unauthorized_client":
      return {
        kind: "terminal",
        code: "config",
        message: "OAuth 客户端配置无效，或该应用未启用设备授权流程。",
      };
    case "device_flow_disabled":
      return { kind: "terminal", code: "config", message: "该应用未启用 Device Flow，请在应用设置中开启。" };
    case "unsupported_grant_type":
      return {
        kind: "terminal",
        code: "config",
        message: "该服务器不支持设备授权流程（GitLab 需要 17.9 或更高版本）。",
      };
    case "invalid_scope":
      return { kind: "terminal", code: "config", message: "请求的权限范围被服务器拒绝。" };
    default:
      return { kind: "terminal", code: "protocol", message: "授权服务器返回了未预期的错误。" };
  }
}

export interface RefreshFailure {
  /** True only when the refresh token provably no longer works. */
  readonly clear: boolean;
  readonly code: ErrorCode;
  readonly message: string;
}

export function classifyRefreshError(code: string): RefreshFailure {
  switch (code) {
    case "invalid_grant":
    case "invalid_token":
    case "bad_refresh_token":
    case "expired_token":
    case "token_expired":
      return { clear: true, code: "auth", message: "授权已失效，请重新授权。" };
    case "invalid_client":
    case "unauthorized_client":
    case "unsupported_grant_type":
    case "invalid_scope":
      return { clear: false, code: "config", message: "OAuth 客户端配置无效，无法刷新授权。" };
    default:
      return { clear: false, code: "protocol", message: "授权服务器返回了未预期的错误，无法刷新授权。" };
  }
}

export type RequestContext = "device" | "token";

/**
 * Turns an HTTP response into a parsed body, raising only safe, already classified errors.
 * The caller still has to look for an OAuth error inside the body.
 */
export function interpretResponse(
  response: HttpResponse,
  context: RequestContext,
  now: number,
): Record<string, unknown> {
  const status = response.status;
  if (status === 429) {
    throw new SyncError("rate-limit", "授权服务器请求过于频繁，请稍后重试。", retryAfter(response, now));
  }
  if (status >= 500) {
    throw new SyncError("network", "授权服务器暂时不可用，请稍后重试。", retryAfter(response, now));
  }
  if (status === 404) {
    throw new SyncError(
      "config",
      context === "device"
        ? "授权服务器上不存在设备授权端点；自建 GitLab 请确认版本不低于 17.9。"
        : "授权服务器上不存在令牌端点，请检查实例地址。",
    );
  }
  if (status === 200 || status === 400 || status === 401 || status === 403) {
    const payload = decodePayload(response);
    if (status !== 200 && oauthErrorOf(payload) === null) {
      throw status === 400
        ? new SyncError("protocol", "授权服务器拒绝了请求。")
        : new SyncError("auth", "授权服务器拒绝了本次授权请求。");
    }
    return payload;
  }
  throw new SyncError("protocol", "授权服务器返回了未预期的状态。");
}
