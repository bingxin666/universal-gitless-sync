import { sha1 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { SyncError } from "./model";
import type { AccessMode, Connection, ProviderId } from "./model";

export interface ConnectionDraft {
  provider: ProviderId;
  baseUrl: string;
  repository: string;
  branch: string;
  prefix: string;
  clientId: string;
  access: AccessMode;
}

// Public identifier for https://github.com/apps/universal-gitless-sync. Not a secret.
export const DEFAULT_GITHUB_CLIENT_ID = "Iv23liciWZKJtfLoEgiI";

export const DEFAULT_DRAFT: ConnectionDraft = {
  provider: "github", baseUrl: "https://gitlab.com", repository: "", branch: "main",
  prefix: "vault", clientId: DEFAULT_GITHUB_CLIENT_ID, access: "write",
};

function clientIdFor(provider: ProviderId, value: string): string {
  const explicit = value.trim();
  if (provider === "github") return explicit || DEFAULT_GITHUB_CLIENT_ID;
  // Never carry the bundled GitHub identity into a GitLab connection.
  return explicit === DEFAULT_GITHUB_CLIENT_ID ? "" : explicit;
}

export function readDraft(value: unknown): ConnectionDraft {
  const d = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const provider = d.provider === "gitlab" ? "gitlab" : "github";
  const field = (key: "baseUrl" | "repository" | "branch" | "prefix") =>
    typeof d[key] === "string" ? d[key] : DEFAULT_DRAFT[key];
  const clientId = clientIdFor(provider, typeof d.clientId === "string" ? d.clientId : "");
  return { provider, access: d.access === "read" ? "read" : "write",
    baseUrl: field("baseUrl"), repository: field("repository"), branch: field("branch"),
    prefix: field("prefix"), clientId };
}

export function canonicalGitLabBase(value: string): string {
  const parsed = /^https:\/\/([^/?#\\]+)(\/[^?#\\]*)?$/i.exec(value.trim());
  if (!parsed) throw new SyncError("config", "GitLab 实例地址须为 HTTPS，不能含查询参数、片段或凭据。");
  const url = new URL(value.trim());
  if (url.username || url.password || !url.hostname || parsed[1]?.includes("@")) {
    throw new SyncError("config", "GitLab 实例地址不能包含凭据。");
  }
  const pieces = (parsed[2] ?? "").replace(/\/$/, "").split("/").slice(1);
  if (pieces.some(p => !/^[\w.-]+$/.test(p) || p === "." || p === "..")) {
    throw new SyncError("config", "GitLab 部署子路径无效。");
  }
  return url.origin + (pieces.length ? "/" + pieces.join("/") : "");
}

export function validateConnection(d: ConnectionDraft): Connection {
  const repository = d.repository.trim();
  const parts = repository.split("/");
  if (parts.length < 2 || parts.length > 20 || (d.provider === "github" && parts.length !== 2) ||
    parts.some(p => !/^[A-Za-z0-9_.-]+$/.test(p) || p === "." || p === "..") ||
    repository.length > 512 || repository.toLowerCase().endsWith(".git")) {
    throw new SyncError("config", "请填写仓库路径，例如 owner/repo 或 group/subgroup/project，不要填写完整 URL 或 .git 后缀。");
  }
  const branch = d.branch.trim();
  if (!branch || branch.length > 200 || /[\s~^:?*\[\\\x00-\x1f\x7f]/.test(branch) || branch.includes("..") ||
    branch.includes("@{") || branch === "@" || branch.startsWith("-") || branch.endsWith(".") ||
    branch.startsWith("refs/") || branch.split("/").some(p => !p || p.startsWith(".") || p.endsWith(".lock")) ||
    branch.startsWith("ugs-sync/")) {
    throw new SyncError("config", "请输入有效的目标分支名，不要使用 refs/heads/ 或保留前缀 ugs-sync/。");
  }
  const prefix = d.prefix.trim();
  if (prefix && (!isPortablePath(prefix) || prefix.split("/").some(p => p.startsWith(".")))) {
    throw new SyncError("config", "仓库内目录必须是正常相对路径，留空表示仓库根目录。");
  }
  const clientId = clientIdFor(d.provider, d.clientId);
  if (!/^[A-Za-z0-9_.-]{4,256}$/.test(clientId)) {
    throw new SyncError("config", d.provider === "gitlab"
      ? "请填写目标 GitLab 实例的公开 Application ID。"
      : "请填写有效的 GitHub App 公开 Client ID，或留空使用默认应用。");
  }
  let baseUrl: string;
  try { baseUrl = d.provider === "github" ? "https://github.com" : canonicalGitLabBase(d.baseUrl); }
  catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError("config", "GitLab 实例地址无效。");
  }
  return { provider: d.provider, baseUrl, repository, branch, prefix, clientId, access: d.access };
}

const unsafe = /[<>:"|?*\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u;
const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu;
export function isPortablePath(path: string): boolean {
  return path.length > 0 && path.length <= 1024 && !unsafe.test(path) && !path.includes("\uFFFD") &&
    path === path.normalize("NFC") && path.split("/").every(p => p.length > 0 && p.length <= 180 &&
    p !== "." && p !== ".." && !/[. ]$/.test(p) && !reserved.test(p));
}

export function foldPath(path: string): string { return path.normalize("NFC").toLowerCase(); }

const allowedExtensions = /\.(?:md|txt|png|jpe?g|gif|webp|avif|pdf)$/i;
export function inManagedScope(path: string, configDir: string): boolean {
  const key = foldPath(path);
  const cfg = foldPath(configDir);
  return allowedExtensions.test(path) && !path.split("/").some(p => p.startsWith(".")) &&
    (!cfg || (key !== cfg && !key.startsWith(cfg + "/")));
}

export function assertNoPathAliases(paths: Iterable<string>): void {
  const aliases = new Map<string, string>();
  const leaves = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    let full = "";
    for (const piece of parts) {
      full = full ? full + "/" + piece : piece;
      const key = foldPath(full);
      const present = aliases.get(key);
      if (present && present !== full) throw new SyncError("conflict", "检测到大小写或 Unicode 路径重名。请先在仓库和 Vault 中消除冲突。");
      aliases.set(key, full);
    }
    leaves.add(full);
  }
  for (const path of leaves) {
    let slash = path.lastIndexOf("/");
    while (slash >= 0) {
      if (leaves.has(path.slice(0, slash))) throw new SyncError("conflict", "检测到同名文件与文件夹。请先处理冲突。");
      slash = path.lastIndexOf("/", slash - 1);
    }
  }
}

export function repositoryPath(prefix: string, path: string): string { return prefix ? `${prefix}/${path}` : path; }

export function randomId(): string {
  const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = toHex(b);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function isOid(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

export async function sha256Text(text: string): Promise<string> {
  return toHex(sha256(new TextEncoder().encode(text)));
}

export async function blobOid(bytes: Uint8Array, reference: string): Promise<string> {
  if (!isOid(reference)) throw new SyncError("protocol", "远端 Git 对象 ID 无效。");
  // Git object hashes (not for auth); avoid relying on SubtleCrypto in WebViews.
  const hasher = (reference.length === 64 ? sha256 : sha1).create();
  return toHex(hasher.update(new TextEncoder().encode(`blob ${bytes.length}\0`)).update(bytes).digest());
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, i) => byte === right[i]);
}

export function isLfsPointer(bytes: Uint8Array): boolean {
  if (bytes.length > 1024) return false;
  return /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:[a-f0-9]{64}\r?\nsize \d+(?:\r?\n|$)/.test(new TextDecoder().decode(bytes));
}
