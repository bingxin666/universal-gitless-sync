import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";

const obsidian = vi.hoisted(() => ({
  Platform: { isDesktopApp: false },
  TFile: class { path = "Note.md"; stat = { size: 3 }; },
  TFolder: class {},
}));
vi.mock("obsidian", () => obsidian);
import { ObsidianVault } from "../src/vault";

const utf8 = (value: string) => new TextEncoder().encode(value);

function setup() {
  const file = new obsidian.TFile();
  let text = "old";
  let open = false;
  let deferred = false;
  let openDuringProcess = false;
  const process = vi.fn(async (_file: unknown, edit: (current: string) => string) => {
    if (openDuringProcess) open = true;
    text = edit(text);
    return text;
  });
  const app = {
    workspace: { iterateAllLeaves: (visit: (leaf: unknown) => void) => {
      if (open) visit({ view: { getViewType: () => "markdown", file: { path: "note.md" } } });
      if (deferred) visit({ isDeferred: true, getViewState: () => ({ type: "markdown", state: { file: "Note.md" } }) });
    } },
    vault: { configDir: ".obsidian", adapter: {}, getAbstractFileByPath: () => file,
      process, readBinary: async () => utf8(text).buffer },
  } as unknown as App;
  return { vault: new ObsidianVault(app), process, text: () => text,
    setText: (value: string) => { text = value; }, setOpen: () => { open = true; },
    openDuringProcess: () => { openDuringProcess = true; }, setDeferred: () => { deferred = true; } };
}

describe("guarded Obsidian pull", () => {
  it("does not write an open note, including a case alias in another tab", async () => {
    const h = setup();
    h.setOpen();
    expect(h.vault.isPullDeferred("Note.md")).toBe(true);
    expect(await h.vault.write("Note.md", utf8("old"), utf8("new"))).toBe(false);
    expect(h.process).not.toHaveBeenCalled();
    expect(h.text()).toBe("old");
  });

  it("leaves a background tab unopened and untouched", async () => {
    const h = setup();
    h.setDeferred();
    expect(await h.vault.write("Note.md", utf8("old"), utf8("new"))).toBe(false);
    expect(h.process).not.toHaveBeenCalled();
  });

  it("checks open tabs again at the guarded write, not just at the start", async () => {
    const h = setup();
    h.openDuringProcess();
    expect(await h.vault.write("Note.md", utf8("old"), utf8("new"))).toBe(false);
    expect(h.process).toHaveBeenCalledOnce();
    expect(h.text()).toBe("old");
  });

  it("rechecks foreground availability inside Vault.process and clears its write marker", async () => {
    const h = setup();
    let guardCalls = 0;
    const canWrite = () => {
      if (++guardCalls === 1) return true;
      expect(h.vault.isWriting("Note.md")).toBe(true);
      expect(h.vault.isWriting("Other.md")).toBe(false);
      return false;
    };
    expect(await h.vault.write("Note.md", utf8("old"), utf8("new"), canWrite)).toBe(false);
    expect(h.process).toHaveBeenCalledOnce();
    expect(h.text()).toBe("old");
    expect(h.vault.isWriting("Note.md")).toBe(false);
  });

  it("updates a closed unchanged note but does not replace other saved bytes", async () => {
    const h = setup();
    h.setText("other editor wrote this");
    expect(await h.vault.write("Note.md", utf8("old"), utf8("new"))).toBe(false);
    expect(h.text()).toBe("other editor wrote this");
    h.setText("old");
    expect(await h.vault.write("Note.md", utf8("old"), utf8("new"))).toBe(true);
    expect(h.text()).toBe("new");
  });
});