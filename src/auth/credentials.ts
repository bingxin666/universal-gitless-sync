import { SyncError } from "../model";
import { finiteNumber, tokenString } from "./values";

/** A provider-issued OAuth credential. Tokens never leave the storage/auth layer. */
export interface OAuthCredentials {
  readonly accessToken: string;
  readonly refreshToken?: string;
  /** Epoch milliseconds. Missing means the provider reported a non-expiring token. */
  readonly expiresAt?: number;
}

/** Injected by the host (Obsidian secret storage adapter). */
export interface CredentialStorage {
  load(): Promise<OAuthCredentials | null>;
  save(credentials: OAuthCredentials): Promise<void>;
  clear(): Promise<void>;
}

/** Refresh this long before the provider's stated expiry. */
export const EXPIRY_CUSHION_MS = 60_000;

const MAX_TOKEN_LIFETIME_MS = 86_400_000;

/** Runtime shape check for anything read back from storage or import/export. */
export function isOAuthCredentials(value: unknown): value is OAuthCredentials {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const accessToken = record["accessToken"];
  if (typeof accessToken !== "string") return false;
  if (accessToken.trim() === "" || accessToken.length > 4096) return false;
  const refreshToken = record["refreshToken"];
  if (refreshToken !== undefined) {
    if (typeof refreshToken !== "string") return false;
    if (refreshToken.trim() === "" || refreshToken.length > 4096) return false;
  }
  const expiresAt = record["expiresAt"];
  if (expiresAt !== undefined) {
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  }
  return true;
}

export function requireCredentials(value: unknown): OAuthCredentials {
  if (!isOAuthCredentials(value)) {
    throw new SyncError("local", "本地保存的授权凭据无法识别，请重新授权。");
  }
  return value;
}

export function makeCredentials(
  accessToken: string,
  refreshToken: string | undefined,
  expiresAt: number | undefined,
): OAuthCredentials {
  const credentials: { accessToken: string; refreshToken?: string; expiresAt?: number } = { accessToken };
  if (refreshToken !== undefined) credentials.refreshToken = refreshToken;
  if (expiresAt !== undefined) credentials.expiresAt = expiresAt;
  return credentials;
}

/** True when the access token is missing an expiry, already expired or inside the cushion. */
export function needsRefresh(credentials: OAuthCredentials, now: number): boolean {
  if (credentials.expiresAt === undefined) return false;
  return credentials.expiresAt - now <= EXPIRY_CUSHION_MS;
}

/**
 * Builds credentials from a token response. A rotated refresh token replaces the old one;
 * when the provider omits it (GitHub for non-expiring tokens) the previous value is kept.
 */
export function credentialsFromTokenResponse(
  payload: Record<string, unknown>,
  now: number,
  previous: OAuthCredentials | null,
): OAuthCredentials {
  const accessToken = tokenString(payload["access_token"]);
  if (accessToken === undefined) throw new SyncError("protocol", "授权服务器未返回有效的访问令牌。");
  const lifetime = finiteNumber(payload["expires_in"]);
  const expiresAt = lifetime !== undefined && lifetime > 0
    ? now + Math.min(lifetime * 1000, MAX_TOKEN_LIFETIME_MS)
    : undefined;
  const rotated = tokenString(payload["refresh_token"]);
  const refreshToken = rotated ?? previous?.refreshToken;
  return makeCredentials(accessToken, refreshToken, expiresAt);
}
