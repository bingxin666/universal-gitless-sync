import { describe, expect, it } from "vitest";
import { assertNoPathAliases, blobOid, canonicalGitLabBase, DEFAULT_DRAFT, DEFAULT_GITHUB_CLIENT_ID,
  inManagedScope, isLfsPointer, isPortablePath, randomId, readDraft, repositoryPath, validateConnection } from "../src/safety";

function draft() { return { ...DEFAULT_DRAFT, repository: "alice/private", clientId: "Iv1.example".replace(".", "-") }; }

describe("connection validation", () => {
  it("pins GitHub.com and rejects a GitLab-style namespace", () => {
    expect(validateConnection({ ...draft(), baseUrl: "https://elsewhere.invalid" }).baseUrl).toBe("https://github.com");
    expect(() => validateConnection({ ...draft(), repository: "group/subgroup/repo" })).toThrow();
  });
  it("accepts a self-hosted HTTPS installation and nested namespace", () => {
    expect(validateConnection({ ...draft(), provider: "gitlab", baseUrl: "https://CODE.example:8443/forge/",
      repository: "group/subgroup/repo", branch: "notes/main" })).toMatchObject({ baseUrl: "https://code.example:8443/forge",
      repository: "group/subgroup/repo", branch: "notes/main" });
  });
  it.each(["http://code.example", "https://u:p@code.example", "https://code.example/?q=x", "https://code.example/#x",
    "https://code.example/a/../b", "https://code.example/%2e%2e", "https://code.example/a//b"])('rejects unsafe URL %s', url => {
    expect(() => canonicalGitLabBase(url)).toThrow();
  });
  it.each(["-danger", "refs/heads/main", "show@{1}", "refs//main", "tags.lock", "ugs-sync/staged", "folder/.name"])(
    "rejects ambiguous ref %s", branch => expect(() => validateConnection({ ...draft(), branch })).toThrow());
  it("does not accept persisted extra fields", () => {
    expect(readDraft({ provider: "unknown", token: "extra" })).toEqual(DEFAULT_DRAFT);
  });
  it("prefills GitHub for new installs and earlier drafts with a missing or blank client ID", () => {
    expect(readDraft(null).clientId).toBe(DEFAULT_GITHUB_CLIENT_ID);
    expect(readDraft({ provider: "github" }).clientId).toBe(DEFAULT_GITHUB_CLIENT_ID);
    expect(readDraft({ provider: "github", clientId: "  " }).clientId).toBe(DEFAULT_GITHUB_CLIENT_ID);
    expect(validateConnection({ ...draft(), clientId: "" }).clientId).toBe(DEFAULT_GITHUB_CLIENT_ID);
  });
  it("preserves an explicit GitHub App Client ID and never silently replaces a malformed override", () => {
    const saved = readDraft({ ...draft(), clientId: "  Iv1.custom-app  " });
    expect(saved.clientId).toBe("Iv1.custom-app");
    expect(validateConnection(saved).clientId).toBe("Iv1.custom-app");
    expect(() => validateConnection({ ...saved, clientId: "not valid" })).toThrow(/GitHub App/);
  });
  it.each(["read", "write"] as const)("requires a separate GitLab Client ID in %s mode", access => {
    const saved = readDraft({ provider: "gitlab", repository: "group/notes", access });
    expect(saved.clientId).toBe("");
    expect(() => validateConnection(saved)).toThrow(/GitLab.*Application ID/);
    expect(readDraft({ ...saved, clientId: DEFAULT_GITHUB_CLIENT_ID }).clientId).toBe("");
    expect(() => validateConnection({ ...saved, clientId: DEFAULT_GITHUB_CLIENT_ID })).toThrow(/GitLab.*Application ID/);
    expect(validateConnection({ ...saved, clientId: "team-application" }).clientId).toBe("team-application");
  });
});

describe("sync paths and exact bytes", () => {
  it.each(["../note.md", "/note.md", "p//note.md", "C:/note.md", "file\\name.md", "dir/COM1.txt", "dir ./note.md",
    "e\u0301.md", "CON.md", "AUX.txt", "Bad\u0000Name.md"])('rejects nonportable path %s', path => {
    expect(isPortablePath(path)).toBe(false);
  });
  it("rejects collisions in leaf names and their parents", () => {
    expect(() => assertNoPathAliases(["Docs/one.md", "docs/two.md"])).toThrow();
    expect(() => assertNoPathAliases(["note.md", "Note.md"])).toThrow();
    expect(() => assertNoPathAliases(["leaf", "leaf/note.md"])).toThrow();
    expect(() => assertNoPathAliases(["docs/note.md", "notes/设计.md"])).not.toThrow();
  });
  it("does not manage config, hidden files or script files", () => {
    expect(inManagedScope("Config/secret.txt", "config")).toBe(false);
    expect(inManagedScope(".github/workflows/a.md", "cfg")).toBe(false);
    expect(inManagedScope("project/run.js", "cfg")).toBe(false);
    expect(inManagedScope("笔记/hello #1.md", "cfg")).toBe(true);
    expect(repositoryPath("vault", "笔记/hello #1.md")).toBe("vault/笔记/hello #1.md");
  });
  it("computes Git blob identity, keeps empty blobs, and detects LFS pointers", async () => {
    expect(await blobOid(new Uint8Array(), "e".repeat(40))).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    const ptr = new TextEncoder().encode(`version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 1234\n`);
    expect(isLfsPointer(ptr)).toBe(true);
    expect(isLfsPointer(new Uint8Array())).toBe(false);
    expect(randomId()).toMatch(/^[0-9a-f-]{36}$/);
  });
});
