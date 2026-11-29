import { Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, TFolder, setTooltip } from "obsidian";
import type { App, TAbstractFile } from "obsidian";
import { DeviceAuth } from "./auth";
import type { DeviceSession } from "./auth";
import { isForegroundApproved, nextBatch, SyncEngine } from "./engine";
import type { ApplyResult, ForegroundSyncResult, Pending, SyncPlan } from "./engine";
import { MAX_BATCH_FILES, SyncError } from "./model";
import type { Connection, EmptyRemote } from "./model";
import { createSyncRepository } from "./repository";
import { DEFAULT_DRAFT, DEFAULT_GITHUB_CLIENT_ID, inManagedScope, readDraft, validateConnection } from "./safety";
import { DEFAULT_QUIET_MS, ForegroundScheduler } from "./scheduler";
import type { ForegroundJob, ForegroundResult } from "./scheduler";
import type { ConnectionDraft } from "./safety";
import { bindingKeys, ObsidianCredentials, ObsidianState } from "./storage";
import { ObsidianTransport } from "./transport";
import { ObsidianVault } from "./vault";

const PLUGIN_NAME = "Universal Gitless Sync";
const DRAFT_KEY = "universal-gitless-sync-connection-v1";
const AUTO_KEY = "universal-gitless-sync-auto-v1";
const EXPIRE_TICK_MS = 1_000;

interface Runtime {
  connection: Connection;
  auth: DeviceAuth;
  secrets: ObsidianCredentials;
  state: ObsidianState;
  engine: SyncEngine;
  vault: ObsidianVault;
  approval: string;
  approved: boolean;
  authorized: boolean;
  needsAuthorization: boolean;
  scheduler: ForegroundScheduler;
  retryUntil: number;
  failures: number;
  waitForReview: boolean;
  stop(): void;
}

function notice(error: unknown): string {
  return error instanceof SyncError ? error.message : "操作失败。请检查 Obsidian、网络和 Vault 后重试。";
}

function appendLink(parent: HTMLElement, text: string, url: string): HTMLAnchorElement {
  const link = parent.createEl("a", { text, href: url });
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

export default class UniversalGitlessSync extends Plugin {
  draft: ConnectionDraft = { ...DEFAULT_DRAFT };
  private runtime?: Runtime;
  private boot?: Promise<Runtime>;
  private modal?: Modal;
  private loaded = false;
  private wired = false;
  private automatic = true;
  private autoRunning = false;
  private queuedSyncNow = false;
  private availabilityRevision = 0;
  private ribbon?: HTMLElement;
  private statusBar?: HTMLElement;
  private syncStatus = "";
  private lastNotice = "";
  busy = false;
  settingsTab?: SyncSettings;

  override onload(): void {
    this.loaded = true;
    this.draft = readDraft(this.app.loadLocalStorage(DRAFT_KEY));
    this.automatic = this.app.loadLocalStorage(AUTO_KEY) !== false;
    this.settingsTab = new SyncSettings(this.app, this);
    this.addSettingTab(this.settingsTab);
    this.ribbon = this.addRibbonIcon("refresh-cw", this.syncLabel(), () => { void this.syncNow(); });
    if (!Platform.isMobileApp) {
      const status = this.statusBar = this.addStatusBarItem();
      status.setAttribute("role", "button");
      status.tabIndex = 0;
      status.addClass("ugs-sync-status");
      this.registerDomEvent(status, "click", () => { void this.openSync(); });
      this.registerDomEvent(status, "keydown", event => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void this.openSync(); }
      });
    }
    this.renderStatus();
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => { void this.syncNow(); } });
    this.addCommand({ id: "preview-sync", name: "Preview and sync", callback: () => { void this.openSync(); } });
    this.addCommand({ id: "connect-oauth", name: "Connect with OAuth", callback: () => { void this.connect(); } });
    const availability = () => this.updateScheduling();
    this.registerDomEvent(document, "visibilitychange", availability);
    this.registerDomEvent(window, "online", availability);
    this.registerDomEvent(window, "offline", availability);
    const vault = this.app.vault;
    this.registerEvent(vault.on("create", file => this.vaultChanged(file)));
    this.registerEvent(vault.on("modify", file => this.vaultChanged(file)));
    this.registerEvent(vault.on("delete", file => this.vaultChanged(file)));
    this.registerEvent(vault.on("rename", (file, from) => this.vaultChanged(file, from)));
    this.registerEvent(this.app.workspace.on("editor-change", (_editor, view) => {
      const path = view.file?.path;
      if (path && inManagedScope(path, vault.configDir)) this.runtime?.scheduler.changed();
    }));
    this.app.workspace.onLayoutReady(() => {
      if (!this.loaded) return;
      this.wired = true;
      void this.refreshAvailability();
    });
  }

  override onunload(): void {
    this.loaded = false;
    this.wired = false;
    this.queuedSyncNow = false;
    this.availabilityRevision++;
    this.modal?.close();
    this.runtime?.stop();
    this.runtime = undefined;
  }

  saveDraft(draft: ConnectionDraft): void {
    if (this.busy || this.autoRunning || this.modal) throw new SyncError("local", "请先结束正在运行的连接或同步操作。");
    const next = validateConnection(draft);
    this.app.saveLocalStorage(DRAFT_KEY, next);
    this.draft = { ...next };
    this.releaseRuntime();
    this.setSyncStatus();
    this.settingsTab?.updateStatus();
    void this.refreshAvailability();
  }

  private releaseRuntime(): void {
    this.availabilityRevision++;
    this.runtime?.stop();
    this.runtime = undefined;
    this.boot = undefined;
    this.queuedSyncNow = false;
    this.lastNotice = "";
  }

  private syncLabel(): string { return `同步至 ${this.draft.provider === "gitlab" ? "GitLab" : "GitHub"}`; }

  get automaticEnabled(): boolean { return this.automatic; }
  get currentStatus(): string {
    const runtime = this.runtime;
    if (!runtime) return this.syncStatus || "等待连接";
    if (runtime.needsAuthorization || !runtime.authorized) return "等待 OAuth 授权";
    if (!runtime.approved) return this.syncStatus || "等待首次同步确认";
    if (this.suspended()) return "已暂停 · 等待联网并回到 Obsidian";
    return this.syncStatus || (this.automatic ? "自动同步已就绪" : "仅手动同步");
  }

  setAutomatic(enabled: boolean): void {
    this.app.saveLocalStorage(AUTO_KEY, enabled);
    this.automatic = enabled;
    this.updateScheduling();
  }

  private renderStatus(): void {
    const title = this.syncLabel();
    if (this.ribbon && this.ribbon.getAttribute("aria-label") !== title) {
      this.ribbon.setAttribute("aria-label", title);
      setTooltip(this.ribbon, title);
    }
    if (this.statusBar) {
      this.statusBar.setText(`${title} · ${this.currentStatus}`);
      this.statusBar.setAttribute("aria-label", `${title}：${this.currentStatus}。打开同步预览。`);
    }
    this.settingsTab?.updateSyncStatus();
  }

  private setSyncStatus(message = ""): void {
    this.syncStatus = message;
    this.renderStatus();
  }

  private noticeOnce(message: string): void {
    if (message === this.lastNotice) return;
    this.lastNotice = message;
    new Notice(message, 7500);
  }

  private vaultChanged(file: TAbstractFile, from?: string): void {
    const runtime = this.runtime;
    if (!runtime || runtime.vault.isWriting(file.path)) return;
    const config = this.app.vault.configDir;
    if (file instanceof TFolder || inManagedScope(file.path, config) || (from && inManagedScope(from, config))) {
      runtime.scheduler.changed();
    }
  }

  async hasCredentials(): Promise<boolean> {
    try { return Boolean(await (await this.getRuntime(false)).secrets.load()); }
    catch { return false; }
  }

  async connect(): Promise<void> { await this.run(async () => this.beginConnect(await this.getRuntime())); }

  private async beginConnect(runtime: Runtime): Promise<void> {
    await this.removeApproval(runtime);
    const modal = new DeviceModal(this.app, runtime.auth, runtime.connection, success => {
      this.closedModal(modal);
      if (success) {
        runtime.authorized = true;
        runtime.needsAuthorization = false;
        void this.validateAuthorized(runtime);
      }
    });
    this.modal = modal;
    modal.open();
  }

  async openSync(): Promise<void> {
    await this.run(async () => this.inspect(await this.getRuntime()));
  }

  async syncNow(): Promise<void> {
    if (this.autoRunning) {
      this.queuedSyncNow = true;
      this.noticeOnce("已排队：当前批次完成后立即同步。");
      return;
    }
    await this.run(async () => {
      const runtime = await this.getRuntime();
      if (this.suspended()) throw new SyncError("cancelled", "请联网并回到 Obsidian 后再同步。");
      if (runtime.retryUntil > Date.now()) {
        throw new SyncError("rate-limit", `同步暂缓，请约 ${Math.ceil((runtime.retryUntil - Date.now()) / 1000)} 秒后再试。`);
      }
      if (runtime.needsAuthorization || !await runtime.secrets.load()) return this.beginConnect(runtime);
      if (!isForegroundApproved(await runtime.state.load(), runtime.approval)) return this.inspect(runtime);
      this.setSyncStatus("正在同步…");
      try {
        const outcome = await runtime.engine.syncForeground({ approval: runtime.approval, mayUpload: () => true,
          suspended: () => this.suspended() });
        this.reportForeground(runtime, outcome, true);
      } catch (error) {
        this.reportFailure(runtime, error, false);
        throw error;
      }
    }, false);
  }

  private async inspect(runtime: Runtime): Promise<void> {
    if (this.suspended()) throw new SyncError("cancelled", "请联网并回到 Obsidian 后再预览。");
    const connection = await runtime.engine.previewConnection(() => this.suspended());
    if (this.suspended()) throw new SyncError("cancelled", "已暂停。请回到 Obsidian 重新预览。");
    if (connection.kind === "empty") this.showInitialization(runtime, connection.target, connection.retry);
    else this.showPreview(runtime, connection.plan);
  }

  private closedModal(modal: Modal): void {
    if (this.modal !== modal) return;
    this.modal = undefined;
    // A modal action may synchronously begin a manual job after close().
    queueMicrotask(() => this.updateScheduling());
  }

  private showPreview(runtime: Runtime, plan: SyncPlan): void {
    const modal = new PreviewModal(this.app, this, runtime, plan, () => this.closedModal(modal));
    this.modal = modal;
    modal.open();
  }

  private showInitialization(runtime: Runtime, target: EmptyRemote, retry: boolean): void {
    const modal = new Modal(this.app);
    modal.setTitle(retry ? "重新确认空仓初始化" : "初始化私有空仓？");
    const content = modal.contentEl;
    content.createEl("p", { text: `${target.repository.path} · ${target.branch}` });
    content.createEl("p", { text: "若仓库仍为空，将在目标分支创建首个提交，仅添加一个隐藏标记。不上传笔记、不覆盖文件，也不创建仓库。" });
    content.createEl("p", { text: `Vault 同步范围：${runtime.connection.prefix || "仓库根目录"}。初始化后会先显示同步预览。` });
    if (retry) content.createEl("p", { cls: "ugs-warning", text: "上次初始化未确认。平台仍报告仓库为空；本次只允许创建同一个标记。" });
    new Setting(content).addButton(button => button.setButtonText("初始化并预览").setCta().onClick(() => {
      modal.close();
      void this.run(async () => {
        if (runtime !== this.runtime) throw new SyncError("conflict", "连接已变化，请再次核对远端。");
        const plan = await runtime.engine.initializeEmpty(target, () => this.suspended());
        if (!this.suspended()) this.showPreview(runtime, plan);
      });
    })).addButton(button => button.setButtonText("取消").onClick(() => modal.close()));
    modal.onClose = () => this.closedModal(modal);
    this.modal = modal;
    modal.open();
  }

  async apply(runtime: Runtime, plan: SyncPlan, deletes: boolean): Promise<void> {
    await this.run(async () => {
      if (runtime !== this.runtime) throw new SyncError("conflict", "连接已变化，请重新预览。");
      try {
        const result = await runtime.engine.apply(plan, { allowDeletes: deletes, confirmForeground: runtime.approval,
          suspended: () => this.suspended() });
        this.showResult(result, runtime.connection);
      } catch (error) {
        this.reportFailure(runtime, error, false);
        throw error;
      }
    });
  }

  async forgetReview(runtime: Runtime, pending: Pending): Promise<void> {
    await this.run(async () => {
      if (runtime !== this.runtime) return;
      await runtime.engine.forgetReview(pending.id);
      new Notice("已停止跟踪待审提交。远端分支和本地文件未被删除。");
    });
  }

  async disconnect(): Promise<void> {
    await this.run(async () => {
      const runtime = await this.getRuntime(false);
      runtime.needsAuthorization = true;
      try { await this.removeApproval(runtime); }
      finally { await runtime.auth.disconnect(); }
      this.releaseRuntime();
      this.setSyncStatus();
      new Notice("本机已断开；若要撤销平台授权，请在 Git 平台的应用设置中操作。", 6500);
    });
  }

  async resetBaseline(): Promise<void> {
    await this.run(async () => {
      const runtime = await this.getRuntime(false);
      // A lost response is not proof that the provider rejected a write.
      let state;
      try { state = await runtime.state.load(); } catch { /* explicit recovery of unreadable local state */ }
      if (state?.pending || state?.initialization) throw new SyncError("conflict", "有未确认或待审写入，不能重置基线。先重新预览核对远端。");
      runtime.state.reset();
      this.releaseRuntime();
      this.setSyncStatus();
      new Notice("本机同步基线已重置。下次将按首次连接预览，不会推导删除。");
    });
  }

  private async validateAuthorized(runtime: Runtime): Promise<void> {
    await this.run(async () => {
      if (runtime !== this.runtime || this.suspended()) return;
      await this.inspect(runtime);
    });
  }

  private async getRuntime(requireLayout = true): Promise<Runtime> {
    if (!this.loaded || (requireLayout && !this.wired)) throw new SyncError("local", "请等待 Vault 加载完成。");
    if (!this.app.secretStorage) throw new SyncError("config", "需要支持 SecretStorage 的 Obsidian 1.11.5 或更高版本。");
    if (this.runtime) return this.runtime;
    if (!this.boot) {
      const connection = validateConnection(this.draft);
      const current = this.draft;
      const task = (async () => {
        const keys = await bindingKeys(connection);
        if (!this.loaded || current !== this.draft) throw new SyncError("cancelled", "连接已变化，请重试。");
        const transport = new ObsidianTransport(connection);
        const secrets = new ObsidianCredentials(this.app, `universal-gitless-sync-${keys.auth}`);
        const auth = new DeviceAuth(connection, transport, secrets);
        const state = new ObsidianState(this.app, connection, keys.state);
        let stopped = false;
        const repo = createSyncRepository(connection, transport, () => {
          if (stopped) throw new SyncError("config", "连接已变化，未发起新请求。");
          return auth.getAccessToken();
        });
        const vault = new ObsidianVault(this.app);
        const engine = new SyncEngine(connection, repo, vault, state);
        const scheduler = new ForegroundScheduler(job => this.runScheduled(runtime, job));
        const runtime: Runtime = { connection, auth, secrets, state, engine, vault, scheduler,
          approval: keys.auth, approved: false, authorized: false, needsAuthorization: false,
          retryUntil: 0, failures: 0, waitForReview: false,
          stop: () => { stopped = true; scheduler.stop(); auth.cancel(); engine.stop(); } };
        return (this.runtime = runtime);
      })();
      this.boot = task;
      void task.then(() => { if (this.boot === task) this.boot = undefined; }, () => { if (this.boot === task) this.boot = undefined; });
    }
    return this.boot;
  }

  private suspended(): boolean {
    return !this.loaded || document.visibilityState !== "visible" || navigator.onLine === false;
  }

  private async removeApproval(runtime: Runtime): Promise<void> {
    const state = await runtime.state.load();
    runtime.approved = false;
    if (state.foregroundApproval !== undefined) {
      delete state.foregroundApproval;
      await runtime.state.save(state); // Keep the baseline and journal across authorization changes.
    }
  }

  private async refreshAvailability(catchUp = true): Promise<void> {
    if (!this.loaded || !this.wired) return;
    const revision = ++this.availabilityRevision;
    let runtime: Runtime | undefined;
    try {
      runtime = await this.getRuntime();
      const [credentials, state] = await Promise.all([runtime.secrets.load(), runtime.state.load()]);
      if (revision !== this.availabilityRevision || runtime !== this.runtime || !this.loaded) return;
      runtime.authorized = Boolean(credentials);
      runtime.approved = isForegroundApproved(state, runtime.approval);
      runtime.waitForReview = Boolean(state.pending);
    } catch (error) {
      if (revision !== this.availabilityRevision || !this.loaded) return;
      if (runtime) { runtime.approved = false; this.setSyncStatus(notice(error)); }
    }
    this.updateScheduling(catchUp);
  }

  private canSchedule(runtime: Runtime): boolean {
    return runtime === this.runtime && this.wired && this.automatic && runtime.approved && runtime.authorized &&
      !runtime.needsAuthorization && !this.busy && !this.modal && !this.suspended();
  }

  private updateScheduling(catchUp = true): void {
    if (!this.loaded) return;
    const runtime = this.runtime;
    if (runtime) runtime.scheduler.setActive(this.canSchedule(runtime), catchUp);
    this.renderStatus();
  }

  private async runScheduled(runtime: Runtime, job: ForegroundJob): Promise<ForegroundResult | void> {
    if (!this.canSchedule(runtime) || this.autoRunning) return;
    const backoff = runtime.retryUntil - Date.now();
    if (backoff > 0) return { retryAfterMs: backoff, retryUpload: job.upload };
    this.autoRunning = true;
    try {
      const outcome = await runtime.engine.syncForeground({ approval: runtime.approval,
        mayUpload: () => job.upload && job.stillQuiet() && this.canSchedule(runtime),
        suspended: () => !this.canSchedule(runtime) });
      if (runtime !== this.runtime || !this.loaded) return;
      this.reportForeground(runtime, outcome, false, job.upload);
      const { morePulls, morePushes } = outcome.result;
      return { morePulls, morePushes };
    } catch (error) {
      if (runtime !== this.runtime || !this.loaded) return;
      return this.reportFailure(runtime, error, true, job.upload);
    } finally {
      this.autoRunning = false;
      if (this.queuedSyncNow && this.loaded) {
        this.queuedSyncNow = false;
        void this.syncNow();
      }
    }
  }

  private reportFailure(runtime: Runtime, error: unknown, automatic: boolean, wasUpload = false): ForegroundResult | void {
    const code = error instanceof SyncError ? error.code : undefined;
    if (!this.loaded || code === "cancelled") return;
    this.setSyncStatus(notice(error));
    if (automatic) this.noticeOnce(notice(error));
    if (code === "auth") runtime.needsAuthorization = true;
    if (code === "config" && automatic) runtime.approved = false;
    if (code === "unknown-write") runtime.waitForReview = true;
    if (code === "auth" || code === "config") this.updateScheduling();
    if (code !== "rate-limit" && code !== "network" && code !== "conflict") return;
    const hint = error instanceof SyncError ? error.retryAfterMs : undefined;
    const delay = Math.min(86_400_000, Math.max(
      code === "conflict" ? 5_000 : Math.min(120_000, 30_000 * 2 ** Math.min(3, runtime.failures)),
      hint !== undefined && Number.isFinite(hint) ? hint : 0,
    ));
    runtime.retryUntil = Math.max(runtime.retryUntil, Date.now() + delay);
    if (wasUpload) runtime.failures++;
    return { retryAfterMs: delay, retryUpload: wasUpload && runtime.failures <= 3 };
  }

  private reportForeground(runtime: Runtime, { plan, result }: ForegroundSyncResult, manual: boolean, attemptedUpload = true): void {
    runtime.retryUntil = 0;
    if (attemptedUpload) runtime.failures = 0;
    const review = result.publication?.mode === "review" || plan.pending?.publication?.mode === "review";
    const waiting = review || Boolean(plan.pending);
    if (runtime.waitForReview && !waiting && !result.uploaded) runtime.scheduler.changed();
    runtime.waitForReview = waiting;
    const deletions = plan.items.filter(item => item.side === "push" && item.local === null).length;
    const deferred = plan.items.filter(item => item.side === "pull" && item.deferred).length;
    const attention = plan.blocked.length + deletions;
    if (review) this.setSyncStatus("GitLab 待合并 · 可继续下载");
    else if (waiting) this.setSyncStatus("写入结果待核对 · 上传暂停");
    else if (attention) this.setSyncStatus(`${attention} 项需处理 · 打开同步预览`);
    else if (deferred) this.setSyncStatus(`${deferred} 项下载等待关闭笔记`);
    else this.setSyncStatus();
    if (manual) this.showResult(result, runtime.connection, plan);
    else if (result.publication?.mode === "review") {
      new Notice("GitLab 待审分支已创建。打开同步预览，在 GitLab 审阅并合并。", 7500);
    } else if (attention && !review && !waiting) this.noticeOnce("有同步冲突或跳过项。可在设置中打开同步预览查看；没有自动覆盖冲突或删除文件。");
    else if (!waiting) this.lastNotice = "";
  }

  private async run(fn: () => Promise<void>, catchUp = true): Promise<void> {
    if (this.busy || this.autoRunning || this.modal) { new Notice("已有同步、授权或确认操作。请稍后再试。"); return; }
    this.busy = true;
    this.updateScheduling();
    try { await fn(); }
    catch (error) { if (this.loaded) new Notice(notice(error), 7500); }
    finally {
      this.busy = false;
      this.settingsTab?.updateStatus();
      await this.refreshAvailability(catchUp);
    }
  }

  private showResult(result: ApplyResult, connection: Connection, plan?: SyncPlan): void {
    const review = result.publication?.mode === "review" ? result.publication : plan?.pending?.publication;
    const sent = result.publication?.mode === "review" ? `待审分支已提交 ${result.uploaded} 项（尚未进入目标分支）` : `上传 ${result.uploaded} 项`;
    const followup = review ? "；GitLab 待合并" : plan?.pending ? "；写入结果待核对" : plan?.blocked.length ? "；有需处理项，请打开同步预览" : "";
    new Notice(`已下载 ${result.pulled} 项，${sent}；跳过 ${result.skipped} 项，另有 ${result.more} 项待下次同步${followup}。`, 7500);
    if (review?.mode === "review" && review.reviewUrl && !this.suspended()) {
      const modal = new Modal(this.app);
      modal.setTitle("GitLab 待合并");
      modal.contentEl.createEl("p", { text: "请在 GitLab 审阅并合并。开启自动同步时，插件会在下一次远端检查中确认是否已合并。" });
      const url = safeReviewUrl(review.reviewUrl, connection);
      if (url) appendLink(modal.contentEl, "在 GitLab 打开合并请求", url);
      modal.onClose = () => this.closedModal(modal);
      this.modal = modal;
      modal.open();
    }
  }
}

function safeReviewUrl(value: string, connection: Connection): string | undefined {
  try {
    const url = new URL(value), base = new URL(connection.baseUrl);
    if (connection.provider !== "gitlab" || url.origin !== base.origin || url.username || url.password || url.hash ||
      !url.pathname.startsWith(base.pathname.replace(/\/$/, "") + "/") || !url.pathname.endsWith("/-/merge_requests/new")) return undefined;
    return url.href;
  } catch { return undefined; }
}

class SyncSettings extends PluginSettingTab {
  private status?: HTMLElement;
  private syncState?: HTMLElement;
  private revision = 0;
  constructor(app: App, private readonly plugin: UniversalGitlessSync) { super(app, plugin); }

  override display(): void {
    const root = this.containerEl;
    root.empty();
    root.addClass("ugs-settings");
    new Setting(root).setName(PLUGIN_NAME).setHeading();
    root.createEl("p", { text: "仅支持 GitHub.com 和支持 Device Flow 的 GitLab。不接受 PAT、密码或 Client Secret。连接配置、OAuth 凭据和恢复日志不随 Vault 同步。" });
    const draft = { ...this.plugin.draft };
    // GitHub's saved origin is not a suggested GitLab instance when switching the form.
    if (draft.provider === "github") draft.baseUrl = DEFAULT_DRAFT.baseUrl;
    const clientIds = { github: DEFAULT_GITHUB_CLIENT_ID, gitlab: "" };
    let updateClientIdField: (() => void) | undefined;
    new Setting(root).setName("服务平台").addDropdown(dropdown => dropdown
      .addOption("github", "GitHub.com").addOption("gitlab", "GitLab")
      .setValue(draft.provider).onChange(value => {
        const provider = value === "gitlab" ? "gitlab" : "github";
        if (provider === draft.provider) return;
        clientIds[draft.provider] = draft.clientId;
        draft.provider = provider;
        draft.clientId = clientIds[provider];
        instance.settingEl.toggle(provider === "gitlab");
        updateClientIdField?.();
      }));
    const instance = new Setting(root).setName("GitLab 实例地址")
      .setDesc("可填 HTTPS 部署子路径，不含 /api/v4。GitLab.com 请用桌面端直推；手机可用只读模式。")
      .addText(text => text.setPlaceholder("https://gitlab.com").setValue(draft.baseUrl).onChange(v => { draft.baseUrl = v; }));
    instance.settingEl.toggle(draft.provider === "gitlab");
    new Setting(root).setName("仓库路径").setDesc("GitHub：owner/repo；GitLab：group/subgroup/project。")
      .addText(text => text.setValue(draft.repository).onChange(v => { draft.repository = v; }));
    new Setting(root).setName("目标分支").setDesc("填现有分支名；私有空仓按平台允许的初始分支一次确认后创建。")
      .addText(text => text.setValue(draft.branch).onChange(v => { draft.branch = v; }));
    new Setting(root).setName("仓库目录").setDesc("Vault 根映射到此相对目录。留空表示仓库根，默认 vault。")
      .addText(text => text.setValue(draft.prefix).onChange(v => { draft.prefix = v; }));
    const clientId = new Setting(root).setName("OAuth Client ID");
    clientId.addText(text => {
      updateClientIdField = () => {
        const github = draft.provider === "github";
        clientId.setDesc(github
          ? "默认使用项目的 GitHub App。可填写自建 App 的公开 Client ID；留空恢复默认。"
          : "请自备此 GitLab 实例允许设备授权的非机密应用，只填写公开的 Application ID。");
        text.setPlaceholder(github ? DEFAULT_GITHUB_CLIENT_ID : "GitLab Application ID").setValue(draft.clientId);
      };
      updateClientIdField();
      text.onChange(v => { draft.clientId = v; });
    });
    new Setting(root).setName("访问模式").setDesc("GitLab 条件直推需 api 和 write_repository，并要求账号有目标分支的直推权限；只读仅请求 read_api。公开仓库禁止上传。")
      .addDropdown(d => d.addOption("write", "读写（直接同步到目标分支）").addOption("read", "只读")
        .setValue(draft.access).onChange(v => { draft.access = v === "read" ? "read" : "write"; }));
    new Setting(root).addButton(button => button.setButtonText("保存连接").onClick(() => {
      try { this.plugin.saveDraft(draft); new Notice("本机连接已保存。"); }
      catch (error) { new Notice(notice(error)); }
    })).addButton(button => button.setButtonText("保存并授权").setCta().onClick(() => {
      try { this.plugin.saveDraft(draft); void this.plugin.connect(); }
      catch (error) { new Notice(notice(error)); }
    }));
    this.status = root.createEl("p", { cls: "ugs-status", text: "正在检查本机授权…" });
    this.updateStatus();
    new Setting(root).setName("前台自动同步")
      .setDesc(`首次预览确认后，停更 ${DEFAULT_QUIET_MS / 1000} 秒合批上传；不自动删除或覆盖冲突文件。`)
      .addToggle(toggle => toggle.setValue(this.plugin.automaticEnabled).onChange(value => {
        try { this.plugin.setAutomatic(value); }
        catch (error) { toggle.setValue(this.plugin.automaticEnabled); new Notice(notice(error)); }
      }));
    this.syncState = root.createEl("p", { cls: "ugs-status" });
    this.updateSyncStatus();
    new Setting(root).addButton(button => button.setButtonText("立即同步").onClick(() => { void this.plugin.syncNow(); }))
      .addButton(button => button.setButtonText("预览同步").onClick(() => { void this.plugin.openSync(); }))
      .addButton(button => button.setButtonText("断开本机授权").onClick(() => { void this.plugin.disconnect(); }));
    new Setting(root).setName("重置本机同步基线").setDesc("不会改变文件、撤销 OAuth 或删除远端分支。断线写入或待审提交未确认时不能重置。")
      .addButton(button => button.setButtonText("重置…").setWarning().onClick(() => {
        const modal = new Modal(this.app);
        modal.setTitle("重置本机同步基线？");
        modal.contentEl.createEl("p", { text: "重置后需要重新比对两端文件，不会认定任一端应被覆盖。" });
        new Setting(modal.contentEl).addButton(confirm => confirm.setButtonText("确认重置").setWarning().onClick(() => {
          modal.close(); void this.plugin.resetBaseline();
        })).addButton(cancel => cancel.setButtonText("取消").onClick(() => modal.close()));
        modal.open();
      }));
  }

  updateSyncStatus(): void { this.syncState?.setText(this.plugin.currentStatus); }

  updateStatus(): void {
    const target = this.status;
    const seq = ++this.revision;
    if (!target) return;
    void this.plugin.hasCredentials().then(connected => {
      if (seq === this.revision && target.isConnected) target.setText(connected ? "本机已保存 OAuth 会话。" : "本机未授权或连接不完整。");
    });
  }
}

class DeviceModal extends Modal {
  private active = false;
  private completed = false;
  private polling = false;
  private timer?: number;
  private session?: DeviceSession;
  private status?: HTMLElement;
  private readonly resume = () => { if (document.visibilityState === "visible") this.schedule(); };

  constructor(app: App, private readonly auth: DeviceAuth, private readonly connection: Connection,
    private readonly closed: (success: boolean) => void) { super(app); }

  override onOpen(): void {
    this.active = true;
    this.setTitle("在浏览器授权");
    this.contentEl.addClass("ugs-device");
    this.contentEl.createEl("p", { text: `只在 ${new URL(this.connection.baseUrl).host} 登录。请确认页面显示你打算授权的应用。` });
    this.status = this.contentEl.createEl("p", { text: "正在向平台申请设备验证码…" });
    this.status.setAttribute("aria-live", "polite");
    document.addEventListener("visibilitychange", this.resume);
    void this.start();
  }

  private async start(): Promise<void> {
    try {
      const grant = await this.auth.authorize();
      if (!this.active) return;
      this.session = grant;
      this.contentEl.createEl("code", { text: grant.userCode, cls: "ugs-device-code" });
      new Setting(this.contentEl).addButton(button => button.setButtonText("复制验证码").onClick(() => {
        void navigator.clipboard?.writeText(grant.userCode).then(() => new Notice("已复制验证码。"), () => new Notice("无法复制，请手动输入页面显示的验证码。"));
      }));
      appendLink(this.contentEl, "打开系统浏览器验证", grant.verificationUrl).addClass("ugs-external-link");
      this.contentEl.createEl("p", { text: "在网页上输入上方验证码并同意，然后回到此窗口。" });
      this.schedule();
    } catch (error) {
      if (this.active) this.status?.setText(notice(error));
    }
  }

  private schedule(): void {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    if (!this.active || !this.session || this.polling || document.visibilityState !== "visible") return;
    const now = Date.now(), remaining = this.session.expiresAt - now;
    if (remaining <= 0) {
      this.auth.cancel();
      this.session = undefined;
      this.status?.setText("验证码已过期。关闭此窗口并重新发起授权。");
      return;
    }
    this.status?.setText(`等待浏览器授权 · 剩余 ${Math.ceil(remaining / 1000)} 秒`);
    const delay = this.session.nextPollAt - now;
    if (delay <= 0) { void this.poll(this.session); return; }
    this.timer = window.setTimeout(() => this.schedule(), Math.min(delay, remaining, EXPIRE_TICK_MS));
  }

  private async poll(session: DeviceSession): Promise<void> {
    if (this.polling || !this.active) return;
    this.polling = true;
    try {
      if (await this.auth.poll(session) === "authorized" && this.active) {
        this.completed = true;
        this.close();
      }
    } catch (error) {
      if (this.active && !(error instanceof SyncError && ["network", "rate-limit"].includes(error.code))) {
        this.status?.setText(notice(error));
        this.session = undefined;
      }
    } finally { this.polling = false; this.schedule(); }
  }

  override onClose(): void {
    this.active = false;
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    document.removeEventListener("visibilitychange", this.resume);
    if (!this.completed) this.auth.cancel();
    this.closed(this.completed);
    this.contentEl.empty();
  }
}

class PreviewModal extends Modal {
  constructor(app: App, private readonly plugin: UniversalGitlessSync, private readonly runtime: Runtime,
    private readonly plan: SyncPlan, private readonly closed: () => void) { super(app); }

  override onOpen(): void {
    this.setTitle("同步预览");
    const root = this.contentEl;
    root.addClass("ugs-preview");
    const { snapshot, pending, items, blocked } = this.plan;
    const { connection } = this.runtime;
    const pulls = items.filter(i => i.side === "pull");
    const pushes = items.filter(i => i.side === "push");
    const deleted = pushes.filter(i => i.local === null).length;
    root.createEl("p", { cls: "ugs-status", text: `${snapshot.repository.path} · ${connection.branch} · ${snapshot.head.slice(0, 10)} · ${snapshot.repository.private ? "私有" : "公开 / 只读"}` });
    root.createEl("p", { text: `同步范围：Vault → ${connection.prefix || "仓库根目录"}（仅支持的文件类型）` });
    root.createEl("p", { text: `待下载 ${pulls.length} 项，待上传 ${pushes.length} 项，需处理 ${blocked.length} 项。每批最多处理 ${MAX_BATCH_FILES} 项。` });
    if (this.plan.initial) root.createEl("p", { text: "首次绑定：同路径、不同内容的文件会保留两端，不推导删除。" });
    if (!this.runtime.approved) root.createEl("p", { text: this.plugin.automaticEnabled
      ? "确认后，本机可在 Obsidian 前台自动同步上述仓库、分支和同步范围。可在插件设置中关闭。"
      : "确认后，左侧同步按钮可直接同步此范围；前台自动同步仍关闭。" });
    const deferred = pulls.filter(item => item.deferred);
    if (deferred.length) {
      const detail = root.createEl("details");
      detail.createEl("summary", { text: `已推迟 ${deferred.length} 项下载：笔记标签页仍打开` });
      const list = detail.createEl("ul", { cls: "ugs-file-list" });
      for (const item of deferred.slice(0, 120)) list.createEl("li").createEl("code", { text: item.path });
      detail.createEl("p", { text: "关闭这些标签页后重新预览。其他文件仍可同步。" });
    }
    if (pending) {
      const warn = root.createDiv({ cls: "ugs-warning" });
      warn.createEl("p", { text: pending.publication?.mode === "review"
        ? "旧版本留下一个 GitLab 待审分支。合并后重新预览，或人工处理后停止跟踪。"
        : "上次写入结果未知，现已暂停新的上传。可重新预览核对远端；不会盲目重发。" });
      if (pending.expectedOid) warn.createEl("p", { text: `待核对的提交：${pending.expectedOid.slice(0, 12)}` });
      if (pending.publication?.mode === "review") {
        const url = pending.publication.reviewUrl && safeReviewUrl(pending.publication.reviewUrl, connection);
        if (url) appendLink(warn, "打开待审合并请求", url);
        new Setting(warn).addButton(button => button.setButtonText("已人工处理，停止跟踪").onClick(() => {
          this.close(); void this.plugin.forgetReview(this.runtime, pending);
        }));
      }
    }
    const list = root.createEl("ul", { cls: "ugs-file-list" });
    let allow = false;
    const renderBatch = () => {
      list.empty();
      const current = nextBatch(this.plan, connection.prefix, allow);
      for (const item of [...current.pulls, ...current.pushes]) {
        const row = list.createEl("li");
        row.createSpan({ text: `${item.side === "pull" ? "下载" : item.local === null ? "删除远端" : "上传"} · ` });
        row.createEl("code", { text: item.path });
      }
      if (!current.pulls.length && !current.pushes.length) list.createEl("li", { text: "本批没有要传输的文件；确认只会记录已核对的基线。" });
    };
    renderBatch();
    if (blocked.length) {
      const detail = root.createEl("details");
      detail.createEl("summary", { text: `查看需处理文件（${blocked.length}）` });
      const messages = detail.createEl("ul", { cls: "ugs-file-list" });
      for (const item of blocked.slice(0, 120)) {
        const row = messages.createEl("li", { cls: "ugs-warning" });
        row.createEl("code", { text: item.path });
        row.createSpan({ text: ` · ${item.reason}` });
      }
      if (blocked.length > 120) detail.createEl("p", { text: "此处仅显示前 120 个需处理文件。" });
    }
    if (connection.provider === "gitlab" && pushes.length) root.createEl("p", { text: "上传只在目标分支仍指向所读取的版本时推进，不建待审分支、不强推。" });
    if (deleted && nextBatch(this.plan, connection.prefix, false).deletionAllowed) {
      new Setting(root).setName(`允许少量远端删除（${deleted} 项候选）`).setDesc("默认关；开启后，本批拟删除的路径会出现在上方清单。")
        .addToggle(toggle => toggle.setValue(false).onChange(v => { allow = v; renderBatch(); }));
    } else if (deleted) root.createEl("p", { cls: "ugs-warning", text: `远端删除已阻止：${deleted} 个候选达到批量或全库删除门槛。` });
    new Setting(root).addButton(button => button.setButtonText(items.length ? "应用当前批次" : "确认已核对").setCta().onClick(() => {
      this.close(); void this.plugin.apply(this.runtime, this.plan, allow);
    })).addButton(button => button.setButtonText("取消").onClick(() => this.close()));
  }

  override onClose(): void { this.closed(); this.contentEl.empty(); }
}
