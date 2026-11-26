import { afterEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "../src/model";

const obsidian = vi.hoisted(() => ({ requestUrl: vi.fn() }));
vi.mock("obsidian", () => obsidian);
import { ObsidianTransport } from "../src/transport";
import { ApiClient } from "../src/providers/http";
import { SyncError } from "../src/model";

function setup(provider: "github" | "gitlab" = "gitlab") {
  const connection: Connection = { provider, baseUrl: provider === "github" ? "https://github.com" : "https://git.example.test/forge",
    repository: "team/notes", branch: "main", prefix: "vault", clientId: "PublicClientId", access: "write" };
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  obsidian.requestUrl.mockImplementation(async () => ({ status: 200, headers: { "content-type": "application/json" },
    arrayBuffer: new TextEncoder().encode("{}").buffer }));
  return { transport: new ObsidianTransport(connection), fetch };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); obsidian.requestUrl.mockReset(); });

describe("write send boundary", () => {
  it("awaits the final guard after token acquisition and never sends on rejection", async () => {
    const { transport, fetch } = setup("github");
    let reached!: () => void;
    const ready = new Promise<void>(resolve => { reached = resolve; });
    let disallow!: (error: unknown) => void;
    const guard = new Promise<void>((_resolve, reject) => { disallow = reject; });
    const getAccessToken = vi.fn(async () => "example");
    const api = new ApiClient({ origin: "https://api.github.com", transport, getAccessToken });
    const write = api.send("/graphql", { method: "POST", body: "{}", beforeSend: () => {
      reached();
      return guard;
    } }, "write");
    const rejected = expect(write).rejects.toMatchObject({ code: "cancelled" });
    await ready;
    expect(getAccessToken).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    disallow(new SyncError("cancelled", "paused before send"));
    await rejected;
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Obsidian networking", () => {
  it("uses no-redirect CORS fetch without browser sessions for GitLab OAuth token bodies and repository credentials", async () => {
    const { transport, fetch } = setup();
    await transport.send({ url: "https://git.example.test/forge/oauth/token", method: "POST", body: "grant_type=refresh_token&refresh_token=example" });
    await transport.send({ url: "https://git.example.test/forge/api/v4/projects/5", headers: { Authorization: "Bearer test" } });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const call of fetch.mock.calls) expect(call[1]).toMatchObject({ redirect: "error", credentials: "omit", mode: "cors", referrerPolicy: "no-referrer" });
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
  });

  it("allows only the public form body on GitLab's CORS-less grant bootstrap", async () => {
    const { transport, fetch } = setup();
    const url = "https://git.example.test/forge/oauth/authorize_device";
    const body = "client_id=PublicClientId&grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&scope=api";
    await transport.send({ url, method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(obsidian.requestUrl).toHaveBeenCalledTimes(1);
    for (const fields of [`${body}&refresh_token=example`, `${body}&scope=read_api`, `${body}&client_secret=unused`]) {
      await expect(transport.send({ url, method: "POST", body: fields })).rejects.toMatchObject({ code: "config" });
    }
    await expect(transport.send({ url, method: "POST", body, headers: { Authorization: "Bearer test" } })).rejects.toMatchObject({ code: "config" });
    expect(obsidian.requestUrl).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["https://other.example.test/forge/api/v4/projects/5", "https://git.example.test/api/v4/projects/5",
    "http://git.example.test/forge/api/v4/projects/5", "https://git.example.test/forge/api/v4/../oauth/token"])("rejects transport destination %s", async url => {
    const { transport, fetch } = setup();
    await expect(transport.send({ url })).rejects.toMatchObject({ code: "config" });
    expect(fetch).not.toHaveBeenCalled();
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
  });

  it("restricts the GitHub native transport to the two exact device endpoints", async () => {
    const { transport, fetch } = setup("github");
    for (const path of ["/login/device/code", "/login/oauth/access_token"]) {
      await transport.send({ url: "https://github.com" + path, method: "POST", body: "client_id=PublicClientId" });
    }
    await transport.send({ url: "https://api.github.com/graphql", method: "POST", body: "{}" });
    await expect(transport.send({ url: "https://github.com/login/oauth/access_token?extra=1", method: "POST" })).rejects.toMatchObject({ code: "config" });
    expect(obsidian.requestUrl).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses strict fetch rather than native requests for the create-only GitHub bootstrap", async () => {
    const { transport, fetch } = setup("github");
    await transport.send({ url: "https://api.github.com/repos/team/notes/contents/.universal-gitless-sync", method: "PUT",
      headers: { Authorization: "Bearer example", "content-type": "application/json" }, body: "{}" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: "PUT", redirect: "error", credentials: "omit", mode: "cors" });
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
  });

  it("fails closed without falling back to native transport on CORS/redirect errors", async () => {
    const { transport, fetch } = setup();
    fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(transport.send({ url: "https://git.example.test/forge/api/v4/projects/5" })).rejects.toMatchObject({ code: "network" });
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
  });

  it("bounds response bytes while streaming", async () => {
    const { transport, fetch } = setup();
    fetch.mockResolvedValueOnce(new Response("1234567890", { status: 200 }));
    await expect(transport.send({ url: "https://git.example.test/forge/api/v4/projects/5", limit: 5 })).rejects.toMatchObject({ code: "limit" });
  });
});
