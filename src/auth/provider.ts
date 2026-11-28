import { SyncError, type Connection } from "../model";

/**
 * Exact endpoints for the two supported providers. Nothing here is configurable at runtime:
 * the URLs are derived from an already validated connection so a caller cannot point the
 * credential exchange at an arbitrary host.
 */

const GITHUB_ORIGIN = "https://github.com";
const GITHUB_DEVICE_PATH = "/login/device/code";
const GITHUB_TOKEN_PATH = "/login/oauth/access_token";
/** Human verification page: origin plus canonical path, never a query or a credential. */
const GITHUB_VERIFY_PATH = "/login/device";

const GITLAB_DEVICE_PATH = "/oauth/authorize_device";
const GITLAB_TOKEN_PATH = "/oauth/token";
const GITLAB_VERIFY_PATH = "/oauth/device";

export interface ProviderEndpoints {
  readonly deviceUrl: string;
  readonly tokenUrl: string;
  /** Canonical verification page; safe to open and never carries a code in the URL. */
  readonly verifyUrl: string;
  /** Scope for the device request, or undefined when the provider derives scopes itself. */
  readonly scope: string | undefined;
}

function parseBase(connection: Connection): URL {
  let url: URL;
  try {
    url = new URL(connection.baseUrl);
  } catch {
    throw new SyncError("config", "服务器地址无效，请填写完整的 HTTPS 地址。");
  }
  if (url.protocol !== "https:") throw new SyncError("config", "服务器地址必须使用 HTTPS。");
  if (url.username !== "" || url.password !== "") {
    throw new SyncError("config", "服务器地址不能包含用户名或密码。");
  }
  if (url.search !== "") throw new SyncError("config", "服务器地址不能包含查询参数。");
  if (url.hash !== "") throw new SyncError("config", "服务器地址不能包含锚点。");
  return url;
}

export function resolveEndpoints(connection: Connection): ProviderEndpoints {
  const base = parseBase(connection);
  if (connection.provider === "github") {
    if (base.origin !== GITHUB_ORIGIN) {
      throw new SyncError("config", "GitHub 设备授权仅支持 github.com。");
    }
    if (base.pathname !== "" && base.pathname !== "/") {
      throw new SyncError("config", "GitHub 服务器地址不能包含部署路径。");
    }
    // GitHub Apps do not accept a scope here: the App's own permissions define the token.
    return {
      deviceUrl: `${GITHUB_ORIGIN}${GITHUB_DEVICE_PATH}`,
      tokenUrl: `${GITHUB_ORIGIN}${GITHUB_TOKEN_PATH}`,
      verifyUrl: `${GITHUB_ORIGIN}${GITHUB_VERIFY_PATH}`,
      scope: undefined,
    };
  }
  // GitLab keeps any deployment subpath, so the OAuth routes hang off the instance root.
  const root = `${base.origin}${base.pathname.replace(/\/+$/, "")}`;
  return {
    deviceUrl: `${root}${GITLAB_DEVICE_PATH}`,
    tokenUrl: `${root}${GITLAB_TOKEN_PATH}`,
    verifyUrl: `${root}${GITLAB_VERIFY_PATH}`,
    scope: connection.access === "write" ? "api write_repository" : "read_api",
  };
}

/**
 * Returns the canonical, credential-free verification URL for this provider.
 *
 * A server-supplied address is only accepted when it is HTTPS, has no userinfo and lives on
 * the expected origin and path. Its query is always dropped: the user copies the code instead,
 * so the address we hand to the UI never embeds a code that another tab could leak.
 */
export function canonicalVerificationUrl(candidate: string | undefined, endpoints: ProviderEndpoints): string {
  if (candidate === undefined) return endpoints.verifyUrl;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new SyncError("protocol", "授权服务器返回的验证地址无效，已停止授权。");
  }
  const expected = new URL(endpoints.verifyUrl);
  if (url.protocol !== "https:") {
    throw new SyncError("protocol", "授权服务器返回了非 HTTPS 的验证地址，已停止授权。");
  }
  if (url.username !== "" || url.password !== "") {
    throw new SyncError("protocol", "授权服务器返回的验证地址包含凭据，已停止授权。");
  }
  const sameOrigin = url.origin === expected.origin;
  const samePath = url.pathname.replace(/\/+$/, "") === expected.pathname.replace(/\/+$/, "");
  if (!sameOrigin || !samePath) {
    throw new SyncError("protocol", "授权服务器返回了与本实例不匹配的验证地址，已停止授权。");
  }
  return endpoints.verifyUrl;
}
