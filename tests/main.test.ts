/**
 * Integration tests for the plugin host in src/main.ts.
 *
 * Only what main.ts owns is under test: when the scheduled engine may run at all, what a run is
 * allowed to do, how the ribbon surface follows the connection, what a ribbon click does, and what
 * shutdown/offline does to scheduled work. Nothing here touches the network: the transport, the
 * remote repository, the device-auth client and the vault adapter are the fakes below, and the
 * engine is a recording fake stacked on the real src/engine module so `isForegroundApproved` and
 * `nextBatch` keep their production semantics while `SyncEngine` becomes scriptable.
 *
 * Obsidian is faked at module level (Plugin/Modal/Notice/Setting/TFolder/setTooltip) and the clock is
 * driven by vi.useFakeTimers(), so the quiet window and the remote poll are deterministic. The real
 * storage layer (ObsidianState/ObsidianCredentials/bindingKeys) and the real scheduler run
 * unmodified, so approval keys, journal parsing and the quiet-window rules are exercised for real.
 *
 * Assertions are about observable behaviour - engine calls with their upload permission and
 * timing, modals, notices, persisted state - never about user-facing status strings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App, PluginManifest } from "obsidian";
import type { ApplyResult, Pending, SyncPlan } from "../src/engine";
import { SyncError } from "../src/model";
import { DEFAULT_DRAFT, DEFAULT_GITHUB_CLIENT_ID, validateConnection } from "../src/safety";
import type { ConnectionDraft } from "../src/safety";
import { DEFAULT_QUIET_MS } from "../src/scheduler";
import { bindingKeys } from "../src/storage";

const BASE = Date.parse("2025-03-01T12:00:00.000Z");
const HEAD = "1".repeat(40);
const QUIET = DEFAULT_QUIET_MS;
const DRAFT_KEY = "universal-gitless-sync-connection-v1";
const STATE_KEY_PREFIX = "universal-gitless-sync-state-v1-";
const CREDENTIAL_KEY_PREFIX = "universal-gitless-sync-";

/** A pending journal entry that survives the real ObsidianState validation for this binding. */
const PENDING: Pending = {
  id: "0f8fad5b-d9cb-469f-a165-70867728950e",
  parent: "2".repeat(40),
  repositoryId: "42",
  effects: [{ path: "vault/notes/a.md", after: "3".repeat(40) }],
};

/**
 * Every fake the mocked modules need, created before the module graph is evaluated. Nothing in here
 * may reference a value imported by this file: the hoisted factory runs first.
 */
const M = vi.hoisted(() => {
  const notices: string[] = [];
  const writing = new Set<string>();
  const tooltips = new Map<object, string>();
  const slot: { engine: unknown; auth: unknown; vault: unknown; repository: unknown } = {
    engine: null, auth: null, vault: null, repository: null,
  };

  class Element {
    readonly tag: string;
    readonly attrs = new Map<string, string>();
    readonly classes = new Set<string>();
    readonly children: Element[] = [];
    readonly listeners = new Map<string, Array<(event?: unknown) => void>>();
    text = "";
    isConnected = true;
    tabIndex = 0;
    hidden = false;
    target = "";
    rel = "";
    href = "";
    constructor(tag = "div") { this.tag = tag; }
    setAttribute(name: string, value: string): void { this.attrs.set(name, value); }
    getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
    setText(value: string): void { this.text = value; }
    addClass(name: string): void { this.classes.add(name); }
    removeClass(name: string): void { this.classes.delete(name); }
    toggle(on: boolean): void { this.hidden = !on; }
    empty(): void { this.children.length = 0; this.text = ""; }
    addEventListener(event: string, handler: (event?: unknown) => void): void {
      const list = this.listeners.get(event) ?? [];
      list.push(handler);
      this.listeners.set(event, list);
    }
    removeEventListener(event: string, handler: (event?: unknown) => void): void {
      const list = this.listeners.get(event);
      if (list) this.listeners.set(event, list.filter(candidate => candidate !== handler));
    }
    /** Dispatch a DOM event to the handlers the plugin registered on this element. */
    fire(event: string): void {
      for (const handler of this.listeners.get(event) ?? []) handler({ key: "", preventDefault: () => undefined });
    }
    createEl(tag: string, opts?: { text?: string; href?: string; cls?: string }): Element {
      const child = new Element(tag);
      if (opts?.text !== undefined) child.text = opts.text;
      if (opts?.href !== undefined) child.href = opts.href;
      if (opts?.cls !== undefined) child.classes.add(opts.cls);
      this.children.push(child);
      return child;
    }
    createDiv(opts?: { cls?: string }): Element { return this.createEl("div", opts); }
    createSpan(opts?: { text?: string; cls?: string }): Element { return this.createEl("span", opts); }
    textContent(): string { return this.text + this.children.map(child => child.textContent()).join(""); }
  }

  const modalLog: Modal[] = [];

  class TFolder { path = ""; constructor(path = "") { this.path = path; } }
  class TFile { path = ""; stat = { size: 0 }; constructor(path = "") { this.path = path; } }

  class Notice {
    readonly message: string;
    readonly timeout?: number;
    constructor(message: string, timeout?: number) {
      this.message = message;
      this.timeout = timeout;
      notices.push(message);
    }
    hide(): void {}
  }

  class Modal {
    readonly contentEl = new Element("div");
    readonly titleEl = new Element("div");
    readonly modalEl = new Element("div");
    opened = false;
    title = "";
    constructor(readonly app: unknown) { modalLog.push(this); }
    setTitle(title: string): this { this.title = title; this.titleEl.setText(title); return this; }
    open(): void { this.opened = true; this.onOpen(); }
    close(): void { if (!this.opened) return; this.opened = false; this.onClose(); }
    onOpen(): void {}
    onClose(): void {}
  }

  class Button {
    text = "";
    click: (() => void) | undefined;
    setButtonText(text: string): this { this.text = text; return this; }
    setCta(): this { return this; }
    setWarning(): this { return this; }
    setIcon(): this { return this; }
    onClick(run: () => void): this { this.click = run; return this; }
  }

  class Toggle {
    value = false;
    changed: ((value: boolean) => void) | undefined;
    setValue(value: boolean): this { this.value = value; return this; }
    onChange(run: (value: boolean) => void): this { this.changed = run; return this; }
  }

  class TextField {
    value = "";
    private changed?: (value: string) => void;
    setPlaceholder(): this { return this; }
    setValue(value: string): this { this.value = value; return this; }
    onChange(run: (value: string) => void): this { this.changed = run; return this; }
    edit(value: string): void { this.setValue(value); this.changed?.(value); }
  }

  class Dropdown extends TextField {
    addOption(): this { return this; }
  }

  const settingLog: Setting[] = [];
  class Setting {
    readonly settingEl = new Element("div");
    readonly controlEl = new Element("div");
    readonly infoEl = new Element("div");
    readonly buttons: Button[] = [];
    name = "";
    input?: TextField;
    constructor(readonly containerEl: Element) { settingLog.push(this); }
    setName(name: string): this { this.name = name; return this; }
    setDesc(): this { return this; }
    setHeading(): this { return this; }
    addButton(configure: (button: Button) => void): this {
      const button = new Button();
      this.buttons.push(button);
      configure(button);
      return this;
    }
    addToggle(configure: (toggle: Toggle) => void): this { configure(new Toggle()); return this; }
    addText(configure: (text: TextField) => void): this {
      this.input = new TextField();
      configure(this.input);
      return this;
    }
    addDropdown(configure: (dropdown: Dropdown) => void): this {
      const dropdown = new Dropdown();
      this.input = dropdown;
      configure(dropdown);
      return this;
    }
  }

  class PluginSettingTab {
    readonly containerEl = new Element("div");
    constructor(readonly app: unknown, readonly plugin: unknown) {}
    display(): void {}
    hide(): void {}
  }

  class FakePlugin {
    readonly settingTabs: unknown[] = [];
    readonly commands: Array<{ id: string; name: string; callback: () => void }> = [];
    readonly __events: unknown[] = [];
    readonly __domEvents: Array<{ target: unknown; event: string; handler: (event?: unknown) => void }> = [];
    __ribbon: { icon: string; title: string; element: Element; callback: () => void } | null = null;
    __statusBar: Element | null = null;
    constructor(readonly app: unknown, readonly manifest: unknown) {}
    addSettingTab(tab: unknown): void { this.settingTabs.push(tab); }
    addRibbonIcon(icon: string, title: string, callback: () => void): Element {
      const element = new Element("div");
      this.__ribbon = { icon, title, element, callback };
      return element;
    }
    addStatusBarItem(): Element {
      const element = new Element("div");
      this.__statusBar = element;
      return element;
    }
    registerDomEvent(target: unknown, event: string, handler: (event?: unknown) => void): void {
      this.__domEvents.push({ target, event, handler });
      // Wire it for real so window/document events fired by a test reach the plugin callback.
      (target as { addEventListener(name: string, run: (event?: unknown) => void): void })
        .addEventListener(event, handler);
    }
    registerEvent(ref: unknown): void { this.__events.push(ref); }
    addCommand(command: { id: string; name: string; callback: () => void }): void { this.commands.push(command); }
    onload(): void {}
    onunload(): void {}
  }

  function defaultPlan(): unknown {
    return {
      snapshot: {
        repository: { id: "42", path: "acme/notes", private: true, webUrl: "https://github.com/acme/notes" },
        head: HEAD, entries: new Map(),
      },
      initial: false, items: [], blocked: [], previouslyTracked: 0,
    };
  }

  function defaultResult(): unknown {
    return { pulled: 0, uploaded: 0, skipped: 0, more: 0, morePulls: false, morePushes: false };
  }

  /** Scripts the engine reads, so a test can change plans before the runtime even exists. */
  const scripts = {
    plan: () => defaultPlan() as unknown,
    result: () => defaultResult() as unknown,
    preview: () => ({ kind: "sync", plan: defaultPlan() }) as unknown,
  };

  /** Records every foreground attempt with the permission it was granted at call time. */
  class FakeEngine {
    readonly calls: Array<{
      readonly at: number;
      readonly approval: string;
      readonly optionKeys: string[];
      /** Evaluated once when the engine was called, and kept for re-evaluation by a test. */
      readonly mayUpload: () => boolean;
      readonly uploadAtCall: boolean;
      readonly suspendedAtCall: boolean | undefined;
      readonly suspended: (() => boolean) | undefined;
    }> = [];
    readonly previewCalls: Array<{ readonly at: number; readonly suspended: boolean | undefined }> = [];
    readonly applyCalls: Array<{ readonly plan: unknown; readonly options: Record<string, unknown> }> = [];
    readonly forgetCalls: string[] = [];
    readonly initializeCalls: unknown[] = [];
    stopCalls = 0;
    private deferNextRun = false;
    private releaseRun: (() => void) | null = null;

    constructor(readonly connection: unknown, readonly remote: unknown, readonly vault: unknown, readonly store: unknown) {
      slot.engine = this;
    }

    /** The next foreground run stays in flight until release() is called. */
    defer(): void { this.deferNextRun = true; }

    release(): void {
      const run = this.releaseRun;
      this.releaseRun = null;
      run?.();
    }

    syncForeground(options: {
      approval: string; mayUpload: () => boolean; suspended?: () => boolean;
    }): Promise<unknown> {
      const uploadAtCall = options.mayUpload();
      this.calls.push({
        at: Date.now(),
        approval: options.approval,
        optionKeys: Object.keys(options).sort(),
        mayUpload: options.mayUpload,
        uploadAtCall,
        suspendedAtCall: options.suspended?.(),
        suspended: options.suspended,
      });
      const settle = () => ({ plan: scripts.plan(), result: scripts.result() });
      if (!this.deferNextRun) return Promise.resolve(settle());
      this.deferNextRun = false;
      return new Promise<unknown>(resolve => { this.releaseRun = () => { resolve(settle()); }; });
    }

    previewConnection(suspended?: () => boolean): Promise<unknown> {
      this.previewCalls.push({ at: Date.now(), suspended: suspended?.() });
      return Promise.resolve(scripts.preview());
    }

    async apply(plan: unknown, options: Record<string, unknown>): Promise<unknown> {
      this.applyCalls.push({ plan, options });
      return scripts.result();
    }

    async initializeEmpty(target: unknown): Promise<unknown> {
      this.initializeCalls.push(target);
      throw new Error("initializeEmpty is not expected in these tests");
    }

    async forgetReview(id: string): Promise<void> { this.forgetCalls.push(id); }

    stop(): void { this.stopCalls += 1; }
  }

  /** Device flow is never completed here; authorize() fails before any poll is scheduled. */
  class FakeAuth {
    authorizeCalls = 0;
    pollCalls = 0;
    cancelCalls = 0;
    disconnectCalls = 0;
    constructor(readonly connection: unknown, readonly transport: unknown, readonly storage: unknown) {
      slot.auth = this;
    }
    authorize = async (): Promise<unknown> => {
      this.authorizeCalls += 1;
      throw new Error("device authorization is not available in tests");
    };
    poll = async (): Promise<unknown> => { this.pollCalls += 1; return "pending"; };
    cancel = (): void => { this.cancelCalls += 1; };
    disconnect = async (): Promise<void> => { this.disconnectCalls += 1; };
    getAccessToken = async (): Promise<string> => "test-token";
  }

  class FakeVault {
    isWriting = (path: string): boolean => writing.has(path);
    readonly configDir = ".obsidian";
    list = (): readonly unknown[] => [];
    read = async (): Promise<Uint8Array | null> => null;
    write = async (): Promise<boolean> => false;
    constructor(readonly app: unknown) { slot.vault = this; }
  }

  class FakeTransport {
    readonly sent: unknown[] = [];
    constructor(readonly connection: unknown) {}
    send = async (): Promise<never> => { throw new Error("the transport must not be used in these tests"); };
  }

  function reset(): void {
    notices.length = 0;
    modalLog.length = 0;
    settingLog.length = 0;
    tooltips.clear();
    writing.clear();
    slot.engine = null;
    slot.auth = null;
    slot.vault = null;
    obsidian.Platform.isMobileApp = false;
    scripts.plan = () => defaultPlan();
    scripts.result = () => defaultResult();
    scripts.preview = () => ({ kind: "sync", plan: defaultPlan() });
  }

  const obsidian = {
    Modal, Notice, Plugin: FakePlugin, PluginSettingTab, Setting, TFolder, TFile,
    Platform: { isMobileApp: false, isDesktopApp: false, isWin: false, isMobile: false },
    setTooltip: (element: unknown, text: string) => { tooltips.set(element as object, text); },
  };

  return {
    obsidian, reset, notices, modalLog, settingLog, tooltips, writing, slot, scripts,
    TFolder, TFile, Element, FakeEngine, FakeAuth, FakeVault, FakeTransport,
  };
});

vi.mock("obsidian", () => M.obsidian);
vi.mock("../src/auth", () => ({ DeviceAuth: M.FakeAuth }));
vi.mock("../src/engine", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/engine")>();
  return { ...actual, SyncEngine: M.FakeEngine };
});
vi.mock("../src/repository", () => ({
  createSyncRepository: (connection: unknown) => {
    M.slot.repository = { mode: "direct", connection };
    return M.slot.repository;
  },
}));
vi.mock("../src/transport", () => ({ ObsidianTransport: M.FakeTransport }));
vi.mock("../src/vault", () => ({ ObsidianVault: M.FakeVault }));

import UniversalGitlessSync from "../src/main";

type FakeEngineInstance = InstanceType<typeof M.FakeEngine>;
type FakeAuthInstance = InstanceType<typeof M.FakeAuth>;

/** The plugin instance plus the fakes recorded on the fake Plugin base class. */
type PluginUnderTest = UniversalGitlessSync & {
  __ribbon: { icon: string; title: string; element: InstanceType<typeof M.Element>; callback: () => void } | null;
  __statusBar: InstanceType<typeof M.Element> | null;
  __domEvents: Array<{ target: unknown; event: string; handler: (event?: unknown) => void }>;
};

interface EventTargetStub {
  addEventListener(event: string, handler: (event?: unknown) => void): void;
  removeEventListener(event: string, handler: (event?: unknown) => void): void;
  fire(event: string): void;
}

function eventTarget<T extends object>(extra: T): T & EventTargetStub {
  const handlers = new Map<string, Array<(event?: unknown) => void>>();
  return {
    ...extra,
    addEventListener(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    removeEventListener(event, handler) {
      const list = handlers.get(event);
      if (list) handlers.set(event, list.filter(candidate => candidate !== handler));
    },
    fire(event) {
      for (const handler of handlers.get(event) ?? []) handler({});
    },
  };
}

type DocumentStub = ReturnType<typeof makeDocument>;
type WindowStub = ReturnType<typeof makeWindow>;

function makeDocument() {
  return eventTarget({ visibilityState: "visible" as "visible" | "hidden" });
}

function makeWindow() {
  return eventTarget({
    setTimeout: ((handler: () => void, ms?: number) => globalThis.setTimeout(handler, ms)) as unknown as Window["setTimeout"],
    clearTimeout: ((id?: number) => globalThis.clearTimeout(id)) as unknown as Window["clearTimeout"],
  });
}

let doc: DocumentStub;
let win: WindowStub;
const nav = { onLine: true, clipboard: { writeText: async () => undefined } };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE);
  M.reset();
  doc = makeDocument();
  win = makeWindow();
  nav.onLine = true;
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("navigator", nav);
});

let booted: PluginUnderTest | undefined;

afterEach(() => {
  try { booted?.onunload(); } catch { /* already unloaded by the test */ }
  booted = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const BASE_DRAFT: ConnectionDraft = {
  ...DEFAULT_DRAFT,
  repository: "acme/notes",
  branch: "main",
  prefix: "vault",
  clientId: "Iv1.testclient",
};

function syncPlan(overrides: Partial<SyncPlan> = {}): SyncPlan {
  return {
    snapshot: {
      repository: { id: "42", path: "acme/notes", private: true, webUrl: "https://github.com/acme/notes" },
      head: HEAD,
      entries: new Map(),
    },
    initial: false,
    items: [],
    blocked: [],
    previouslyTracked: 0,
    ...overrides,
  };
}

function applyResult(overrides: Partial<ApplyResult> = {}): ApplyResult {
  return { pulled: 0, uploaded: 0, skipped: 0, more: 0, morePulls: false, morePushes: false, ...overrides };
}

interface BootOptions {
  draft?: Partial<ConnectionDraft>;
  /** Defaults to true: a stored OAuth session for the bound connection. */
  credentials?: boolean;
  /** Defaults to false: no first-sync approval recorded. */
  approved?: boolean;
  /** Extra state fields merged into the approved journal, e.g. a pending write. */
  state?: Record<string, unknown>;
  /** Defaults to false: the desktop plugin, which also owns a status bar item. */
  mobile?: boolean;
}

interface Host {
  plugin: PluginUnderTest;
  keys: { readonly state: string; readonly auth: string };
  ready(): Promise<void>;
  settle(rounds?: number): Promise<void>;
  advance(ms: number): Promise<void>;
  engine(): FakeEngineInstance;
  auth(): FakeAuthInstance;
  /** Scripts the fake engine answers with; safe to assign before ready(). */
  scripts: {
    plan: () => unknown;
    result: () => unknown;
    preview: () => unknown;
  };
  /** Foreground calls the plugin permitted to upload when it made the call. */
  uploads(): FakeEngineInstance["calls"];
  clickRibbon(): void;
  ribbonLabel(): string;
  modify(path: string): void;
  edit(path: string): void;
  createFolder(path: string): void;
  setVisibility(state: "visible" | "hidden"): void;
  goOffline(): void;
  goOnline(): void;
  storedState(): Record<string, unknown> | null;
  openedModals(): Array<{ title: string; opened: boolean }>;
  notices: string[];
}

async function boot(options: BootOptions = {}): Promise<Host> {
  const draft: ConnectionDraft = { ...BASE_DRAFT, ...options.draft };
  const connection = validateConnection(draft);
  const keys = await bindingKeys(connection);
  M.obsidian.Platform.isMobileApp = options.mobile === true;

  const storage = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const vaultHandlers = new Map<string, (...args: unknown[]) => void>();
  const workspaceHandlers = new Map<string, (...args: unknown[]) => void>();
  let layoutReady: (() => void) | undefined;

  storage.set(DRAFT_KEY, draft);
  if (options.credentials !== false) {
    secrets.set(`${CREDENTIAL_KEY_PREFIX}${keys.auth}`, JSON.stringify({ accessToken: "gho_test_token" }));
  }
  if (options.approved) {
    storage.set(`${STATE_KEY_PREFIX}${keys.state}`, {
      version: 1,
      head: HEAD,
      repositoryId: "42",
      anchors: [],
      foregroundApproval: keys.auth,
      ...options.state,
    });
  }

  const app = {
    vault: {
      configDir: ".obsidian",
      getFiles: () => [],
      on(event: string, handler: (...args: unknown[]) => void) {
        vaultHandlers.set(event, handler);
        return { event, handler };
      },
    },
    workspace: {
      on(event: string, handler: (...args: unknown[]) => void) {
        workspaceHandlers.set(event, handler);
        return { event, handler };
      },
      onLayoutReady(run: () => void) { layoutReady = run; },
    },
    secretStorage: {
      getSecret: (id: string) => secrets.get(id) ?? null,
      setSecret: (id: string, value: string) => { secrets.set(id, value); },
    },
    loadLocalStorage: (name: string) => (storage.has(name) ? storage.get(name) : null),
    saveLocalStorage: (name: string, value: unknown) => { storage.set(name, value); },
  };

  const plugin = new UniversalGitlessSync(
    app as unknown as App,
    { id: "universal-gitless-sync" } as unknown as PluginManifest,
  ) as unknown as PluginUnderTest;
  booted = plugin;
  plugin.onload();

  const settle = async (rounds = 6): Promise<void> => {
    for (let i = 0; i < rounds; i++) await vi.advanceTimersByTimeAsync(0);
  };
  const advance = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
  const engine = (): FakeEngineInstance => {
    const instance = M.slot.engine;
    if (!instance) throw new Error("the plugin has not built its runtime yet");
    return instance as FakeEngineInstance;
  };

  return {
    plugin,
    keys,
    scripts: M.scripts,
    ready: async () => {
      if (!layoutReady) throw new Error("onLayoutReady was never registered");
      layoutReady();
      await settle();
    },
    settle,
    advance,
    engine,
    auth: () => {
      const instance = M.slot.auth;
      if (!instance) throw new Error("the plugin has not built its runtime yet");
      return instance as FakeAuthInstance;
    },
    uploads: () => engine().calls.filter(call => call.uploadAtCall),
    clickRibbon: () => {
      const ribbon = plugin.__ribbon;
      if (!ribbon) throw new Error("no ribbon icon was registered");
      ribbon.callback();
    },
    ribbonLabel: () => {
      const ribbon = plugin.__ribbon;
      if (!ribbon) throw new Error("no ribbon icon was registered");
      return ribbon.element.getAttribute("aria-label") ?? "";
    },
    modify: (path: string) => {
      const handler = vaultHandlers.get("modify");
      if (!handler) throw new Error("no vault modify handler was registered");
      handler({ path });
    },
    edit: (path: string) => {
      const handler = workspaceHandlers.get("editor-change");
      if (!handler) throw new Error("no editor-change handler was registered");
      handler({}, { file: { path } });
    },
    createFolder: (path: string) => {
      const handler = vaultHandlers.get("create");
      if (!handler) throw new Error("no vault create handler was registered");
      handler(new M.TFolder(path));
    },
    setVisibility: (state: "visible" | "hidden") => {
      doc.visibilityState = state;
      doc.fire("visibilitychange");
    },
    goOffline: () => { nav.onLine = false; win.fire("offline"); },
    goOnline: () => { nav.onLine = true; win.fire("online"); },
    storedState: () => {
      const value = storage.get(`${STATE_KEY_PREFIX}${keys.state}`);
      return value === undefined || value === null ? null : value as Record<string, unknown>;
    },
    openedModals: () => M.modalLog.filter(modal => modal.opened).map(modal => ({ title: modal.title, opened: modal.opened })),
    notices: M.notices,
  };
}

describe("scheduled engine opt-in", () => {
  it("stays idle until the first sync is approved, and asks for a preview instead", async () => {
    const host = await boot({ approved: false });
    await host.settle();
    // onload alone is not an opt-in; no runtime work is attempted before the layout is ready.
    expect(M.slot.engine).toBeNull();

    await host.ready();
    await host.advance(QUIET * 3);
    host.modify("notes/a.md");
    host.createFolder("notes");
    await host.advance(QUIET * 2);
    expect(host.engine().calls).toHaveLength(0);
    expect(host.engine().previewCalls).toHaveLength(0);

    // A ribbon click is allowed to look, but it must not sync without the recorded approval.
    host.clickRibbon();
    await host.settle();
    expect(host.engine().calls).toHaveLength(0);
    expect(host.engine().previewCalls).toHaveLength(1);
    expect(host.openedModals()).toHaveLength(1);
  });

  it("stays idle without credentials and routes a click to device authorization", async () => {
    const host = await boot({ approved: true, credentials: false });
    await host.ready();
    await host.advance(QUIET * 2);
    expect(await host.plugin.hasCredentials()).toBe(false);
    expect(host.engine().calls).toHaveLength(0);

    host.clickRibbon();
    await host.settle();
    expect(host.engine().calls).toHaveLength(0);
    expect(host.engine().previewCalls).toHaveLength(0);
    expect(host.auth().authorizeCalls).toBe(1);
  });

  it("does not start a scheduled run before the layout is ready", async () => {
    const host = await boot({ approved: true });
    // Even with approved credentials on disk, nothing is bound until the workspace is ready.
    await host.advance(QUIET * 2);
    expect(M.slot.engine).toBeNull();

    await host.ready();
    expect(host.engine().calls).toHaveLength(1);
    expect(await host.plugin.hasCredentials()).toBe(true);
  });
});

describe("approved connection", () => {
  it("takes one immediate pull, then a single upload after the last managed save", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();

    const first = host.engine().calls[0];
    expect(host.engine().calls).toHaveLength(1);
    expect(first?.at).toBe(BASE);
    // The catch-up may not upload: the vault has not been quiet for a full window yet.
    expect(first?.uploadAtCall).toBe(false);

    host.modify("notes/a.md");
    await host.advance(30_000);
    host.modify("notes/b.md");
    const lastSave = BASE + 30_000;

    // Not managed, not a managed extension, or our own guarded download: none of these postpone the
    // upload, so they are fired later and the deadline must stay pinned to the last real save.
    await host.advance(20_000);
    host.modify(".obsidian/app.json");
    host.modify("notes/diagram.canvas");
    M.writing.add("notes/incoming.md");
    host.modify("notes/incoming.md");
    M.writing.delete("notes/incoming.md");

    await host.advance(lastSave + QUIET - Date.now() - 1);
    expect(host.uploads()).toHaveLength(0);
    await host.advance(1);
    expect(host.uploads()).toHaveLength(1);
    expect(host.uploads()[0]?.at).toBe(lastSave + QUIET);
    // Upload permission was already true when the engine was called, not afterwards.
    expect(host.uploads()[0]?.uploadAtCall).toBe(true);
    expect(host.engine().applyCalls).toHaveLength(0);
  });

  it("treats a folder event as a managed change", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.advance(10_000);
    host.createFolder("Archive");
    const folderAt = BASE + 10_000;
    await host.advance(QUIET - 1);
    expect(host.uploads()).toHaveLength(0);
    await host.advance(1);
    expect(host.uploads()).toHaveLength(1);
    expect(host.uploads()[0]?.at).toBe(folderAt + QUIET);
  });

  it("tracks the provider in the ribbon and follows a saved connection change", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    expect(host.ribbonLabel()).toBe("同步至 GitHub");
    expect(M.tooltips.get(host.plugin.__ribbon?.element as object)).toBe("同步至 GitHub");

    host.plugin.saveDraft({ ...BASE_DRAFT, provider: "gitlab", baseUrl: "https://gitlab.com" });
    await host.settle();
    expect(host.ribbonLabel()).toBe("同步至 GitLab");
    expect(M.tooltips.get(host.plugin.__ribbon?.element as object)).toBe("同步至 GitLab");

    host.plugin.saveDraft({ ...BASE_DRAFT, provider: "github" });
    await host.settle();
    expect(host.ribbonLabel()).toBe("同步至 GitHub");
  });

  it("syncs manually on a ribbon click without waiting for the quiet window, and never allows deletion", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);

    // A fresh save re-arms the quiet window, so the scheduler has nothing due right now.
    host.modify("notes/a.md");
    await host.settle();
    const before = host.engine().calls.length;

    // Hold the manual run in flight so the call under test cannot be confused with a later
    // scheduled catch-up that re-activation queues once the manual operation finishes.
    host.engine().defer();
    host.clickRibbon();
    await host.settle();

    expect(host.engine().calls).toHaveLength(before + 1);
    const manual = host.engine().calls.at(-1);
    // Same instant as the click: the quiet window is not part of the manual path.
    expect(manual?.at).toBe(BASE);
    expect(manual?.uploadAtCall).toBe(true);
    expect(manual?.suspendedAtCall).toBe(false);
    // Only approval and the upload gate are handed over. `apply` - the one entry point that takes
    // allowDeletes - is never reached from a ribbon click, so a click cannot delete anything.
    expect(manual?.optionKeys).toEqual(["approval", "mayUpload", "suspended"]);
    expect(host.engine().applyCalls).toHaveLength(0);

    host.engine().release();
    await host.settle();
    expect(host.engine().applyCalls).toHaveLength(0);
    expect(host.openedModals()).toHaveLength(0);
  });
});

describe("availability", () => {
  it("gates the whole scheduler on the automatic toggle while leaving manual sync usable", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);

    host.plugin.setAutomatic(false);
    await host.settle();
    host.modify("notes/a.md");
    await host.advance(QUIET * 2);
    expect(host.engine().calls).toHaveLength(1);
    expect(host.plugin.automaticEnabled).toBe(false);

    // Manual sync is not part of the automatic opt-in and keeps working.
    host.clickRibbon();
    await host.settle();
    expect(host.engine().calls).toHaveLength(2);
    expect(host.engine().calls[1]?.uploadAtCall).toBe(true);

    host.plugin.setAutomatic(true);
    await host.settle();
    expect(host.engine().calls).toHaveLength(3);
    expect(host.engine().calls[2]?.uploadAtCall).toBe(false);
  });

  it("queues a ribbon click that arrives during a scheduled run instead of overlapping it", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);

    host.engine().defer();
    host.modify("notes/a.md");
    await host.advance(QUIET);
    const scheduled = host.engine().calls.at(-1);
    expect(scheduled?.uploadAtCall).toBe(true);

    // One run at a time: the click is remembered, not started next to the scheduled run.
    const running = host.engine().calls.length;
    host.clickRibbon();
    await host.settle();
    expect(host.engine().calls).toHaveLength(running);
    expect(host.notices.some(message => message.includes("已排队"))).toBe(true);

    host.engine().release();
    await host.settle();
    // The queued click runs immediately afterwards, still permitted to upload.
    expect(host.engine().calls.length).toBeGreaterThan(running);
    expect(host.engine().calls.at(-1)?.uploadAtCall).toBe(true);
    expect(host.engine().applyCalls).toHaveLength(0);
  });

  it("stops scheduling while offline and resumes with a pull when the network returns", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);

    host.goOffline();
    await host.settle();
    host.modify("notes/a.md");
    await host.advance(QUIET * 2);
    expect(host.engine().calls).toHaveLength(1);

    // Offline also blocks a manual click.
    host.clickRibbon();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);
    expect(host.notices.length).toBeGreaterThan(0);

    host.goOnline();
    await host.settle();
    expect(host.engine().calls).toHaveLength(2);
    expect(host.engine().calls[1]?.uploadAtCall).toBe(false);
  });

  it("pauses scheduled work while the window is hidden", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);

    host.setVisibility("hidden");
    await host.settle();
    host.modify("notes/a.md");
    await host.advance(QUIET * 2);
    expect(host.engine().calls).toHaveLength(1);

    host.setVisibility("visible");
    await host.settle();
    expect(host.engine().calls).toHaveLength(2);
    expect(host.engine().calls[1]?.uploadAtCall).toBe(false);
  });

  it("stops all scheduled work after unload", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);

    host.plugin.onunload();
    expect(host.engine().stopCalls).toBe(1);
    host.modify("notes/a.md");
    host.clickRibbon();
    await host.advance(QUIET * 3);
    expect(host.engine().calls).toHaveLength(1);
  });

  it("ignores a scheduled result that resolves after unload", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();

    host.engine().defer();
    host.modify("notes/a.md");
    await host.advance(QUIET);
    expect(host.engine().calls).toHaveLength(2);

    const noticesBefore = host.notices.length;
    host.plugin.onunload();
    host.engine().release();
    await host.settle();
    await host.advance(QUIET * 2);

    expect(host.engine().calls).toHaveLength(2);
    expect(host.engine().applyCalls).toHaveLength(0);
    expect(host.notices.length).toBe(noticesBefore);
    expect(host.storedState()?.pending).toBeUndefined();
  });

  it("revokes upload permission mid-run when the window is hidden or the network drops", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();

    host.engine().defer();
    host.modify("notes/a.md");
    await host.advance(QUIET);
    const running = host.engine().calls.at(-1);
    expect(running?.uploadAtCall).toBe(true);

    // Going offline does not touch the vault, so the quiet-window token still counts as fresh:
    // only the host's own availability decision can refuse the upload here.
    host.goOffline();
    await host.settle();
    expect(running?.mayUpload()).toBe(false);
    host.goOnline();
    await host.settle();
    // Coming back online re-activates scheduling but must not silently re-arm this stale run.
    expect(running?.mayUpload()).toBe(false);

    host.setVisibility("hidden");
    await host.settle();
    expect(running?.mayUpload()).toBe(false);
    expect(host.engine().applyCalls).toHaveLength(0);

    host.engine().release();
    await host.settle();
  });

  it("revokes upload permission for a scheduled run the moment the vault changes again", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();

    host.engine().defer();
    host.modify("notes/a.md");
    await host.advance(QUIET);
    const running = host.engine().calls.at(-1);
    expect(running?.uploadAtCall).toBe(true);
    // The gate the engine will consult immediately before pushing.
    expect(running?.mayUpload()).toBe(true);

    host.modify("notes/b.md");
    await host.settle();
    expect(running?.mayUpload()).toBe(false);
    expect(host.engine().applyCalls).toHaveLength(0);

    // The revoked run ends without uploading, and the deferred upload only comes back after the
    // post-change quiet window has elapsed in full.
    host.engine().release();
    await host.settle();
    await host.advance(QUIET - 1);
    expect(host.engine().calls.at(-1)).toBe(running);
    await host.advance(1);
    expect(host.engine().calls.at(-1)).not.toBe(running);
    expect(host.engine().calls.at(-1)?.uploadAtCall).toBe(true);
  });
});

describe("pending write retention", () => {
  it("keeps an unresolved pending write across scheduled runs", async () => {
    const host = await boot({ approved: true, state: { pending: PENDING } });
    host.scripts.plan = () => syncPlan({ pending: PENDING });

    await host.ready();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);
    expect(host.engine().calls[0]?.uploadAtCall).toBe(false);

    host.modify("notes/a.md");
    await host.advance(QUIET);
    expect(host.engine().calls).toHaveLength(2);
    expect(host.engine().calls[1]?.uploadAtCall).toBe(true);
    await host.settle();

    // Nothing applied, nothing forgotten, nothing reset: the journal is still the baseline record.
    expect(host.storedState()?.pending).toEqual(PENDING);
    expect(host.engine().applyCalls).toHaveLength(0);
    expect(host.engine().forgetCalls).toHaveLength(0);

    // A manual sync also reports it back rather than reporting a clean check.
    host.clickRibbon();
    await host.settle();
    expect(host.engine().calls).toHaveLength(3);
    expect(host.storedState()?.pending).toEqual(PENDING);
  });

  it("re-plans once a previously unresolved write is confirmed resolved", async () => {
    const host = await boot({ approved: true, state: { pending: PENDING } });
    host.scripts.plan = () => syncPlan({ pending: PENDING });
    await host.ready();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);

    // The next foreground report is clean: the plugin should ask for a fresh quiet window so the
    // deferred upload is planned again instead of waiting for the next periodic poll.
    host.scripts.plan = () => syncPlan();
    host.scripts.result = () => applyResult();
    host.modify("notes/a.md");
    await host.advance(QUIET);
    const afterResolution = host.engine().calls.length;
    expect(afterResolution).toBe(2);

    await host.advance(QUIET);
    expect(host.engine().calls.length).toBeGreaterThan(afterResolution);
  });

  it("retains the pending journal when a scheduled upload fails and asks for a retry", async () => {
    const host = await boot({ approved: true, state: { pending: PENDING } });
    host.scripts.plan = () => syncPlan({ pending: PENDING });
    await host.ready();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);

    // A definite, unsent failure: the scheduler is told when to try again, the journal stays.
    host.scripts.result = () => {
      throw new SyncError("network", "网络不可用。", 5_000);
    };
    host.modify("notes/a.md");
    await host.advance(QUIET);
    expect(host.engine().calls).toHaveLength(2);
    await host.settle();

    expect(host.storedState()?.pending).toEqual(PENDING);
    expect(host.engine().applyCalls).toHaveLength(0);
    // The retry waits for the plugin's own backoff (30s for the first failure, longer than the 5s
    // hint), so a provider hiccup cannot become a hot loop.
    const afterFailure = host.engine().calls.length;
    await host.advance(29_000);
    expect(host.engine().calls).toHaveLength(afterFailure);
    await host.advance(2_000);
    expect(host.engine().calls.length).toBeGreaterThan(afterFailure);
  });
});

describe("connection settings", () => {
  function controls(host: Host) {
    const start = M.settingLog.length;
    const tab = host.plugin.settingsTab;
    if (!tab) throw new Error("settings tab is missing");
    tab.display();
    const settings = M.settingLog.slice(start);
    const input = (name: string) => settings.find(setting => setting.name === name)?.input;
    const provider = input("服务平台"), clientId = input("OAuth Client ID"), instance = input("GitLab 实例地址");
    const saveAndAuthorize = settings.flatMap(setting => setting.buttons).find(button => button.text === "保存并授权")?.click;
    if (!provider || !clientId || !instance || !saveAndAuthorize) throw new Error("connection controls are missing");
    return { provider, clientId, instance, saveAndAuthorize };
  }

  it("prefills GitHub for a previously blank draft and authorizes only after the user clicks", async () => {
    const host = await boot({ draft: { clientId: "" }, credentials: false });
    await host.ready();
    const form = controls(host);
    expect(form.clientId.value).toBe(DEFAULT_GITHUB_CLIENT_ID);
    expect(host.auth().authorizeCalls).toBe(0);

    form.saveAndAuthorize();
    await host.settle();
    expect(host.auth().connection).toMatchObject({ provider: "github", clientId: DEFAULT_GITHUB_CLIENT_ID });
    expect(host.auth().authorizeCalls).toBe(1);
  });

  it("keeps each platform's Client ID separate while editing the form", async () => {
    const host = await boot({ draft: { baseUrl: "https://github.com" }, credentials: false });
    await host.ready();
    const form = controls(host);
    expect(form.clientId.value).toBe(BASE_DRAFT.clientId);
    form.provider.edit("gitlab");
    expect(form.instance.value).toBe("https://gitlab.com");
    expect(form.clientId.value).toBe("");
    form.saveAndAuthorize();
    await host.settle();
    expect(host.plugin.draft.provider).toBe("github");
    expect(host.auth().authorizeCalls).toBe(0);

    form.clientId.edit("team-gitlab-app");
    form.provider.edit("github");
    expect(form.clientId.value).toBe(BASE_DRAFT.clientId);
    form.provider.edit("gitlab");
    expect(form.clientId.value).toBe("team-gitlab-app");
    form.saveAndAuthorize();
    await host.settle();
    expect(host.auth().connection).toMatchObject({ provider: "gitlab", clientId: "team-gitlab-app" });
    expect(host.auth().authorizeCalls).toBe(1);
  });
});

describe("surface", () => {
  it("registers a status bar entry on desktop and none on mobile, keeping the ribbon", async () => {
    const desktop = await boot({ approved: true });
    await desktop.ready();
    expect(desktop.plugin.__statusBar).not.toBeNull();
    expect(desktop.plugin.__statusBar?.getAttribute("role")).toBe("button");
    desktop.plugin.onunload();

    M.reset();
    booted = undefined;
    const mobile = await boot({ approved: true, mobile: true });
    await mobile.ready();
    expect(mobile.plugin.__statusBar).toBeNull();
    expect(mobile.plugin.__ribbon).not.toBeNull();
    expect(mobile.ribbonLabel()).toBe("同步至 GitHub");
    expect(mobile.engine().calls).toHaveLength(1);
  });

  it("counts a managed editor change as activity but ignores one outside the vault scope", async () => {
    const host = await boot({ approved: true });
    await host.ready();
    await host.settle();
    expect(host.engine().calls).toHaveLength(1);

    await host.advance(10_000);
    // A `.canvas` path is outside the managed scope, so it must not re-arm the quiet window: the
    // upload still lands exactly one window after the layout became ready.
    host.edit("diagram.canvas");
    await host.advance(QUIET - 10_000 - 1);
    expect(host.uploads()).toHaveLength(0);
    await host.advance(1);
    expect(host.uploads()).toHaveLength(1);

    // A managed note re-arms the window and delays the next upload.
    await host.advance(10_000);
    const baseline = host.uploads().length;
    host.edit("notes/a.md");
    const editAt = BASE + QUIET + 10_000;
    await host.advance(QUIET - 1);
    expect(host.uploads()).toHaveLength(baseline);
    await host.advance(1);
    expect(host.uploads()).toHaveLength(baseline + 1);
    expect(host.uploads().at(-1)?.at).toBe(editAt + QUIET);
  });
});
