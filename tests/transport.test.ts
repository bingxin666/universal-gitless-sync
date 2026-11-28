import { afterEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "../src/model";

const obsidian = vi.hoisted(() => ({ requestUrl: vi.fn(), Platform: { isDesktopApp: false } }));
vi.mock("obsidian", () => obsidian);
const desktop = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../src/desktop-git-http", () => ({ sendDesktopGitHttp: desktop.send }));
import { ObsidianTransport } from "../src/transport";
import { ApiClient } from "../src/providers/http";
import { MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, SyncError } from "../src/model";

function setup(provider: "github" | "gitlab" = "gitlab") {
  const connection: Connection = { provider, baseUrl: provider === "github" ? "https://github.com" : "https://git.example.test/forge",
    repository: "team/notes", branch: "main", prefix: "vault", clientId: "PublicClientId", access: "write" };
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  obsidian.requestUrl.mockImplementation(async () => ({ status: 200, headers: { "content-type": "application/json" },
    arrayBuffer: new TextEncoder().encode("{}").buffer }));
  desktop.send.mockImplementation(async () => ({ status: 200, headers: {}, bytes: new Uint8Array([1, 2, 3]) }));
  return { transport: new ObsidianTransport(connection), fetch };
}

/* ------------------------------------------------------------------ */
/* Git Smart HTTP fixtures                                             */
/* ------------------------------------------------------------------ */

const BASE = "https://git.example.test/forge";
const REPO = `${BASE}/team/notes.git`;
const TOKEN = "glpat-example-token-value";
const basic = (token = TOKEN): string => `Basic ${btoa(`oauth2:${token}`)}`;
const ADVERTISEMENT = new Uint8Array([0x30, 0x30, 0x31, 0x65, 0x23, 0x20]);
/** A subarray view: the wire must carry exactly these bytes, not the whole buffer. */
const packBody = (): Uint8Array => {
  const backing = new Uint8Array(64);
  backing.fill(0xaa);
  const body = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0x00, 0x00, 0x00, 0x02, 0xff, 0xfe]);
  backing.set(body, 8);
  return backing.subarray(8, 8 + body.length);
};

function gitHeaders(service: "git-upload-pack" | "git-receive-pack", extra: Record<string, string> = {}): Record<string, string> {
  return { accept: `application/x-${service}-advertisement`, authorization: basic(), ...extra };
}

function postHeaders(service: "git-upload-pack" | "git-receive-pack", extra: Record<string, string> = {}): Record<string, string> {
  return { accept: `application/x-${service}-result`, authorization: basic(),
    "content-type": `application/x-${service}-request`, ...extra };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  obsidian.requestUrl.mockReset();
  desktop.send.mockReset();
  obsidian.Platform.isDesktopApp = false;
});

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

describe("GitLab Smart HTTP route allowlist", () => {
  it.each([
    { url: `${REPO}/info/refs?service=git-upload-pack`, method: "GET" as const, service: "git-upload-pack" as const },
    { url: `${REPO}/info/refs?service=git-receive-pack`, method: "GET" as const, service: "git-receive-pack" as const },
  ])("accepts the canonical $service advertisement", async ({ url, method, service }) => {
    const { transport, fetch } = setup();
    const response = await transport.send({ url, method, headers: gitHeaders(service) });
    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toBe(url);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: "GET", redirect: "error", credentials: "omit", mode: "cors",
      cache: "no-store", referrerPolicy: "no-referrer" });
    // Git never travels through Obsidian's native request path.
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
  });

  it.each(["git-upload-pack", "git-receive-pack"] as const)("accepts the canonical %s POST with the exact binary body", async service => {
    const { transport, fetch } = setup();
    const body = packBody();
    await transport.send({ url: `${REPO}/${service}`, method: "POST", headers: postHeaders(service), binaryBody: body, limit: 1024 });
    expect(fetch).toHaveBeenCalledOnce();
    const options = fetch.mock.calls[0]?.[1] as RequestInit;
    expect(fetch.mock.calls[0]?.[0]).toBe(`${REPO}/${service}`);
    expect(options.method).toBe("POST");
    expect(options.body).toBeInstanceOf(ArrayBuffer);
    // Exact bytes, not the surrounding buffer the view was carved from.
    expect(new Uint8Array(options.body as ArrayBuffer)).toEqual(body);
    expect((options.body as ArrayBuffer).byteLength).toBe(body.byteLength);
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
  });

  it("puts the canonical URL on the wire even when the caller spells the host differently", async () => {
    const { transport, fetch } = setup();
    await transport.send({ url: "https://GIT.EXAMPLE.TEST:443/forge/team/notes.git/info/refs?service=git-upload-pack",
      method: "GET", headers: gitHeaders("git-upload-pack") });
    expect(fetch.mock.calls[0]?.[0]).toBe(`${REPO}/info/refs?service=git-upload-pack`);
    obsidian.Platform.isDesktopApp = true;
    await transport.send({ url: "https://GIT.EXAMPLE.TEST:443/forge/team/notes.git/git-receive-pack", method: "POST",
      headers: postHeaders("git-receive-pack"), binaryBody: packBody() });
    expect((desktop.send.mock.calls[0]?.[0] as { url: string }).url).toBe(`${REPO}/git-receive-pack`);
  });

  it("honours the caller's cap and never raises it above the client maximum", async () => {
    const { transport, fetch } = setup();
    const url = `${REPO}/info/refs?service=git-upload-pack`;
    // The exact cap is allowed, one byte more is not.
    fetch.mockResolvedValueOnce(new Response("0123", { status: 200 }));
    await expect(transport.send({ url, method: "GET", headers: gitHeaders("git-upload-pack"), limit: 4 }))
      .resolves.toMatchObject({ status: 200 });
    fetch.mockResolvedValueOnce(new Response("01234", { status: 200 }));
    await expect(transport.send({ url, method: "GET", headers: gitHeaders("git-upload-pack"), limit: 4 }))
      .rejects.toMatchObject({ code: "limit" });
    // A caller asking for more than the client maximum is clamped, not trusted.
    obsidian.Platform.isDesktopApp = true;
    await transport.send({ url, method: "GET", headers: gitHeaders("git-upload-pack"), limit: Number.MAX_SAFE_INTEGER });
    expect((desktop.send.mock.calls[0]?.[0] as { limit: number }).limit).toBe(MAX_RESPONSE_BYTES);
  });

  it.each([
    ["another repository", "https://git.example.test/forge/team/other.git/info/refs?service=git-upload-pack"],
    ["another project group", "https://git.example.test/forge/group/team/notes.git/info/refs?service=git-upload-pack"],
    ["another origin", "https://git.other.test/forge/team/notes.git/info/refs?service=git-upload-pack"],
    ["another deployment root", "https://git.example.test/other/team/notes.git/info/refs?service=git-upload-pack"],
    ["a plain-HTTP endpoint", "http://git.example.test/forge/team/notes.git/info/refs?service=git-upload-pack"],
    ["an unauthenticated repository form", "https://user:pass@git.example.test/forge/team/notes.git/info/refs?service=git-upload-pack"],
    ["an extra query field", `${REPO}/info/refs?service=git-upload-pack&x=1`],
    ["a reordered query", `${REPO}/info/refs?x=1&service=git-upload-pack`],
    ["a duplicate service", `${REPO}/info/refs?service=git-upload-pack&service=git-upload-pack`],
    ["an encoded service", `${REPO}/info/refs?service=git%2Dupload-pack`],
    ["the v2 protocol", `${REPO}/info/refs?service=git-upload-pack&version=2`],
    ["no service", `${REPO}/info/refs`],
    ["an unknown service", `${REPO}/info/refs?service=git-archive-pack`],
    ["a nested upload path", `${REPO}/info/refs/extra?service=git-upload-pack`],
    ["a trailing slash", `${REPO}/info/refs/?service=git-upload-pack`],
    ["an off-service POST", `${REPO}/git-upload-archive`],
    ["a repository root", `${REPO}/`],
    ["a path escape", "https://git.example.test/forge/team/notes.git/../other.git/info/refs?service=git-upload-pack"],
  ])("rejects a Git destination at %s", async (_label, url) => {
    const { transport, fetch } = setup();
    await expect(transport.send({ url, method: "GET", headers: gitHeaders("git-upload-pack") }))
      .rejects.toMatchObject({ code: "config" });
    expect(fetch).not.toHaveBeenCalled();
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
    expect(desktop.send).not.toHaveBeenCalled();
  });

  it("rejects every method swap between the two Git endpoints", async () => {
    const { transport, fetch } = setup();
    const body = packBody();
    for (const url of [`${REPO}/info/refs?service=git-upload-pack`, `${REPO}/info/refs?service=git-receive-pack`]) {
      await expect(transport.send({ url, method: "POST", headers: postHeaders("git-upload-pack"), binaryBody: body }))
        .rejects.toMatchObject({ code: "config" });
    }
    for (const service of ["git-upload-pack", "git-receive-pack"] as const) {
      await expect(transport.send({ url: `${REPO}/${service}`, method: "GET", headers: gitHeaders(service) }))
        .rejects.toMatchObject({ code: "config" });
      await expect(transport.send({ url: `${REPO}/${service}`, method: "PUT", headers: postHeaders(service), binaryBody: body }))
        .rejects.toMatchObject({ code: "config" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("builds no Git endpoint from an unusable or already-suffixed repository path", async () => {
    for (const repository of ["team/notes.git", "notes", "team/notes/../other", "team/not es", "a/b/c/d/e/f/g/h/i"]) {
      const connection: Connection = { provider: "gitlab", baseUrl: BASE, repository, branch: "main", prefix: "",
        clientId: "PublicClientId", access: "write" };
      const transport = new ObsidianTransport(connection);
      const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetch);
      await expect(transport.send({ url: `${BASE}/team/notes.git/info/refs?service=git-upload-pack`, method: "GET",
        headers: gitHeaders("git-upload-pack") })).rejects.toMatchObject({ code: "config" });
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("allows no Git endpoint for GitHub, whose transport stays REST-only", async () => {
    const { transport, fetch } = setup("github");
    await expect(transport.send({ url: "https://github.com/team/notes.git/info/refs?service=git-upload-pack", method: "GET",
      headers: gitHeaders("git-upload-pack") })).rejects.toMatchObject({ code: "config" });
    expect(fetch).not.toHaveBeenCalled();
    expect(desktop.send).not.toHaveBeenCalled();
  });
});

describe("Git request payload contract", () => {
  it("rejects a binary body outside the Git endpoints", async () => {
    const { transport, fetch } = setup();
    const body = packBody();
    for (const url of ["https://git.example.test/forge/api/v4/projects/5", "https://git.example.test/forge/oauth/token",
      "https://git.example.test/forge/team/notes"]) {
      await expect(transport.send({ url, method: "POST", headers: { authorization: "Bearer x" }, binaryBody: body }))
        .rejects.toMatchObject({ code: "config" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires the binary body for a Git POST and refuses a text one", async () => {
    const { transport, fetch } = setup();
    const url = `${REPO}/git-receive-pack`;
    await expect(transport.send({ url, method: "POST", headers: postHeaders("git-receive-pack") })).rejects.toMatchObject({ code: "config" });
    await expect(transport.send({ url, method: "POST", headers: postHeaders("git-receive-pack"), body: "0000PACK" }))
      .rejects.toMatchObject({ code: "config" });
    await expect(transport.send({ url, method: "POST", headers: postHeaders("git-receive-pack"), binaryBody: new Uint8Array(0) }))
      .rejects.toMatchObject({ code: "config" });
    // A string is not a byte array, even though it is iterable.
    await expect(transport.send({ url, method: "POST", headers: postHeaders("git-receive-pack"),
      binaryBody: "PACK" as unknown as Uint8Array })).rejects.toMatchObject({ code: "config" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a Git GET that carries a body and any oversize Git request", async () => {
    const { transport, fetch } = setup();
    const url = `${REPO}/info/refs?service=git-upload-pack`;
    await expect(transport.send({ url, method: "GET", headers: gitHeaders("git-upload-pack"), binaryBody: new Uint8Array([0]) }))
      .rejects.toMatchObject({ code: "config" });
    await expect(transport.send({ url, method: "GET", headers: gitHeaders("git-upload-pack"), body: "x" }))
      .rejects.toMatchObject({ code: "config" });
    const oversized = new Uint8Array(MAX_REQUEST_BYTES + 1);
    await expect(transport.send({ url: `${REPO}/git-receive-pack`, method: "POST",
      headers: postHeaders("git-receive-pack"), binaryBody: oversized })).rejects.toMatchObject({ code: "limit" });
    expect(fetch).not.toHaveBeenCalled();
    expect(desktop.send).not.toHaveBeenCalled();
  });

  it("sends exactly the pkt-line bytes through the desktop transport, uncopied and unreordered", async () => {
    const { transport, fetch } = setup();
    obsidian.Platform.isDesktopApp = true;
    const body = packBody();
    const headers = postHeaders("git-receive-pack");
    const response = await transport.send({ url: `${REPO}/git-receive-pack`, method: "POST", headers, binaryBody: body, limit: 4096 });
    expect(response.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(desktop.send).toHaveBeenCalledOnce();
    const sent = desktop.send.mock.calls[0]?.[0] as { url: string; method: string; headers: Record<string, string>;
      body: Uint8Array; limit: number };
    expect(sent.url).toBe(`${REPO}/git-receive-pack`);
    expect(sent.method).toBe("POST");
    expect(sent.headers).toEqual(headers);
    expect(sent.body).toBe(body);
    expect(sent.body.byteLength).toBe(10);
    expect(sent.limit).toBe(4096);
    // Desktop Git never touches fetch, and Git never touches the native request path.
    expect(fetch).not.toHaveBeenCalled();
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
  });
});

describe("Git credential and header contract", () => {
  const advertisement = `${REPO}/info/refs?service=git-upload-pack`;

  it("accepts only the exact oauth2 Basic value GitLab issues", async () => {
    const { transport, fetch } = setup();
    await transport.send({ url: advertisement, method: "GET", headers: gitHeaders("git-upload-pack") });
    expect(fetch).toHaveBeenCalledOnce();
    const headers = (fetch.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(headers).toEqual({ accept: "application/x-git-upload-pack-advertisement", authorization: basic() });
  });

  it.each([
    ["a bearer token", "Bearer glpat-example-token-value"],
    ["a personal-access-token user", `Basic ${btoa("someone:glpat-example-token-value")}`],
    ["a private-token user", `Basic ${btoa("private-token:glpat-example-token-value")}`],
    ["an empty password", `Basic ${btoa("oauth2:")}`],
    ["a missing user", `Basic ${btoa(":glpat-example-token-value")}`],
    ["a non-canonical base64", `Basic ${btoa("oauth2:token").slice(0, -1)}`],
    ["a non-base64 value", "Basic oauth2:token"],
    ["a padded-token with a newline", `Basic ${btoa("oauth2:tok\nen")}`],
    ["a bare token", "glpat-example-token-value"],
    ["a cookie", `oauth2=${TOKEN}`],
  ])("rejects %s before anything is sent", async (_label, authorization) => {
    const { transport, fetch } = setup();
    await expect(transport.send({ url: advertisement, method: "GET",
      headers: { accept: "application/x-git-upload-pack-advertisement", authorization } }))
      .rejects.toMatchObject({ code: "config" });
    expect(fetch).not.toHaveBeenCalled();
    expect(desktop.send).not.toHaveBeenCalled();
  });

  it("rejects duplicate, mis-cased, cookie and unrelated headers", async () => {
    const { transport, fetch } = setup();
    const advertise = "application/x-git-upload-pack-advertisement";
    const accept: Record<string, string> = { accept: advertise };
    const matrix: ReadonlyArray<Record<string, string>> = [
      // Two credentials would be one credential too many.
      { ...accept, authorization: basic(), Authorization: basic() },
      // A second credential under different casing is a second credential.
      { ...accept, Authorization: basic() },
      { ...accept, authorization: basic(), cookie: `session=${TOKEN}` },
      { ...accept, authorization: basic(), "x-http-method-override": "POST" },
      { ...accept, authorization: basic(), "content-type": "application/x-git-upload-pack-request" },
      { accept: advertise, authorization: basic(), "git-protocol": "version=2" },
      { authorization: basic() },
      {},
      { accept: "application/x-git-receive-pack-advertisement", authorization: basic() },
      { accept: "application/x-git-upload-pack-advertisement; charset=utf-8", authorization: basic() },
      { ...accept, authorization: basic(), host: "git.other.test" },
      // A header value that could smuggle a second line onto the wire.
      { ...accept, authorization: `${basic()}\r\nX-Injected: 1` },
    ];
    for (const headers of matrix) {
      await expect(transport.send({ url: advertisement, method: "GET", headers })).rejects.toMatchObject({ code: "config" });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(desktop.send).not.toHaveBeenCalled();
  });

  it("accepts only the explicit v0 protocol header for a POST, and never defaults to v2", async () => {
    const { transport, fetch } = setup();
    const service = "git-receive-pack";
    const url = `${REPO}/${service}`;
    const body = packBody();
    await transport.send({ url, method: "POST", headers: postHeaders(service, { "git-protocol": "version=0" }), binaryBody: body });
    expect(fetch).toHaveBeenCalledOnce();
    expect((fetch.mock.calls[0]?.[1] as RequestInit).headers).toMatchObject({ "git-protocol": "version=0" });
    for (const value of ["version=1", "version=2", "0", "version=0 ", "version=0, version=2"]) {
      await expect(transport.send({ url, method: "POST", headers: postHeaders(service, { "git-protocol": value }), binaryBody: body }))
        .rejects.toMatchObject({ code: "config" });
    }
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("never lets a credential choose the destination", async () => {
    const { transport, fetch } = setup();
    // A valid Git credential on a non-Git destination does not create a Git route.
    await expect(transport.send({ url: "https://git.example.test/forge/team/notes", method: "GET",
      headers: { accept: "application/x-git-upload-pack-advertisement", authorization: basic() } }))
      .rejects.toMatchObject({ code: "config" });
    // A Git-shaped header on a REST path is still a REST request: it takes the
    // ordinary CORS path and never becomes a Git endpoint.
    await transport.send({ url: "https://git.example.test/forge/api/v4/projects/5", method: "GET",
      headers: { accept: "application/x-git-upload-pack-advertisement", authorization: basic() } });
    expect(fetch).toHaveBeenCalledOnce();
    // And a Git destination with a bearer token is still refused, not downgraded to REST.
    await expect(transport.send({ url: `${REPO}/info/refs?service=git-upload-pack`, method: "GET",
      headers: { accept: "application/x-git-upload-pack-advertisement", authorization: "Bearer token" } }))
      .rejects.toMatchObject({ code: "config" });
    // Still just the one REST call above: the refused Git request sent nothing.
    expect(fetch).toHaveBeenCalledOnce();
    expect(desktop.send).not.toHaveBeenCalled();
  });

  it("never echoes the token, body or URL in an error", async () => {
    const { transport } = setup();
    const body = packBody();
    const failures: unknown[] = [];
    for (const send of [
      () => transport.send({ url: `${REPO}/info/refs?service=git-upload-pack`, method: "GET",
        headers: { accept: "application/x-git-upload-pack-advertisement", authorization: "Bearer secret-token-xyz" } }),
      () => transport.send({ url: `${REPO}/git-receive-pack`, method: "POST",
        headers: { accept: "application/x-git-receive-pack-result", authorization: "Bearer secret-token-xyz",
          "content-type": "application/x-git-receive-pack-request" }, binaryBody: body }),
      () => transport.send({ url: "https://elsewhere.test/steal.git/git-receive-pack", method: "POST",
        headers: { accept: "application/x-git-receive-pack-result", authorization: basic("secret-token-xyz"),
          "content-type": "application/x-git-receive-pack-request" }, binaryBody: body }),
    ]) {
      try { await send(); } catch (error) { failures.push(error); }
    }
    expect(failures).toHaveLength(3);
    for (const error of failures) {
      expect(error).toBeInstanceOf(SyncError);
      const message = (error as Error).message;
      expect(message).not.toContain("secret-token-xyz");
      expect(message).not.toContain(basic("secret-token-xyz"));
      expect(message).not.toContain(btoa("oauth2:secret-token-xyz"));
      expect(message).not.toContain("elsewhere.test");
      expect(message).not.toContain("PACK");
    }
  });
});

describe("Git failure handling", () => {
  const advertisement = `${REPO}/info/refs?service=git-upload-pack`;

  it("stops on a browser CORS/redirect failure without a retry or a native fallback", async () => {
    const { transport, fetch } = setup();
    fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(transport.send({ url: advertisement, method: "GET", headers: gitHeaders("git-upload-pack") }))
      .rejects.toMatchObject({ code: "network" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
    expect(desktop.send).not.toHaveBeenCalled();
  });

  it("stops on a server redirect, never follows it and never sends to its Location", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const { transport, fetch } = setup();
      fetch.mockResolvedValueOnce(new Response(null, { status,
        headers: { location: "https://evil.test/steal.git/info/refs" } }));
      const error = await transport.send({ url: advertisement, method: "GET", headers: gitHeaders("git-upload-pack") })
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(SyncError);
      expect((error as SyncError).code).toBe("protocol");
      expect((error as SyncError).message).not.toContain("evil.test");
      // Exactly one request, to the pinned URL: a redirect is never replayed.
      expect(fetch.mock.calls.map(call => call[0])).toEqual([advertisement]);
    }
  });

  it("propagates a desktop transport refusal once and does not fall back to fetch", async () => {
    const { transport, fetch } = setup();
    obsidian.Platform.isDesktopApp = true;
    desktop.send.mockRejectedValueOnce(new SyncError("protocol", "Git 服务返回了重定向，已停止请求。"));
    await expect(transport.send({ url: advertisement, method: "GET", headers: gitHeaders("git-upload-pack") }))
      .rejects.toMatchObject({ code: "protocol" });
    expect(desktop.send).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("bounds the advertisement while streaming", async () => {
    const { transport, fetch } = setup();
    fetch.mockResolvedValueOnce(new Response(ADVERTISEMENT, { status: 200 }));
    await expect(transport.send({ url: advertisement, method: "GET", headers: gitHeaders("git-upload-pack"), limit: 3 }))
      .rejects.toMatchObject({ code: "limit" });
  });
});

describe("GitLab device bootstrap scope allowlist", () => {
  const url = "https://git.example.test/forge/oauth/authorize_device";
  const grant = "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code";

  it("accepts exactly the approved scopes, including the write_repository pair", async () => {
    const { transport } = setup();
    for (const scope of ["api", "read_api", "api%20write_repository"]) {
      await transport.send({ url, method: "POST", body: `client_id=PublicClientId&${grant}&scope=${scope}`,
        headers: { "content-type": "application/x-www-form-urlencoded" } });
    }
    expect(obsidian.requestUrl).toHaveBeenCalledTimes(3);
  });

  it.each(["write_repository", "api write_repository read_api", "api%20write_repository%20write_user", "api,write_repository",
    "API", "api "])("rejects the unapproved scope %s", async scope => {
    const { transport } = setup();
    await expect(transport.send({ url, method: "POST", body: `client_id=PublicClientId&${grant}&scope=${scope}` }))
      .rejects.toMatchObject({ code: "config" });
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
  });

  it("never sends an authorization header on the public bootstrap", async () => {
    const { transport } = setup();
    await expect(transport.send({ url, method: "POST", body: `client_id=PublicClientId&${grant}&scope=api%20write_repository`,
      headers: { authorization: basic() } })).rejects.toMatchObject({ code: "config" });
    expect(obsidian.requestUrl).not.toHaveBeenCalled();
  });
});
