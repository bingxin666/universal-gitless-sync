import { Platform, TFile, TFolder } from "obsidian";
import type { App, DataAdapter } from "obsidian";
import type { LocalEntry, LocalVault } from "./engine";
import { MAX_FILE_BYTES, SyncError } from "./model";
import { equalBytes, foldPath, inManagedScope, isPortablePath } from "./safety";

interface DesktopFs {
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }>;
  realpath(path: string): Promise<string>;
}
declare const require: undefined | ((name: "node:fs/promises") => DesktopFs);

/** Desktop-only check: mobile's public Vault API is used without loading Node modules. */
async function assertDesktopPath(adapter: DataAdapter, path: string): Promise<void> {
  if (!Platform.isDesktopApp) return;
  const desktop = adapter as DataAdapter & { getBasePath?: () => string; getFullPath?: (path: string) => string };
  // Do not bypass link checking if a desktop host lacks the Node filesystem.
  if (!desktop.getFullPath || !desktop.getBasePath || typeof require !== "function") {
    throw new SyncError("local", "当前桌面宿主无法验证文件边界，已暂停访问。");
  }
  try {
    // Not executed on mobile and kept external by esbuild.
    const fs = require("node:fs/promises");
    const base = await fs.realpath(desktop.getBasePath());
    const canonical = (s: string) => (Platform.isWin ? s.toLowerCase() : s).replace(/\\/g, "/").replace(/\/$/, "");
    const root = canonical(base);
    let relative = "";
    const pieces = path.split("/");
    for (let i = 0; i < pieces.length; i++) {
      relative = relative ? `${relative}/${pieces[i]}` : pieces[i] ?? "";
      const full = desktop.getFullPath(relative);
      try {
        const info = await fs.lstat(full);
        if (info.isSymbolicLink() || (i < pieces.length - 1 && !info.isDirectory()) ||
          (!info.isDirectory() && !info.isFile()) || !canonical(await fs.realpath(full)).startsWith(root + "/")) {
          throw new SyncError("local", "检测到本地链接或越界路径，未访问该文件。");
        }
      } catch (error) {
        if (typeof error === "object" && error && "code" in error && error.code === "ENOENT") return;
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError("local", "无法安全验证本地文件路径。");
  }
}

function asExactUtf8(bytes: Uint8Array): string | null {
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return equalBytes(new TextEncoder().encode(decoded), bytes) ? decoded : null;
  } catch { return null; }
}

export class ObsidianVault implements LocalVault {
  private readonly writing = new Set<string>();
  constructor(private readonly app: App) {}

  /** Only suppress a vault event from a path whose guarded download is actually writing. */
  isWriting(path: string): boolean { return this.writing.has(path); }

  private async incoming<T>(path: string, write: () => Promise<T>): Promise<T> {
    this.writing.add(path);
    try { return await write(); }
    finally { this.writing.delete(path); }
  }
  get configDir(): string { return this.app.vault.configDir; }
  list(): readonly LocalEntry[] {
    return this.app.vault.getFiles().map(file => ({ path: file.path, size: file.stat.size }));
  }

  async read(path: string): Promise<Uint8Array | null> {
    this.validate(path);
    const vault = this.app.vault;
    await assertDesktopPath(vault.adapter, path);
    const file = vault.getAbstractFileByPath(path);
    if (!file) {
      if (await vault.adapter.exists(path)) throw new SyncError("local", "路径尚未被 Obsidian 索引，不能视为文件不存在。");
      return null;
    }
    if (!(file instanceof TFile)) throw new SyncError("conflict", "本地目标是目录而非文件。");
    if (file.stat.size > MAX_FILE_BYTES) throw new SyncError("limit", "本地文件超过大小限制。");
    return new Uint8Array(await vault.readBinary(file));
  }

  async write(path: string, expected: Uint8Array | null, bytes: Uint8Array, canWrite = () => true): Promise<boolean> {
    this.validate(path);
    const vault = this.app.vault;
    await assertDesktopPath(vault.adapter, path);
    if (!canWrite() || this.isPullDeferred(path)) return false;
    if (expected === null) {
      const segments = path.split("/");
      let dir = "";
      for (const segment of segments.slice(0, -1)) {
        dir = dir ? `${dir}/${segment}` : segment;
        const parent = vault.getAbstractFileByPath(dir);
        if (parent instanceof TFolder) continue;
        if (parent || await vault.adapter.exists(dir)) return false;
        if (!canWrite()) return false;
        try { await this.incoming(dir, () => vault.createFolder(dir)); }
        catch { return false; }
      }
      await assertDesktopPath(vault.adapter, path);
      if (vault.getAbstractFileByPath(path) || await vault.adapter.exists(path) || !canWrite() || this.isPullDeferred(path)) return false;
      try { await this.incoming(path, () => vault.createBinary(path, new Uint8Array(bytes).buffer)); }
      catch { return false; }
      return true;
    }
    const file = vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || !/\.(md|txt)$/i.test(path)) return false;
    const before = asExactUtf8(expected), after = asExactUtf8(bytes);
    if (before === null || after === null) return false;
    // Vault.process rechecks actual text inside Obsidian's serialized read/modify/write.
    const changed = new Error();
    try {
      await this.incoming(path, () => vault.process(file, text => {
        if (!canWrite() || text !== before || file.path !== path || this.isPullDeferred(path)) throw changed;
        return after;
      }));
    } catch (error) {
      if (error === changed) return false;
      throw error;
    }
    const reread = await this.read(path);
    if (!reread || !equalBytes(reread, bytes)) {
      throw new SyncError("local", "本地写入后的字节不一致，没有更新同步基线。");
    }
    return true;
  }

  isPullDeferred(path: string): boolean {
    const target = foldPath(path);
    let open = false;
    this.app.workspace.iterateAllLeaves(leaf => {
      if (open) return;
      if (leaf.isDeferred) {
        const view = leaf.getViewState();
        const file = view.state?.file;
        if (view.type === "markdown" && typeof file === "string" && foldPath(file) === target) open = true;
      } else if (leaf.view.getViewType() === "markdown") {
        const file = (leaf.view as { file?: TFile | null }).file;
        if (file && foldPath(file.path) === target) open = true;
      }
    });
    return open;
  }

  private validate(path: string): void {
    if (!isPortablePath(path) || !inManagedScope(path, this.configDir) || path !== path.normalize("NFC") ||
      foldPath(path).startsWith("ugs-sync/")) throw new SyncError("local", "拒绝访问不在同步范围的文件路径。");
  }
}
