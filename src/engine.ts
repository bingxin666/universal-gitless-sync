import { MAX_BATCH_FILES, MAX_FILE_BYTES, MAX_REQUEST_BYTES, SyncError } from "./model";
import type { Connection, Publication, RemoteChange, RemoteEntry, RemoteRepository, RemoteSnapshot } from "./model";
import { assertNoPathAliases, blobOid, foldPath, inManagedScope, isLfsPointer,
  isOid, isPortablePath, randomId, repositoryPath } from "./safety";

export interface LocalEntry { readonly path: string; readonly size: number }
export interface LocalVault {
  readonly configDir: string;
  list(): readonly LocalEntry[];
  read(path: string): Promise<Uint8Array | null>;
  /** Returns false instead of overwriting a different or concurrently edited file. */
  write(path: string, expected: Uint8Array | null, bytes: Uint8Array): Promise<boolean>;
}

export type PendingEffect = { readonly path: string; readonly after: string | null };
export interface Pending {
  readonly id: string;
  readonly parent: string;
  readonly repositoryId: string;
  readonly effects: readonly PendingEffect[];
  readonly publication?: Publication;
}
export interface SyncState {
  version: 1;
  repositoryId?: string;
  head?: string;
  anchors: [string, string][];
  pending?: Pending;
}
export interface StateStore {
  load(): Promise<SyncState>;
  save(state: SyncState): Promise<void>;
}
export const emptyState = (): SyncState => ({ version: 1, anchors: [] });

export interface PlannedChange {
  readonly path: string;
  readonly side: "pull" | "push";
  readonly local: string | null;
  readonly remote?: RemoteEntry;
  readonly size: number;
}
export interface BlockedPath { readonly path: string; readonly reason: string }
export interface SyncPlan {
  readonly snapshot: RemoteSnapshot;
  readonly initial: boolean;
  readonly items: readonly PlannedChange[];
  readonly blocked: readonly BlockedPath[];
  readonly pending?: Pending;
  readonly previouslyTracked: number;
}
export interface ApplyResult {
  readonly pulled: number;
  readonly uploaded: number;
  readonly skipped: number;
  readonly more: number;
  readonly publication?: Publication;
}

const MAX_MANAGED_FILES = 5_000;
const MAX_REMOTE_DELETES = 10;
const textExtension = /\.(md|txt)$/i;

/** The preview and apply use the same bounded batch, including deletion decisions. */
export function nextBatch(plan: SyncPlan, prefix: string, allowDeletes: boolean): {
  pulls: PlannedChange[]; pushes: PlannedChange[]; deletionAllowed: boolean; skippedDeletes: number;
} {
  const pulls = plan.items.filter(item => item.side === "pull").slice(0, MAX_BATCH_FILES);
  const candidates = plan.items.filter(item => item.side === "push");
  const deletions = candidates.filter(item => item.local === null).length;
  const tracked = Math.max(1, plan.previouslyTracked);
  const deletionAllowed = deletions > 0 && deletions < MAX_REMOTE_DELETES && deletions < tracked && deletions / tracked <= 0.2;
  const skippedDeletes = (allowDeletes && deletionAllowed) ? 0 : deletions;
  let budget = 4_096;
  const pushes: PlannedChange[] = [];
  for (const item of candidates) {
    if (item.local === null && skippedDeletes) continue;
    const cost = Math.ceil(item.size / 3) * 4 + (item.path.length + prefix.length) * 6 + 256;
    if (pushes.length >= MAX_BATCH_FILES || budget + cost > MAX_REQUEST_BYTES) break;
    pushes.push(item);
    budget += cost;
  }
  return { pulls, pushes, deletionAllowed, skippedDeletes };
}

export class SyncEngine {
  private busy = false;
  private latestPlan?: SyncPlan;
  private stopped = false;

  constructor(private readonly connection: Connection, private readonly remote: RemoteRepository,
    private readonly vault: LocalVault, private readonly store: StateStore) {}

  /** Stop new effects when the plugin is unloaded. Already issued network writes cannot be cancelled safely. */
  stop(): void { this.stopped = true; this.latestPlan = undefined; }

  private ensureRunning(suspended?: () => boolean): void {
    if (this.stopped || suspended?.()) throw new SyncError("cancelled", "同步已暂停；请回到前台重新打开预览。");
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.ensureRunning();
    if (this.busy) throw new SyncError("local", "已有同步任务在运行。");
    this.busy = true;
    try { return await fn(); } finally { this.busy = false; }
  }

  async preview(suspended?: () => boolean): Promise<SyncPlan> {
    return this.exclusive(async () => {
      this.latestPlan = undefined;
      const snapshot = await this.remote.snapshot();
      let state = await this.store.load();
      this.ensureRunning(suspended);
      this.verifyBinding(state, snapshot);
      if (state.head && state.head !== snapshot.head &&
        (!this.remote.isAncestor || !await this.remote.isAncestor(state.head, snapshot.head, snapshot.repository.id))) {
        throw new SyncError("conflict", "目标分支已更换或历史不可确认；为避免丢文件，已停止同步。请检查分支或重新绑定。");
      }
      state = await this.reconcile(state, snapshot);
      this.ensureRunning(suspended);
      const plan = await this.makePlan(snapshot, state, suspended);
      this.latestPlan = plan;
      return plan;
    });
  }

  /** A known staged commit can be detached explicitly. This never deletes its remote branch. */
  async forgetReview(id: string): Promise<void> {
    return this.exclusive(async () => {
      const state = await this.store.load();
      if (state.pending?.id !== id || state.pending.publication?.mode !== "review") {
        throw new SyncError("conflict", "只有已确认的待审提交才能解除跟踪；结果未知的写入不能直接重试。");
      }
      const cleared = { ...state };
      delete cleared.pending;
      await this.store.save(cleared);
      this.latestPlan = undefined;
    });
  }

  apply(plan: SyncPlan, options: { allowDeletes?: boolean; suspended?: () => boolean } = {}): Promise<ApplyResult> {
    return this.exclusive(async () => {
      if (plan !== this.latestPlan) throw new SyncError("conflict", "预览已经失效，请重新预览。");
      this.latestPlan = undefined;
      this.ensureRunning(options.suspended);
      let state = await this.store.load();
      const current = await this.remote.snapshot();
      this.ensureRunning(options.suspended);
      this.verifyBinding(state, current);
      if (current.head !== plan.snapshot.head || current.repository.id !== plan.snapshot.repository.id) {
        throw new SyncError("conflict", "远端分支已变化。没有应用旧计划，请重新预览。");
      }
      const live = await this.makePlan(current, state, options.suspended);
      if (!this.sameActions(plan.items, live.items)) throw new SyncError("conflict", "本地文件或待审状态已变化，请重新预览。");
      const anchors = new Map(state.anchors);
      // Only independently confirmed equal paths are advanced here; unresolved paths keep their baseline.
      for (const [path, oid] of this.equalAnchors.get(live) ?? []) {
        if (oid) anchors.set(path, oid); else anchors.delete(path);
      }
      state = { ...state, repositoryId: current.repository.id, head: current.head, anchors: [...anchors] };
      await this.store.save(state);
      let pulled = 0, uploaded = 0, skipped = 0;
      let publication: Publication | undefined;
      const batch = nextBatch(live, this.connection.prefix, options.allowDeletes === true);
      const { pulls } = batch;
      skipped += batch.skippedDeletes;

      for (const item of pulls) {
        this.ensureRunning(options.suspended);
        if (!item.remote) continue; // Incoming deletes are never part of the executable plan.
        const bytes = await this.verifiedRead(this.remote, item.remote);
        this.ensureRunning(options.suspended);
        const local = await this.checkedLocal(item.path, item.local, current.head);
        this.ensureRunning(options.suspended);
        if (local === undefined || !await this.vault.write(item.path, local, bytes)) {
          skipped++;
          continue;
        }
        anchors.set(item.path, item.remote.oid);
        state = { ...state, anchors: [...anchors] };
        await this.store.save(state);
        pulled++;
      }

      if (batch.pushes.length > 0) {
        if (state.pending || this.connection.access !== "write" || !current.repository.private) {
          throw new SyncError("permission", "当前发布未获准：请检查 OAuth 模式、仓库可见性和待审状态。");
        }
        const changes: RemoteChange[] = [];
        const effects: PendingEffect[] = [];
        for (const item of batch.pushes) {
          this.ensureRunning(options.suspended);
          const bytes = await this.checkedLocal(item.path, item.local, current.head);
          if (bytes === undefined) throw new SyncError("conflict", "本地文件刚刚发生变化，未发送写请求，请重新预览。");
          const path = repositoryPath(this.connection.prefix, item.path);
          changes.push({ path, before: item.remote, bytes: bytes ?? undefined });
          effects.push({ path, after: item.local });
        }
        this.ensureRunning(options.suspended);
        const pending: Pending = { id: randomId(), parent: current.head, repositoryId: current.repository.id, effects };
        state = { ...state, pending };
        await this.store.save(state);
        if (this.stopped || options.suspended?.()) {
          const unsent = { ...state }; delete unsent.pending;
          await this.store.save(unsent);
          throw new SyncError("cancelled", "同步已暂停，未发送远端写请求。");
        }
        try { publication = await this.remote.publish(current, changes, pending.id); }
        catch (error) {
          // Only adapter-classified, explicit rejection permits removing the send intent.
          if (error instanceof SyncError && ["auth", "permission", "config", "conflict", "not-found", "rate-limit"].includes(error.code)) {
            const rejected = { ...state }; delete rejected.pending;
            await this.store.save(rejected);
            throw error;
          }
          throw new SyncError("unknown-write", "远端写入结果未知。已保留记录；下次预览会核对提交，不会重复上传。");
        }
        await this.verifyPublication(publication, pending);
        state = await this.finalize(state, pending, publication);
        uploaded = effects.length;
      }
      return { pulled, uploaded, skipped, more: Math.max(0, live.items.length - pulled - uploaded - skipped), publication };
    });
  }

  private verifyBinding(state: SyncState, snapshot: RemoteSnapshot): void {
    if (!isOid(snapshot.head)) throw new SyncError("protocol", "远端分支没有有效的提交 ID。");
    if (state.repositoryId && state.repositoryId !== snapshot.repository.id) {
      throw new SyncError("conflict", "仓库身份已变化；请检查后重新绑定，不能沿用旧同步基线。");
    }
  }

  private async verifyPublication(publication: Publication, pending: Pending): Promise<void> {
    if (publication.mode !== this.remote.mode || !isOid(publication.oid)) throw new SyncError("unknown-write", "提交结果无法确认，已保留恢复记录。");
    const published = await this.remote.snapshot(publication.oid);
    if (published.repository.id !== pending.repositoryId || published.head !== publication.oid ||
      !this.hasEffects(published, pending.effects)) {
      throw new SyncError("unknown-write", "提交内容与计划不符，已保留恢复记录，不会自动重试。");
    }
  }

  private hasEffects(snapshot: RemoteSnapshot, effects: readonly PendingEffect[]): boolean {
    return effects.length > 0 && effects.every(effect => {
      const entry = snapshot.entries.get(effect.path);
      return effect.after === null ? entry === undefined : entry?.kind === "file" && entry.oid === effect.after;
    });
  }

  private async finalize(state: SyncState, pending: Pending, publication: Publication): Promise<SyncState> {
    if (publication.mode === "review") {
      const next = { ...state, pending: { ...pending, publication } };
      await this.store.save(next);
      return next;
    }
    const anchors = new Map(state.anchors);
    this.recordEffects(anchors, pending.effects);
    const next = { ...state, head: publication.oid, anchors: [...anchors] };
    delete next.pending;
    await this.store.save(next);
    return next;
  }

  private recordEffects(anchors: Map<string, string>, effects: readonly PendingEffect[]): void {
    for (const effect of effects) {
      const path = this.connection.prefix ? effect.path.slice(this.connection.prefix.length + 1) : effect.path;
      if (effect.after) anchors.set(path, effect.after); else anchors.delete(path);
    }
  }

  private async reconcile(state: SyncState, snapshot: RemoteSnapshot): Promise<SyncState> {
    let pending = state.pending;
    if (!pending) return state;
    if (pending.repositoryId !== snapshot.repository.id) throw new SyncError("conflict", "恢复记录属于另一个仓库，已暂停同步。");
    if (!pending.publication) {
      const found = await this.remote.findPublication(pending.id, pending.parent, pending.repositoryId);
      if (!found) return state;
      await this.verifyPublication(found, pending);
      if (found.mode === "direct" && found.oid !== snapshot.head &&
        (!this.remote.isAncestor || !await this.remote.isAncestor(found.oid, snapshot.head, pending.repositoryId))) {
        throw new SyncError("conflict", "恢复期间远端分支已变化。未清除写入记录，请重新预览。");
      }
      state = await this.finalize(state, pending, found);
      pending = state.pending;
      if (!pending) return state;
    }
    if (pending.publication?.mode === "review" && this.hasEffects(snapshot, pending.effects)) {
      const anchors = new Map(state.anchors);
      this.recordEffects(anchors, pending.effects);
      const next = { ...state, head: snapshot.head, anchors: [...anchors] };
      delete next.pending;
      await this.store.save(next);
      return next;
    }
    return state;
  }

  private readonly equalAnchors = new WeakMap<SyncPlan, Map<string, string | null>>();

  private async makePlan(snapshot: RemoteSnapshot, state: SyncState, suspended?: () => boolean): Promise<SyncPlan> {
    const locals = new Map(this.vault.list().map(e => [e.path, e]));
    const remotes = this.project(snapshot);
    assertNoPathAliases(new Set([...locals.keys(), ...remotes.keys()]));
    const anchors = new Map(state.anchors);
    const equal = new Map<string, string | null>();
    const items: PlannedChange[] = [];
    const blocked: BlockedPath[] = [];
    const inventory = [...new Set([...locals.keys(), ...remotes.keys(), ...anchors.keys()])].filter(p => inManagedScope(p, this.vault.configDir)).sort();
    if (inventory.length > MAX_MANAGED_FILES) throw new SyncError("limit", `首版每个绑定最多检查 ${MAX_MANAGED_FILES} 个文件。`);
    for (const path of inventory) {
      this.ensureRunning(suspended);
      const r = remotes.get(path), l = locals.get(path);
      if (!isPortablePath(path) || r?.kind === "unsupported" || (l && l.size > MAX_FILE_BYTES) || (r?.size !== undefined && r.size > MAX_FILE_BYTES)) {
        blocked.push({ path, reason: "不支持的路径、对象类型或文件大小。" }); continue;
      }
      const bytes = l ? await this.vault.read(path) : null;
      this.ensureRunning(suspended);
      if ((l && !bytes) || (bytes && (bytes.length > MAX_FILE_BYTES || isLfsPointer(bytes)))) {
        blocked.push({ path, reason: "无法读取本地文件，或文件是 LFS 指针/超出大小限制。" }); continue;
      }
      const b = anchors.get(path) ?? null;
      const local = bytes ? await blobOid(bytes, snapshot.head) : null;
      const remote = r?.oid ?? null;
      if (local === remote) { equal.set(path, local); continue; }
      if ((b === null || local === b) && local === null && r) {
        items.push({ path, side: "pull", local, remote: r, size: r.size ?? 0 }); continue;
      }
      if (local === b && r && remote !== b) {
        if (textExtension.test(path)) items.push({ path, side: "pull", local, remote: r, size: r.size ?? 0 });
        else blocked.push({ path, reason: "远端附件有更新：首版不原地覆盖附件，请先手动备份并协调两端。" });
        continue;
      }
      if (local === b && remote === null) {
        blocked.push({ path, reason: "远端已删除：首版不会自动删除本地文件，请自行备份和决定是否保留。" }); continue;
      }
      if (remote === b && local !== b) {
        if (this.connection.access !== "write" || !snapshot.repository.private || state.pending) {
          blocked.push({ path, reason: state.pending ? "已有待审或未知提交，暂停新的上传。" : "当前只读；不会上传到公开仓库或使用只读授权。" });
        } else if (state.head || local !== null) {
          items.push({ path, side: "push", local, remote: r, size: bytes?.length ?? 0 });
        }
        continue;
      }
      blocked.push({ path, reason: "本地和远端都改变，未覆盖任一版本；请手工比较后使两端一致。" });
    }
    const result = { snapshot, initial: !state.head, items, blocked, pending: state.pending, previouslyTracked: anchors.size };
    this.equalAnchors.set(result, equal);
    return result;
  }

  private project(snapshot: RemoteSnapshot): Map<string, RemoteEntry> {
    const prefix = this.connection.prefix;
    const result = new Map<string, RemoteEntry>();
    for (const entry of snapshot.entries.values()) {
      if (!prefix) { result.set(entry.path, entry); continue; }
      const p = foldPath(entry.path), root = foldPath(prefix);
      if (p === root || root.startsWith(p + "/") || (p.startsWith(root + "/") && !entry.path.startsWith(prefix + "/"))) {
        throw new SyncError("conflict", "同步目录与远端文件或其他大小写的目录冲突。");
      }
      if (entry.path.startsWith(prefix + "/")) result.set(entry.path.slice(prefix.length + 1), entry);
    }
    return result;
  }

  private sameActions(a: readonly PlannedChange[], b: readonly PlannedChange[]): boolean {
    return a.length === b.length && a.every((first, index) => {
      const second = b[index];
      return second && first.path === second.path && first.side === second.side && first.local === second.local && first.remote?.oid === second.remote?.oid;
    });
  }

  private async verifiedRead(remote: RemoteRepository, entry: RemoteEntry): Promise<Uint8Array> {
    const bytes = await remote.read(entry);
    if (bytes.length > MAX_FILE_BYTES || (entry.size !== undefined && bytes.length !== entry.size)) {
      throw new SyncError("limit", "远端对象大小无效或超过客户端上限。");
    }
    if (await blobOid(bytes, entry.oid) !== entry.oid || isLfsPointer(bytes)) {
      throw new SyncError("protocol", "远端对象哈希不符或是 LFS 指针，未应用本地写入。");
    }
    return bytes;
  }

  private async checkedLocal(path: string, expected: string | null, head: string): Promise<Uint8Array | null | undefined> {
    const current = await this.vault.read(path);
    if (expected === null) return current === null ? null : undefined;
    if (!current || current.length > MAX_FILE_BYTES || isLfsPointer(current)) return undefined;
    return await blobOid(current, head) === expected ? current : undefined;
  }
}
