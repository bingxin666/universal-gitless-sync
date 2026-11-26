export type ProviderId = "github" | "gitlab";
export type AccessMode = "read" | "write";

/** Validated, canonical and never contains a credential. */
export interface Connection {
  readonly provider: ProviderId;
  /** GitHub.com, or the GitLab installation root, including any deployment subpath. */
  readonly baseUrl: string;
  readonly repository: string;
  readonly branch: string;
  /** A repository directory, with neither a leading nor a trailing slash. */
  readonly prefix: string;
  readonly clientId: string;
  readonly access: AccessMode;
}

export interface RepoIdentity {
  readonly id: string;
  readonly path: string;
  readonly private: boolean;
  readonly webUrl: string;
}

export interface RemoteEntry {
  readonly path: string;
  readonly oid: string;
  readonly kind: "file" | "unsupported";
  readonly size?: number;
}

export interface RemoteSnapshot {
  readonly repository: RepoIdentity;
  readonly head: string;
  /** The complete tree inventory for the pinned commit. Directories can be implicit. */
  readonly entries: ReadonlyMap<string, RemoteEntry>;
}

export interface RemoteChange {
  readonly path: string;
  readonly before?: RemoteEntry;
  /** Missing means delete, including for empty files, where bytes must be present. */
  readonly bytes?: Uint8Array;
}

export interface Publication {
  readonly mode: "direct" | "review";
  readonly oid: string;
  /** Only for review publications, on the already validated instance. */
  readonly reviewUrl?: string;
}

export interface RemoteRepository {
  readonly mode: "direct" | "review";
  snapshot(oid?: string): Promise<RemoteSnapshot>;
  read(entry: RemoteEntry): Promise<Uint8Array>;
  publish(snapshot: RemoteSnapshot, changes: readonly RemoteChange[], id: string): Promise<Publication>;
  /** Return positive evidence only; null does not imply a previous write failed. */
  findPublication(id: string, parent: string, repositoryId: string): Promise<Publication | null>;
  /** True only for verified reachability of ancestor from the pinned head. */
  isAncestor?(ancestor: string, head: string, repositoryId: string): Promise<boolean>;
}

export interface HttpRequest {
  readonly url: string;
  readonly method?: "GET" | "POST" | "HEAD";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Resource budget: the transport must refuse larger bodies when possible. */
  readonly limit?: number;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bytes: Uint8Array;
}

export interface Transport {
  send(request: HttpRequest): Promise<HttpResponse>;
}

export type ErrorCode = "config" | "auth" | "permission" | "not-found" | "conflict" |
  "rate-limit" | "limit" | "protocol" | "network" | "unknown-write" | "local" | "cancelled";

/** Messages are user-facing and must not contain tokens, bodies or sensitive URLs. */
export class SyncError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = "SyncError";
  }
}

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
export const MAX_BATCH_FILES = 50;
export const MAX_TREE_ENTRIES = 60_000;
export const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;

export function header(response: HttpResponse, name: string): string | undefined {
  const lower = name.toLowerCase();
  return Object.entries(response.headers).find(([key]) => key.toLowerCase() === lower)?.[1];
}

export function decodeJson(response: HttpResponse): unknown {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(response.bytes);
    return JSON.parse(text) as unknown;
  } catch {
    throw new SyncError("protocol", "服务器返回的内容不是有效的 JSON。");
  }
}

export function retryAfter(response: HttpResponse, now = Date.now()): number | undefined {
  const value = header(response, "retry-after")?.trim();
  if (value && /^\d+$/.test(value)) return Math.min(Number(value) * 1000, 86_400_000);
  const date = value ? Date.parse(value) : NaN;
  if (Number.isFinite(date)) return Math.max(0, date - now);
  const reset = header(response, "x-ratelimit-reset");
  if (reset && /^\d+$/.test(reset)) return Math.max(0, Number(reset) * 1000 - now);
  return undefined;
}
