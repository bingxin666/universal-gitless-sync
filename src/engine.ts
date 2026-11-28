import { INITIALIZATION_CONTENT, INITIALIZATION_PATH, MAX_BATCH_CONTENT_BYTES, MAX_BATCH_FILES, MAX_FILE_BYTES, MAX_REQUEST_BYTES, SyncError } from "./model";
import type { Connection, EmptyRemote, Publication, RemoteChange, RemoteEntry, RemoteRepository, RemoteSnapshot } from "./model";
import { assertNoPathAliases, blobOid, foldPath, inManagedScope, isLfsPointer,
  isOid, isPortablePath, randomId, repositoryPath } from "./safety";

export interface LocalEntry { readonly path: string; readonly size: number }
export interface LocalVault {
  readonly configDir: string;
  list(): readonly LocalEntry[];
  read(path: string): Promise<Uint8Array | null>;
  /** Avoid fetching a download we cannot safely apply to an open editor yet. */
  isPullDeferred?(path: string): boolean;
  /** Returns false instead of overwriting a different or concurrently edited file. */
  write(path: string, expected: Uint8Array | null, bytes: Uint8Array, canWrite?: () => boolean): Promise<boolean>;
}

export type PendingEffect = { readonly path: string; readonly after: string | null };
export interface Pending {
  readonly id: string;
  readonly parent: string;
  readonly repositoryId: string;
  readonly effects: readonly PendingEffect[];
  /** Exact candidate when the adapter assembled the Git commit before publishing. */
  readonly expectedOid?: string;
  readonly publication?: Publication;
}
export interface SyncState {
  version: 1;
  repositoryId?: string;
  head?: string;
  anchors: [string, string][];
  pending?: Pending;
  /** Only a fixed, create-only seed is permitted while a bootstrap attempt is unresolved. */
  initialization?: { readonly repositoryId: string };
  /** Explicit first-sync approval for this exact repository, scope, and OAuth client/mode. */
  foregroundApproval?: string;
}
export interface StateStore {
  load(): Promise<SyncState>;
  save(state: SyncState): Promise<void>;
}
export const emptyState = (): SyncState => ({ version: 1, anchors: [] });

export function isForegroundApproved(state: SyncState, approval: string): boolean {
  return Boolean(state.head && state.repositoryId && !state.initialization && state.foregroundApproval === approval);
}

export interface PlannedChange {
  readonly path: string;
  readonly side: "pull" | "push";
  readonly local: string | null;
  readonly remote?: RemoteEntry;
  readonly size: number;
  readonly deferred?: boolean;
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
export type ConnectionPreview = { readonly kind: "sync"; readonly plan: SyncPlan } |
  { readonly kind: "empty"; readonly target: EmptyRemote; readonly retry: boolean };

export interface ApplyResult {
  readonly pulled: number;
  readonly uploaded: number;
  readonly skipped: number;
  readonly more: number;
  readonly morePulls: boolean;
  readonly morePushes: boolean;
  readonly publication?: Publication;
}

interface ForegroundOptions {
  readonly approval: string;
  readonly mayUpload: () => boolean;
  readonly suspended?: () => boolean;
}

export interface ForegroundSyncResult {
  readonly plan: SyncPlan;
  readonly result: ApplyResult;
}

interface ApplyOptions {
  readonly allowDeletes?: boolean;
  readonly confirmForeground?: string;
  readonly suspended?: () => boolean;
}

const MAX_MANAGED_FILES = 5_000;
const MAX_REMOTE_DELETES = 10;
const textExtension = /\.(md|txt)$/i;

/** The preview and apply use the same bounded batch, including deletion decisions. */
export function nextBatch(plan: SyncPlan, prefix: string, allowDeletes: boolean, includeUploads = true): {
  pulls: PlannedChange[]; pushes: PlannedChange[]; deferredPulls: PlannedChange[];
  deletionAllowed: boolean; skippedDeletes: number;
} {
  const incoming = plan.items.filter(item => item.side === "pull" && !item.deferred);
  const deferredPulls = plan.items.filter(item => item.side === "pull" && item.deferred);
  const candidates = includeUploads ? plan.items.filter(item => item.side === "push") : [];
  const deletions = candidates.filter(item => item.local === null).length;
  const tracked = Math.max(1, plan.previouslyTracked);
  const deletionAllowed = deletions > 0 && deletions < MAX_REMOTE_DELETES && deletions < tracked && deletions / tracked <= 0.2;
  const skippedDeletes = (allowDeletes && deletionAllowed) ? 0 : deletions;
  // Reserve slots in both directions when both have work; the cap is for the whole batch.
  const pushSlots = MAX_BATCH_FILES - Math.min(incoming.length, Math.floor(MAX_BATCH_FILES / 2));
  let envelope = 4_096, raw = 0;
  const pushes: PlannedChange[] = [];
  for (const item of candidates) {
    if (item.local === null && skippedDeletes) continue;
    const cost = Math.ceil(item.size / 3) * 4 + (item.path.length + prefix.length) * 6 + 256;
    if (pushes.length >= pushSlots || raw + item.size > MAX_BATCH_CONTENT_BYTES || envelope + cost > MAX_REQUEST_BYTES) break;
    pushes.push(item);
    raw += item.size;
    envelope += cost;
  }
  const pulls = incoming.slice(0, MAX_BATCH_FILES - pushes.length);
  return { pulls, pushes, deferredPulls, deletionAllowed, skippedDeletes };
}

export class SyncEngine {
  private busy = false;
  private latestPlan?: SyncPlan;
  private latestInitialization?: EmptyRemote;
  private stopped = false;

  constructor(private readonly connection: Connection, private readonly remote: RemoteRepository,
    private readonly vault: LocalVault, private readonly store: StateStore) {}

  /** Stop new effects when the plugin is unloaded. Already issued network writes cannot be cancelled safely. */
  stop(): void {
    this.stopped = true;
    this.latestPlan = undefined;
    this.latestInitialization = undefined;
  }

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
      this.latestInitialization = undefined;
      const state = await this.store.load();
      return this.preparePreview(await this.remote.snapshot(), state, suspended);
    });
  }

  /** Detecting an empty remote never modifies it. Only a confirmed action may initialize it. */
  async previewConnection(suspended?: () => boolean): Promise<ConnectionPreview> {
    return this.exclusive(async () => {
      this.latestPlan = undefined;
      this.latestInitialization = undefined;
      const state = await this.store.load();
      let snapshot: RemoteSnapshot;
      try { snapshot = await this.remote.snapshot(); }
      catch (error) {
        if (!(error instanceof SyncError) || !["not-found", "conflict"].includes(error.code) ||
          !this.remote.detectEmpty || !this.remote.initialize || state.head || state.repositoryId || state.pending) throw error;
        this.ensureRunning(suspended);
        const target = await this.remote.detectEmpty();
        this.ensureRunning(suspended);
        if (!target) throw error;
        this.checkInitialization(state, target);
        this.latestInitialization = target;
        return { kind: "empty", target, retry: state.initialization !== undefined };
      }
      return { kind: "sync", plan: await this.preparePreview(snapshot, state, suspended) };
    });
  }

  async initializeEmpty(target: EmptyRemote, suspended?: () => boolean): Promise<SyncPlan> {
    return this.exclusive(async () => {
      if (target !== this.latestInitialization || !this.remote.detectEmpty || !this.remote.initialize) {
        throw new SyncError("conflict", "空仓确认已失效，请重新核对远端。");
      }
      this.latestInitialization = undefined;
      this.ensureRunning(suspended);
      const state = await this.store.load();
      const fresh = await this.remote.detectEmpty();
      this.ensureRunning(suspended);
      if (!fresh || fresh.repository.id !== target.repository.id || fresh.branch !== target.branch) {
        throw new SyncError("conflict", "远端在确认后已变化。未写入，请重新预览。");
      }
      this.checkInitialization(state, fresh);
      const journaled = { ...state, initialization: { repositoryId: fresh.repository.id } };
      await this.store.save(journaled);
      if (this.stopped || suspended?.()) {
        await this.store.save(state);
        throw new SyncError("cancelled", "已暂停，未发送初始化请求。");
      }
      let oid: string;
      let sent = false;
      try {
        oid = await this.remote.initialize(fresh, () => {
          this.ensureRunning(suspended);
          sent = true;
        });
      } catch (error) {
        if (!sent || this.definiteRejection(error)) {
          await this.store.save(state);
          throw error;
        }
        throw this.unknownInitialization();
      }
      let snapshot: RemoteSnapshot;
      try {
        if (!isOid(oid)) throw this.unknownInitialization();
        const seed = await this.remote.snapshot(oid);
        const marker = seed.entries.get(INITIALIZATION_PATH);
        const expected = await blobOid(new TextEncoder().encode(INITIALIZATION_CONTENT), oid);
        if (seed.head !== oid || seed.repository.id !== target.repository.id || seed.entries.size !== 1 ||
          marker?.kind !== "file" || marker.oid !== expected) throw this.unknownInitialization();
        snapshot = await this.remote.snapshot();
        this.verifyBinding(journaled, snapshot);
        if (snapshot.head !== oid && (!this.remote.isAncestor ||
          !await this.remote.isAncestor(oid, snapshot.head, target.repository.id))) throw this.unknownInitialization();
      } catch { throw this.unknownInitialization(); }
      return this.preparePreview(snapshot, journaled, suspended);
    });
  }

  private unknownInitialization(): SyncError {
    return new SyncError("unknown-write", "首个提交结果未确认。记录已保留；重新预览会先核对分支，不会自动重发。");
  }

  private checkInitialization(state: SyncState, target: EmptyRemote): void {
    if (state.head || state.repositoryId || state.pending || state.anchors.length || target.branch !== this.connection.branch ||
      (state.initialization && state.initialization.repositoryId !== target.repository.id)) {
      throw new SyncError("conflict", "空仓与本机绑定或初始化记录不一致，未写入。");
    }
    if (this.connection.access !== "write" || !target.repository.private) {
      throw new SyncError("permission", "只有读写授权的私有空仓可在插件内初始化；请在平台上初始化后重新预览。");
    }
  }

  private async preparePreview(snapshot: RemoteSnapshot, initial: SyncState, suspended?: () => boolean): Promise<SyncPlan> {
    const state = await this.prepareState(snapshot, initial, suspended);
    const plan = await this.makePlan(snapshot, state, suspended);
    this.latestPlan = plan;
    return plan;
  }

  private async prepareState(snapshot: RemoteSnapshot, state: SyncState, suspended?: () => boolean): Promise<SyncState> {
    this.ensureRunning(suspended);
    this.verifyBinding(state, snapshot);
    if (state.head && state.head !== snapshot.head &&
      (!this.remote.isAncestor || !await this.remote.isAncestor(state.head, snapshot.head, snapshot.repository.id))) {
      throw new SyncError("conflict", "目标分支已更换或历史不可确认；为避免丢文件，已停止同步。请检查分支或重新绑定。");
    }
    // A newly initialized branch has no baseline. Only an explicit apply can approve it.
    this.ensureRunning(suspended);
    const reconciled = await this.reconcile(state, snapshot);
    this.ensureRunning(suspended);
    return reconciled;
  }

  private definiteRejection(error: unknown): error is SyncError {
    // Preflight failures never cross beforeSend. After it, require a definite
    // rejection (for example, HTTP 413) instead of assuming no write occurred.
    return error instanceof SyncError && ["auth", "permission", "conflict", "not-found", "rate-limit", "limit"].includes(error.code);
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

  apply(plan: SyncPlan, options: ApplyOptions = {}): Promise<ApplyResult> {
    return this.exclusive(async () => {
      if (plan !== this.latestPlan) throw new SyncError("conflict", "预览已经失效，请重新预览。");
      this.latestPlan = undefined;
      this.ensureRunning(options.suspended);
      const state = await this.store.load();
      const current = await this.remote.snapshot();
      this.ensureRunning(options.suspended);
      this.verifyBinding(state, current);
      if (current.head !== plan.snapshot.head || current.repository.id !== plan.snapshot.repository.id) {
        throw new SyncError("conflict", "远端分支已变化。没有应用旧计划，请重新预览。");
      }
      const live = await this.makePlan(current, state, options.suspended);
      if (!this.sameActions(plan.items, live.items)) throw new SyncError("conflict", "本地文件或待审状态已变化，请重新预览。");
      return this.executePlan(plan, live, current, state, options);
    });
  }

  syncForeground(options: ForegroundOptions): Promise<ForegroundSyncResult> {
    return this.exclusive(async () => {
      this.ensureRunning(options.suspended);
      const initial = await this.store.load();
      if (!isForegroundApproved(initial, options.approval)) {
        throw new SyncError("config", "请先确认此仓库、分支和同步范围的首次预览。");
      }
      this.latestPlan = undefined;
      this.latestInitialization = undefined;
      this.ensureRunning(options.suspended);
      const snapshot = await this.remote.snapshot();
      const state = await this.prepareState(snapshot, initial, options.suspended);
      const plan = await this.makePlan(snapshot, state, options.suspended, options.mayUpload());
      const result = await this.executePlan(plan, plan, snapshot, state, { suspended: options.suspended, mayUpload: options.mayUpload });
      return { plan, result };
    });
  }

  private async executePlan(plan: SyncPlan, live: SyncPlan, current: RemoteSnapshot, state: SyncState,
    options: ApplyOptions & { readonly mayUpload?: () => boolean }): Promise<ApplyResult> {
    const anchors = new Map(state.anchors);
    let changed = state.head !== current.head || state.repositoryId !== current.repository.id || Boolean(state.initialization);
    this.ensureRunning(options.suspended);
    for (const [path, oid] of this.equalAnchors.get(live) ?? []) {
      if (oid && anchors.get(path) !== oid) { anchors.set(path, oid); changed = true; }
      else if (oid === null && anchors.delete(path)) changed = true;
    }
    state = { ...state, repositoryId: current.repository.id, head: current.head, anchors: [...anchors] };
    delete state.initialization;
    if (changed || options.mayUpload === undefined) await this.store.save(state);
    let pulled = 0, uploaded = 0;
    let publication: Publication | undefined;
    const canRun = () => !this.stopped && !options.suspended?.();
    // An explicit preview's deferred paths stay outside its approved batch.
    const batch = nextBatch(plan, this.connection.prefix, options.allowDeletes === true, options.mayUpload?.() !== false);
    let skipped = batch.skippedDeletes + batch.deferredPulls.length;
    for (const item of batch.pulls) {
      this.ensureRunning(options.suspended);
      if (!item.remote || this.vault.isPullDeferred?.(item.path)) { skipped++; continue; }
      const bytes = await this.verifiedRead(this.remote, item.remote);
      this.ensureRunning(options.suspended);
      const local = await this.checkedLocal(item.path, item.local, current.head);
      this.ensureRunning(options.suspended);
      if (local === undefined || !await this.vault.write(item.path, local, bytes, canRun)) { skipped++; continue; }
      anchors.set(item.path, item.remote.oid);
      state = { ...state, anchors: [...anchors] };
      await this.store.save(state);
      pulled++;
    }

    if (batch.pushes.length > 0 && options.mayUpload?.() !== false) {
      const out = await this.publishBatch(current, batch.pushes, state, options);
      if (out) {
        ({ state, publication } = out);
        uploaded = batch.pushes.length;
      }
    }
    if (options.confirmForeground && options.confirmForeground !== state.foregroundApproval) {
      this.ensureRunning(options.suspended);
      await this.store.save({ ...state, foregroundApproval: options.confirmForeground });
    }
    return {
      pulled, uploaded, skipped, publication,
      more: Math.max(0, live.items.length - pulled - uploaded - skipped),
      morePulls: pulled > 0 && live.items.filter(item => item.side === "pull" && !item.deferred).length > batch.pulls.length,
      morePushes: uploaded > 0 && publication?.mode === "direct" && options.mayUpload?.() !== false &&
        live.items.filter(item => item.side === "push" && item.local !== null).length > batch.pushes.length,
    };
  }

  private async publishBatch(current: RemoteSnapshot, items: readonly PlannedChange[], state: SyncState,
    options: ApplyOptions & { readonly mayUpload?: () => boolean }): Promise<{ state: SyncState; publication: Publication } | undefined> {
    if (state.pending || this.connection.access !== "write" || !current.repository.private) {
      throw new SyncError("permission", "当前发布未获准：请检查 OAuth 模式、仓库可见性和待审状态。");
    }
    const changedDuringQuiet = new Error();
    const changes: RemoteChange[] = [];
    const effects: PendingEffect[] = [];
    for (const item of items) {
      this.ensureRunning(options.suspended);
      if (options.mayUpload?.() === false) return;
      const bytes = await this.checkedLocal(item.path, item.local, current.head);
      if (bytes === undefined) {
        if (options.mayUpload?.() === false) return;
        throw new SyncError("conflict", "本地文件刚刚发生变化，未发送写请求，请重新预览。");
      }
      const path = repositoryPath(this.connection.prefix, item.path);
      changes.push({ path, before: item.remote, bytes: bytes ?? undefined });
      effects.push({ path, after: item.local });
    }
    this.ensureRunning(options.suspended);
    if (options.mayUpload?.() === false) return;
    let pending: Pending = { id: randomId(), parent: current.head, repositoryId: current.repository.id, effects };
    let journal: SyncState | undefined;
    let sent = false;
    let publication: Publication;
    try {
      this.ensureRunning(options.suspended);
      if (options.mayUpload?.() === false) throw changedDuringQuiet;
      publication = await this.remote.publish(current, changes, pending.id, async expectedOid => {
        if (journal) throw new SyncError("unknown-write", "拒绝重发这一批同步请求。");
        this.ensureRunning(options.suspended);
        if (options.mayUpload?.() === false) throw changedDuringQuiet;
        const needsOid = this.connection.provider === "gitlab" && this.remote.mode === "direct";
        if (needsOid || expectedOid !== undefined) {
          if (!needsOid || !isOid(expectedOid) || expectedOid.length !== 40 || pending.parent.length !== 40 ||
            expectedOid === pending.parent || /^0+$/.test(expectedOid)) {
            throw new SyncError("local", "直推提交编号缺失或无效，未发送请求。");
          }
          pending = { ...pending, expectedOid };
        }
        journal = { ...state, pending };
        await this.store.save(journal);
        // Last check after preflight and journaling, so a missed edit event cannot silently send stale bytes.
        for (const item of items) {
          if (await this.checkedLocal(item.path, item.local, current.head) === undefined) {
            if (options.mayUpload?.() === false) throw changedDuringQuiet;
            throw new SyncError("conflict", "本地文件在发送前发生变化，未上传这批内容。");
          }
          this.ensureRunning(options.suspended);
          if (options.mayUpload?.() === false) throw changedDuringQuiet;
        }
        sent = true;
      });
    } catch (error) {
      if (!sent || this.definiteRejection(error)) {
        if (journal) await this.store.save(state);
        if (error === changedDuringQuiet) return;
        throw error;
      }
      throw new SyncError("unknown-write", "远端写入结果未知。已保留记录；下次同步会核对提交，不会重复上传。");
    }
    if (!journal || !sent) throw new SyncError("unknown-write", "远端报告提交但未经过写入确认，不能更新本机基线。");
    await this.verifyPublication(publication, pending);
    return { state: await this.finalize(journal, pending, publication), publication };
  }

  private verifyBinding(state: SyncState, snapshot: RemoteSnapshot): void {
    if (!isOid(snapshot.head)) throw new SyncError("protocol", "远端分支没有有效的提交 ID。");
    if ((state.repositoryId && state.repositoryId !== snapshot.repository.id) ||
      (state.initialization && state.initialization.repositoryId !== snapshot.repository.id)) {
      throw new SyncError("conflict", "仓库身份已变化；请检查后重新绑定，不能沿用旧同步基线。");
    }
  }

  private async verifyPublication(publication: Publication, pending: Pending, recoverySnapshot?: RemoteSnapshot): Promise<void> {
    const legacyReview = recoverySnapshot && this.connection.provider === "gitlab" && !pending.expectedOid && publication.mode === "review";
    if ((!legacyReview && publication.mode !== this.remote.mode) || !isOid(publication.oid) ||
      (pending.expectedOid !== undefined && publication.oid !== pending.expectedOid)) {
      throw new SyncError("unknown-write", "提交结果无法确认，已保留恢复记录。");
    }
    let published: RemoteSnapshot;
    try { published = recoverySnapshot?.head === publication.oid ? recoverySnapshot : await this.remote.snapshot(publication.oid); }
    catch { throw new SyncError("unknown-write", "提交已返回，但尚无法核对远端内容。已保留恢复记录，不会自动重试。"); }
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
      let found: Publication | null;
      if (pending.expectedOid) {
        // An object can exist without ever reaching the branch (e.g. a rejected push).
        // Check the exact object against this pinned target head, never a bounded history scan.
        if (pending.expectedOid !== snapshot.head &&
          (pending.parent === snapshot.head || !await this.remote.isAncestor?.(pending.expectedOid, snapshot.head, pending.repositoryId))) return state;
        found = { mode: "direct", oid: pending.expectedOid };
      } else {
        found = await this.remote.findPublication(pending.id, pending.parent, pending.repositoryId);
      }
      if (!found) return state;
      await this.verifyPublication(found, pending, snapshot);
      if (!pending.expectedOid && found.mode === "direct" && found.oid !== snapshot.head &&
        !await this.remote.isAncestor?.(found.oid, snapshot.head, pending.repositoryId)) {
        throw new SyncError("conflict", "恢复期间远端分支已变化。未清除写入记录，请重新预览。");
      }
      state = await this.finalize(state, pending, found);
      pending = state.pending;
      if (!pending) return state;
    }
    const review = pending.publication?.mode === "review" ? pending.publication : undefined;
    if (review) {
      // A non-squash merge may have landed even if a later commit changed its files.
      if (!this.hasEffects(snapshot, pending.effects)) {
        if (review.oid === snapshot.head || pending.parent === snapshot.head ||
          !await this.remote.isAncestor?.(review.oid, snapshot.head, pending.repositoryId)) return state;
        await this.verifyPublication(review, pending, snapshot);
      }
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

  private async makePlan(snapshot: RemoteSnapshot, state: SyncState, suspended?: () => boolean, scanUploads = true): Promise<SyncPlan> {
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
      const b = anchors.get(path) ?? null;
      const remote = r?.oid ?? null;
      // Pull-only polls don't rehash notes whose remote version is unchanged.
      if (!scanUploads && remote === b && l) continue;
      let bytes: Uint8Array | null;
      try { bytes = l ? await this.vault.read(path) : null; }
      catch {
        this.ensureRunning(suspended);
        blocked.push({ path, reason: "无法安全读取本地文件；未将其视为删除。" });
        continue;
      }
      this.ensureRunning(suspended);
      if ((l && !bytes) || (bytes && (bytes.length > MAX_FILE_BYTES || isLfsPointer(bytes)))) {
        blocked.push({ path, reason: "无法读取本地文件，或文件是 LFS 指针/超出大小限制。" }); continue;
      }
      const local = bytes ? await blobOid(bytes, snapshot.head) : null;
      if (local === remote) { equal.set(path, local); continue; }
      if ((b === null || local === b) && local === null && r) {
        items.push({ path, side: "pull", local, remote: r, size: r.size ?? 0, deferred: this.vault.isPullDeferred?.(path) }); continue;
      }
      if (local === b && r && remote !== b) {
        if (textExtension.test(path)) {
          items.push({ path, side: "pull", local, remote: r, size: r.size ?? 0, deferred: this.vault.isPullDeferred?.(path) });
        } else blocked.push({ path, reason: "远端附件有更新：首版不原地覆盖附件，请先手动备份并协调两端。" });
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
    const savedBytes = new Uint8Array(current);
    return await blobOid(savedBytes, head) === expected ? savedBytes : undefined;
  }
}
