import type { App } from "obsidian";
import type { CredentialStorage, OAuthCredentials } from "./auth";
import { emptyState } from "./engine";
import type { Pending, StateStore, SyncState } from "./engine";
import { MAX_BATCH_FILES, SyncError } from "./model";
import type { Connection, Publication } from "./model";
import { inManagedScope, isOid, isPortablePath, sha256Text } from "./safety";

export async function bindingKeys(connection: Connection): Promise<{ state: string; auth: string }> {
  const binding = [connection.provider, connection.baseUrl, connection.repository.toLowerCase(), connection.branch, connection.prefix];
  const authorization = [...binding, connection.clientId, connection.access];
  // The old GitLab grant covered REST only. Require a new grant and preview for
  // direct writes, but keep the same baseline and journal (including old MR writes).
  if (connection.provider === "gitlab" && connection.access === "write") authorization.push("gitlab-conditional-push-v1");
  const [state, auth] = await Promise.all([
    sha256Text(JSON.stringify(binding)),
    sha256Text(JSON.stringify(authorization)),
  ]);
  return { state, auth };
}

export class ObsidianCredentials implements CredentialStorage {
  constructor(private readonly app: App, private readonly id: string) {}

  async load(): Promise<OAuthCredentials | null> {
    const raw = this.app.secretStorage.getSecret(this.id);
    if (!raw) return null;
    try { return JSON.parse(raw) as OAuthCredentials; }
    catch { throw new SyncError("auth", "本地 OAuth 会话无法读取，请断开连接后重新授权。"); }
  }

  async save(credentials: OAuthCredentials): Promise<void> {
    this.app.secretStorage.setSecret(this.id, JSON.stringify(credentials));
  }

  async clear(): Promise<void> {
    this.app.secretStorage.setSecret(this.id, "");
  }
}

type Item = Record<string, unknown>;
function object(v: unknown): Item | null { return v && typeof v === "object" && !Array.isArray(v) ? v as Item : null; }
function repositoryId(v: unknown): v is string { return typeof v === "string" && v.length > 0 && v.length <= 128; }
function txnId(v: unknown): v is string { return typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v); }

function reviewUrl(url: unknown, connection: Connection): string | undefined {
  if (typeof url !== "string" || connection.provider !== "gitlab") return undefined;
  try {
    const target = new URL(url);
    const base = new URL(connection.baseUrl);
    if (target.origin !== base.origin || target.username || target.password || target.hash ||
      !target.pathname.startsWith(base.pathname.replace(/\/$/, "") + "/") ||
      !target.pathname.endsWith("/-/merge_requests/new")) return undefined;
    return target.toString();
  } catch { return undefined; }
}

function readPublication(value: unknown, connection: Connection): Publication | null {
  const p = object(value);
  if (!p || p.mode !== "review" || connection.provider !== "gitlab" || !isOid(p.oid)) return null;
  return { mode: p.mode, oid: p.oid, reviewUrl: reviewUrl(p.reviewUrl, connection) };
}

function readPending(value: unknown, connection: Connection, configDir: string): Pending | null {
  const p = object(value);
  if (!p || !txnId(p.id) || !isOid(p.parent) || !repositoryId(p.repositoryId) ||
    !Array.isArray(p.effects) || !p.effects.length || p.effects.length > MAX_BATCH_FILES) return null;
  const effects = [];
  const afterPaths = new Set<string>();
  for (const val of p.effects as unknown[]) {
    const e = object(val);
    if (!e || typeof e.path !== "string" || !isPortablePath(e.path) ||
      (e.after !== null && !isOid(e.after)) || afterPaths.has(e.path)) return null;
    if (connection.prefix && !e.path.startsWith(connection.prefix + "/")) return null;
    const relative = connection.prefix ? e.path.slice(connection.prefix.length + 1) : e.path;
    if (!inManagedScope(relative, configDir)) return null;
    afterPaths.add(e.path);
    effects.push({ path: e.path, after: e.after });
  }
  const publication = p.publication === undefined ? undefined : readPublication(p.publication, connection);
  if (publication === null) return null;
  const expectedOid = p.expectedOid;
  if (expectedOid !== undefined && (connection.provider !== "gitlab" || !isOid(expectedOid) ||
    expectedOid.length !== 40 || p.parent.length !== 40 || expectedOid === p.parent || /^0+$/.test(expectedOid) || publication)) return null;
  return { id: p.id, parent: p.parent, repositoryId: p.repositoryId, effects, publication, expectedOid };
}

/** Obsidian's per-vault device-local store, not synced with the project or config. */
export class ObsidianState implements StateStore {
  private readonly name: string;
  constructor(private readonly app: App, private readonly connection: Connection, key: string) {
    this.name = "universal-gitless-sync-state-v1-" + key;
  }

  async load(): Promise<SyncState> {
    const value: unknown = this.app.loadLocalStorage(this.name);
    if (value === null || value === undefined) return emptyState();
    const s = object(value);
    const invalid = () => new SyncError("local", "本机同步记录损坏。未尝试覆盖记录或发布；请检查后显式重置本机基线。");
    if (!s || s.version !== 1 || !Array.isArray(s.anchors) || s.anchors.length > 5_000 ||
      (s.repositoryId !== undefined && !repositoryId(s.repositoryId)) || (s.head !== undefined && !isOid(s.head))) throw invalid();
    if (typeof s.head === "string" !== (typeof s.repositoryId === "string")) throw invalid();
    const anchors: [string, string][] = [];
    const paths = new Set<string>();
    const config = this.app.vault.configDir;
    for (const row of s.anchors as unknown[]) {
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" || !isPortablePath(row[0]) ||
        !inManagedScope(row[0], config) || !isOid(row[1]) || paths.has(row[0])) throw invalid();
      anchors.push([row[0], row[1]]);
      paths.add(row[0]);
    }
    const pending = s.pending === undefined ? undefined : readPending(s.pending, this.connection, config);
    if (pending === null || (pending && pending.repositoryId !== s.repositoryId) || (!s.head && anchors.length)) throw invalid();
    const init = s.initialization === undefined ? undefined : object(s.initialization);
    if (init === null || (init && (!repositoryId(init.repositoryId) || s.head || s.repositoryId || pending || anchors.length))) throw invalid();
    const initialization = init ? { repositoryId: init.repositoryId as string } : undefined;
    const approval = s.foregroundApproval;
    if (approval !== undefined && (typeof approval !== "string" || !/^[a-f0-9]{64}$/.test(approval) || !s.head || init)) throw invalid();
    return { version: 1, head: s.head as string | undefined, repositoryId: s.repositoryId as string | undefined, anchors,
      pending, initialization, foregroundApproval: approval as string | undefined };
  }

  async save(state: SyncState): Promise<void> {
    try { this.app.saveLocalStorage(this.name, state); }
    catch { throw new SyncError("local", "无法写入本机同步日志，未继续执行写操作。"); }
  }

  reset(): void { this.app.saveLocalStorage(this.name, null); }
}
