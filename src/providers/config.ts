import { SyncError } from "../model";
import type { Connection } from "../model";
import { assertRelativePath } from "./support";

/**
 * Normalises the validated Connection into the immutable values the adapters
 * are allowed to use. Every request the adapters build is derived from here,
 * so no server-provided string can change the host or the endpoint.
 */

export interface ProviderConfig {
  readonly provider: Connection["provider"];
  /** Canonical web root, no trailing slash (`https://github.com`, or the GitLab instance root). */
  readonly webRoot: string;
  /** Fixed API base, no trailing slash (`https://api.github.com`, `https://host/subpath/api/v4`). */
  readonly apiBase: string;
  /** Repository path as configured (`owner/repo` or `group/sub/repo`). */
  readonly repository: string;
  readonly repositorySegments: readonly string[];
  /** Whole-path encoding used for the first GitLab identity request. */
  readonly repositoryEncoded: string;
  readonly branch: string;
  readonly prefix: string;
  readonly access: Connection["access"];
  readonly canWrite: boolean;
}

const GITHUB_WEB = "https://github.com";
const GITHUB_API = "https://api.github.com";

function configError(detail: string): SyncError {
  return new SyncError("config", `连接设置无效（${detail}）。`);
}

function parseInstanceUrl(raw: string, label: string): URL {
  if (typeof raw !== "string" || raw.trim().length === 0) throw configError(`${label}为空`);
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw configError(`${label}不是有效的地址`);
  }
  if (url.protocol !== "https:") throw configError(`${label}必须使用 HTTPS`);
  if (url.username !== "" || url.password !== "") throw configError(`${label}不能包含用户信息`);
  if (url.search !== "" || url.hash !== "") throw configError(`${label}不能包含查询参数或片段`);
  return url;
}

function normalizeHostUrl(url: URL): string {
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

const REPOSITORY_SEGMENT = /^[A-Za-z0-9._-]+$/;

function validateRepositoryPath(raw: string, minSegments: number, maxSegments: number, label: string): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) throw configError(`${label}为空`);
  const value = raw.trim();
  if (value.startsWith("/") || value.endsWith("/") || value.includes("\\")) {
    throw configError(`${label}格式不正确`);
  }
  const segments = value.split("/");
  if (segments.length < minSegments || segments.length > maxSegments) {
    throw configError(`${label}格式不正确`);
  }
  for (const segment of segments) {
    if (!REPOSITORY_SEGMENT.test(segment) || segment === "." || segment === "..") {
      throw configError(`${label}包含不支持的字符`);
    }
  }
  return segments;
}

function validateBranch(raw: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) throw configError("分支为空");
  const branch = raw.trim();
  if (branch.length > 255) throw configError("分支名过长");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f~^:?*[\]\\]/.test(branch)) throw configError("分支名包含不支持的字符");
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//") || branch.includes("..")) {
    throw configError("分支名格式不正确");
  }
  if (branch.endsWith(".lock")) throw configError("分支名格式不正确");
  return branch;
}

function validatePrefix(raw: string): string {
  if (typeof raw !== "string") throw configError("同步目录无效");
  const trimmed = raw.replace(/^\/+/, "").replace(/\/+$/, "");
  if (trimmed.length === 0) return "";
  return assertRelativePath(trimmed, "同步目录");
}

function validateClientId(raw: string): void {
  if (typeof raw !== "string" || raw.trim().length === 0) throw configError("缺少客户端 ID");
}

export function normalizeConnection(connection: Connection): ProviderConfig {
  if (typeof connection !== "object" || connection === null) throw configError("连接对象缺失");
  if (connection.provider !== "github" && connection.provider !== "gitlab") {
    throw configError("只支持 GitHub.com 与 GitLab");
  }
  if (connection.access !== "read" && connection.access !== "write") {
    throw configError("访问模式无效");
  }
  validateClientId(connection.clientId);
  const branch = validateBranch(connection.branch);
  const prefix = validatePrefix(connection.prefix);

  if (connection.provider === "github") {
    const url = parseInstanceUrl(connection.baseUrl, "GitHub 地址");
    if (normalizeHostUrl(url) !== GITHUB_WEB) {
      throw new SyncError("config", "当前只支持 GitHub.com，不支持其他 GitHub 实例。");
    }
    const segments = validateRepositoryPath(connection.repository, 2, 2, "仓库");
    const repository = segments.join("/");
    return {
      provider: "github",
      webRoot: GITHUB_WEB,
      apiBase: GITHUB_API,
      repository,
      repositorySegments: segments,
      repositoryEncoded: repository,
      branch,
      prefix,
      access: connection.access,
      canWrite: connection.access === "write",
    };
  }

  const url = parseInstanceUrl(connection.baseUrl, "GitLab 地址");
  const webRoot = normalizeHostUrl(url);
  if (/\/api\/v4$/i.test(new URL(webRoot).pathname)) {
    throw new SyncError("config", "GitLab 地址应填写实例根地址，不要包含 /api/v4。");
  }
  const segments = validateRepositoryPath(connection.repository, 2, 8, "仓库");
  const repository = segments.join("/");
  return {
    provider: "gitlab",
    webRoot,
    apiBase: `${webRoot}/api/v4`,
    repository,
    repositorySegments: segments,
    // GitLab wants the whole namespaced path percent-encoded, slashes included.
    repositoryEncoded: encodeURIComponent(repository),
    branch,
    prefix,
    access: connection.access,
    canWrite: connection.access === "write",
  };
}

/** Fixed, configured instance URL for a repository page (never server-supplied). */
export function webUrlFor(config: ProviderConfig, repositoryPath: string): string {
  const path = repositoryPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${config.webRoot}/${path}`;
}
