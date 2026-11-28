import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceAuth, EXPIRY_CUSHION_MS, isOAuthCredentials } from "../src/auth";
import type { CredentialStorage, DeviceSession, OAuthCredentials } from "../src/auth";
import { SyncError, type Connection, type HttpRequest, type HttpResponse, type Transport } from "../src/model";

const NOW = 1_700_000_000_000;

/** Mutable clock so tests can advance time without re-stubbing. */
let clock = NOW;

function useClock(): void {
  clock = NOW;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
}

function at(instant: number): void {
  clock = instant;
}
const DEVICE_CODE = "device-code-secret-6f2a";
const ACCESS_TOKEN = "ghu_access_token_value";

function connection(overrides: Partial<Connection> = {}): Connection {
  return {
    provider: "github",
    baseUrl: "https://github.com",
    repository: "acme/notes",
    branch: "main",
    prefix: "vault",
    clientId: "Iv1.public-client-id",
    access: "write",
    ...overrides,
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { "content-type": "application/json", ...headers },
    bytes: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function form(status: number, body: string): HttpResponse {
  return {
    status,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    bytes: new TextEncoder().encode(body),
  };
}

/** Records every request and replays queued responses in order. */
class FakeTransport implements Transport {
  readonly requests: HttpRequest[] = [];
  private readonly queue: Array<HttpResponse | (() => Promise<HttpResponse>)> = [];

  reply(...responses: HttpResponse[]): this {
    this.queue.push(...responses);
    return this;
  }

  fail(error: Error): this {
    this.queue.push(() => Promise.reject(error));
    return this;
  }

  get count(): number {
    return this.requests.length;
  }

  last(): HttpRequest {
    const request = this.requests[this.requests.length - 1];
    if (request === undefined) throw new Error("no request recorded");
    return request;
  }

  fields(index = this.requests.length - 1): Record<string, string> {
    const body = this.requests[index]?.body ?? "";
    const result: Record<string, string> = {};
    for (const pair of body.split("&")) {
      if (pair === "") continue;
      const index = pair.indexOf("=");
      const key = index === -1 ? pair : pair.slice(0, index);
      const value = index === -1 ? "" : pair.slice(index + 1);
      result[decodeURIComponent(key)] = decodeURIComponent(value);
    }
    return result;
  }

  send(request: HttpRequest): Promise<HttpResponse> {
    this.requests.push(request);
    const next = this.queue.shift();
    if (next === undefined) return Promise.reject(new Error(`unexpected request to ${request.url}`));
    return typeof next === "function" ? next() : Promise.resolve(next);
  }
}

class MemoryStorage implements CredentialStorage {
  value: OAuthCredentials | null = null;
  saves = 0;
  clears = 0;

  load(): Promise<OAuthCredentials | null> {
    return Promise.resolve(this.value);
  }

  save(credentials: OAuthCredentials): Promise<void> {
    this.saves += 1;
    this.value = credentials;
    return Promise.resolve();
  }

  clear(): Promise<void> {
    this.clears += 1;
    this.value = null;
    return Promise.resolve();
  }
}

function deviceResponse(overrides: Record<string, unknown> = {}): HttpResponse {
  return json(200, {
    device_code: DEVICE_CODE,
    user_code: "WDJB-MJHT",
    verification_uri: "https://github.com/login/device",
    expires_in: 900,
    interval: 5,
    ...overrides,
  });
}

describe("device authorization request", () => {
  let transport: FakeTransport;
  let storage: MemoryStorage;

  beforeEach(() => {
    useClock();
    transport = new FakeTransport();
    storage = new MemoryStorage();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("posts the public-client device request to the exact GitHub endpoint", async () => {
    transport.reply(deviceResponse());
    const auth = new DeviceAuth(connection(), transport, storage);

    await auth.authorize();

    const request = transport.last();
    expect(request.url).toBe("https://github.com/login/device/code");
    expect(request.method).toBe("POST");
    expect(transport.fields()).toEqual({ client_id: "Iv1.public-client-id" });
    expect(request.body).not.toContain("client_secret");
    expect(request.body).not.toContain("code_verifier");
    // The GitHub App defines its own permissions, so no scope is sent.
    expect(transport.fields()).not.toHaveProperty("scope");
  });

  it("uses the GitLab instance root and the access-derived scope", async () => {
    transport.reply(deviceResponse({
      verification_uri: "https://git.example.com/gitlab/oauth/device",
    }));
    const read = new DeviceAuth(
      connection({ provider: "gitlab", baseUrl: "https://git.example.com/gitlab", access: "read" }),
      transport,
      storage,
    );
    await read.authorize();

    expect(transport.last().url).toBe("https://git.example.com/gitlab/oauth/authorize_device");
    expect(transport.fields()).toEqual({ client_id: "Iv1.public-client-id", scope: "read_api" });

    const write = new DeviceAuth(
      connection({ provider: "gitlab", baseUrl: "https://git.example.com/gitlab/", access: "write" }),
      transport.reply(deviceResponse({ verification_uri: "https://git.example.com/gitlab/oauth/device" })),
      storage,
    );
    await write.authorize();
    expect(transport.fields()["scope"]).toBe("api write_repository");
    expect(transport.last().url).toBe("https://git.example.com/gitlab/oauth/authorize_device");
  });

  it("accepts a form-encoded device response as the official fallback", async () => {
    transport.reply(form(
      200,
      `device_code=${DEVICE_CODE}&user_code=WDJB-MJHT&verification_uri=https%3A%2F%2Fgithub.com%2Flogin%2Fdevice&expires_in=900&interval=5`,
    ));
    const auth = new DeviceAuth(connection(), transport, storage);

    const session = await auth.authorize();
    expect(session.userCode).toBe("WDJB-MJHT");
    expect(session.verificationUrl).toBe("https://github.com/login/device");
  });

  it("rejects a non-github.com base without reaching the network", async () => {
    const auth = new DeviceAuth(connection({ baseUrl: "https://ghe.example.com" }), transport, storage);
    await expect(auth.authorize()).rejects.toMatchObject({ code: "config" });
    expect(transport.count).toBe(0);
  });

  it("rejects plain HTTP GitLab instances", async () => {
    const auth = new DeviceAuth(
      connection({ provider: "gitlab", baseUrl: "http://git.example.com" }),
      transport,
      storage,
    );
    await expect(auth.authorize()).rejects.toMatchObject({ code: "config" });
    expect(transport.count).toBe(0);
  });
});

describe("device session surface", () => {
  let transport: FakeTransport;

  beforeEach(() => {
    useClock();
    transport = new FakeTransport();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function start(overrides: Record<string, unknown> = {}): Promise<DeviceSession> {
    transport.reply(deviceResponse(overrides));
    return new DeviceAuth(connection(), transport, new MemoryStorage()).authorize();
  }

  it("exposes only the fields the UI needs", async () => {
    const session = await start();
    expect(Object.keys(session).sort()).toEqual(["expiresAt", "nextPollAt", "userCode", "verificationUrl"]);
    expect(session.verificationUrl).toBe("https://github.com/login/device");
    expect(session.userCode).toBe("WDJB-MJHT");
    expect(session.expiresAt).toBe(NOW + 900_000);
    expect(session.nextPollAt).toBe(NOW + 5_000);
  });

  it("never exposes the device code", async () => {
    const session = await start();
    expect(JSON.stringify(session)).not.toContain(DEVICE_CODE);
    expect(Object.values(session)).not.toContain(DEVICE_CODE);
  });

  it("prefers the canonical verification page and drops a code-bearing query", async () => {
    const session = await start({
      verification_uri: "https://github.com/login/device?user_code=WDJB-MJHT",
      verification_uri_complete: "https://github.com/login/device?user_code=WDJB-MJHT",
    });
    expect(session.verificationUrl).toBe("https://github.com/login/device");
    expect(session.verificationUrl).not.toContain("?");
  });

  it("falls back to the provider page when no verification URI is returned", async () => {
    const session = await start({ verification_uri: undefined });
    expect(session.verificationUrl).toBe("https://github.com/login/device");
  });

  it.each([
    ["plain HTTP", "http://github.com/login/device"],
    ["another origin", "https://evil.example.com/login/device"],
    ["another path", "https://github.com/login/oauth/authorize"],
    ["embedded credentials", "https://user:pass@github.com/login/device"],
  ])("refuses a verification URL with %s", async (_label, verification_uri) => {
    transport.reply(deviceResponse({ verification_uri }));
    const auth = new DeviceAuth(connection(), transport, new MemoryStorage());
    const failure = await auth.authorize().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SyncError);
    expect((failure as SyncError).code).toBe("protocol");
  });

  it("requires a canonical GitLab verification path under the deployment root", async () => {
    transport.reply(deviceResponse({ verification_uri: "https://git.example.com/gitlab/oauth/device" }));
    const auth = new DeviceAuth(
      connection({ provider: "gitlab", baseUrl: "https://git.example.com/gitlab" }),
      transport,
      new MemoryStorage(),
    );
    expect((await auth.authorize()).verificationUrl).toBe("https://git.example.com/gitlab/oauth/device");

    transport.reply(deviceResponse({ verification_uri: "https://git.example.com/oauth/device" }));
    await expect(auth.authorize()).rejects.toMatchObject({ code: "protocol" });
  });
});

describe("polling", () => {
  let transport: FakeTransport;
  let storage: MemoryStorage;
  let auth: DeviceAuth;

  beforeEach(() => {
    useClock();
    transport = new FakeTransport();
    storage = new MemoryStorage();
    auth = new DeviceAuth(connection(), transport, storage);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function start(): Promise<DeviceSession> {
    transport.reply(deviceResponse());
    const session = await auth.authorize();
    at(session.nextPollAt);
    return session;
  }

  it("refuses a poll before the eligible time without sending anything", async () => {
    transport.reply(deviceResponse());
    const session = await auth.authorize();
    const failure = (await auth.poll(session).catch((error: unknown) => error)) as SyncError;
    expect(failure).toBeInstanceOf(SyncError);
    expect(failure.code).toBe("rate-limit");
    expect(failure.retryAfterMs).toBe(5_000);
    expect(transport.count).toBe(1);
  });

  it("reports pending for authorization_pending", async () => {
    const session = await start();
    const firstPoll = clock;
    transport.reply(json(200, { error: "authorization_pending" }));

    expect(await auth.poll(session)).toBe("pending");
    expect(transport.last().url).toBe("https://github.com/login/oauth/access_token");
    expect(transport.fields()).toEqual({
      client_id: "Iv1.public-client-id",
      device_code: DEVICE_CODE,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    expect(transport.last().body).not.toContain("client_secret");
    // The next eligible time moves one interval past this poll, never backwards.
    expect(session.nextPollAt).toBe(firstPoll + 5_000);
  });

  it("returns pending for a GitLab 400 authorization_pending body", async () => {
    const gitlab = new DeviceAuth(
      connection({ provider: "gitlab", baseUrl: "https://git.example.com" }),
      transport,
      storage,
    );
    transport.reply(json(200, {
      device_code: DEVICE_CODE,
      user_code: "0A44L90H",
      verification_uri: "https://git.example.com/oauth/device",
      expires_in: 300,
      interval: 5,
    }));
    const session = await gitlab.authorize();
    at(session.nextPollAt);
    transport.reply(form(400, "error=authorization_pending"));

    expect(await gitlab.poll(session)).toBe("pending");
  });

  it("adds five seconds on slow_down", async () => {
    const session = await start();
    const firstPoll = clock;
    transport.reply(json(200, { error: "slow_down" }));

    expect(await auth.poll(session)).toBe("pending");
    expect(session.nextPollAt).toBe(firstPoll + 10_000);

    at(session.nextPollAt);
    const secondPoll = clock;
    transport.reply(json(200, { error: "slow_down" }));
    expect(await auth.poll(session)).toBe("pending");
    expect(session.nextPollAt).toBe(secondPoll + 15_000);
  });

  it("honours a server-named interval on slow_down", async () => {
    const session = await start();
    const polledAt = clock;
    transport.reply(json(200, { error: "slow_down", interval: 20 }));

    expect(await auth.poll(session)).toBe("pending");
    expect(session.nextPollAt).toBe(polledAt + 20_000);
  });

  it("stores credentials and reports authorized exactly once", async () => {
    const session = await start();
    const polledAt = clock;
    transport.reply(json(200, {
      access_token: ACCESS_TOKEN,
      token_type: "bearer",
      expires_in: 28800,
      refresh_token: "ghr_refresh_one",
      scope: "",
    }));

    expect(await auth.poll(session)).toBe("authorized");
    expect(storage.value).toEqual({
      accessToken: ACCESS_TOKEN,
      refreshToken: "ghr_refresh_one",
      expiresAt: polledAt + 28_800_000,
    });
    expect(storage.saves).toBe(1);

    // A consumed grant cannot be polled again.
    await expect(auth.poll(session)).rejects.toMatchObject({ code: "auth" });
    expect(transport.count).toBe(2);
  });

  it("refuses a session belonging to a different configuration", async () => {
    const session = await start();
    // A new instance is what a changed connection produces; the old session must not carry over.
    const other = new DeviceAuth(connection({ repository: "acme/other" }), transport, new MemoryStorage());
    await expect(other.poll(session)).rejects.toMatchObject({ code: "config" });
    expect(transport.count).toBe(1);
  });

  it("keeps a non-expiring token free of expiresAt", async () => {
    const session = await start();
    transport.reply(json(200, { access_token: ACCESS_TOKEN, token_type: "bearer" }));

    expect(await auth.poll(session)).toBe("authorized");
    expect(storage.value).toEqual({ accessToken: ACCESS_TOKEN });
  });

  it.each([
    ["access_denied", "auth"],
    ["expired_token", "auth"],
    ["incorrect_device_code", "auth"],
    ["unsupported_grant_type", "config"],
    ["invalid_client", "config"],
    ["something_new", "protocol"],
  ])("clears the grant on terminal %s", async (error, code) => {
    const session = await start();
    transport.reply(json(200, { error }));
    await expect(auth.poll(session)).rejects.toMatchObject({ code });
    expect(storage.saves).toBe(0);

    await expect(auth.poll(session)).rejects.toBeInstanceOf(SyncError);
    expect(transport.count).toBe(2);
  });

  it("treats an elapsed grant as expired without a request", async () => {
    const session = await start();
    at(session.expiresAt);
    await expect(auth.poll(session)).rejects.toMatchObject({ code: "auth" });
    expect(transport.count).toBe(1);
  });

  it("surfaces 429 with the retry hint and keeps the grant alive", async () => {
    const session = await start();
    transport.reply(json(429, { message: "slow down" }, { "retry-after": "30" }));
    const failure = await auth.poll(session).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SyncError);
    expect((failure as SyncError).code).toBe("rate-limit");
    expect((failure as SyncError).retryAfterMs).toBe(30_000);

    at(session.nextPollAt);
    transport.reply(json(200, { error: "authorization_pending" }));
    expect(await auth.poll(session)).toBe("pending");
  });

  it("treats a dropped connection as transient", async () => {
    const session = await start();
    transport.fail(new Error("socket closed"));
    await expect(auth.poll(session)).rejects.toMatchObject({ code: "network" });

    at(session.nextPollAt);
    transport.reply(json(200, { error: "authorization_pending" }));
    expect(await auth.poll(session)).toBe("pending");
  });

  it("backs off further on each consecutive transport failure", async () => {
    const session = await start();

    transport.fail(new Error("offline"));
    const first = clock;
    await expect(auth.poll(session)).rejects.toMatchObject({ code: "network" });
    expect(session.nextPollAt).toBe(first + 10_000);

    at(session.nextPollAt);
    transport.fail(new Error("offline"));
    const second = clock;
    await expect(auth.poll(session)).rejects.toMatchObject({ code: "network" });
    expect(session.nextPollAt).toBe(second + 20_000);

    at(session.nextPollAt);
    transport.reply(json(200, { error: "authorization_pending" }));
    expect(await auth.poll(session)).toBe("pending");
  });

  it("respects a server retry hint over the local back-off", async () => {
    const session = await start();
    transport.reply(json(429, {}, { "retry-after": "45" }));

    await expect(auth.poll(session)).rejects.toMatchObject({ code: "rate-limit" });
    expect(session.nextPollAt).toBe(clock + 45_000);
  });

  it("ends the grant when the token endpoint is missing", async () => {
    const session = await start();
    transport.reply(json(404, {}));
    await expect(auth.poll(session)).rejects.toMatchObject({ code: "config" });
    // Terminal for the grant, so no second request is ever made for it.
    await expect(auth.poll(session)).rejects.toMatchObject({ code: "auth" });
    expect(transport.count).toBe(2);
  });

  it("maps a 5xx to a transient network error", async () => {
    const session = await start();
    transport.reply(json(503, {}));
    await expect(auth.poll(session)).rejects.toMatchObject({ code: "network" });
  });

  it("reports a missing device endpoint as a config problem", async () => {
    vi.clearAllMocks();
    useClock();
    transport.reply(json(404, {}));
    await expect(auth.authorize()).rejects.toMatchObject({ code: "config" });
  });
});

describe("cancellation", () => {
  let transport: FakeTransport;
  let storage: MemoryStorage;
  let auth: DeviceAuth;

  beforeEach(() => {
    useClock();
    transport = new FakeTransport();
    storage = new MemoryStorage();
    auth = new DeviceAuth(connection(), transport, storage);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("discards an in-flight authorized result", async () => {
    transport.reply(deviceResponse());
    const session = await auth.authorize();
    at(session.nextPollAt);

    let release: (response: HttpResponse) => void = () => undefined;
    const pending = new Promise<HttpResponse>((resolve) => {
      release = resolve;
    });
    transport.send = ((request: HttpRequest) => {
      transport.requests.push(request);
      return pending;
    }) as Transport["send"];

    const outcome = auth.poll(session);
    auth.cancel();
    release(json(200, { access_token: ACCESS_TOKEN }));

    await expect(outcome).rejects.toMatchObject({ code: "cancelled" });
    expect(storage.saves).toBe(0);
    expect(storage.value).toBeNull();
  });

  it("refuses to poll after cancel even without an in-flight request", async () => {
    transport.reply(deviceResponse());
    const session = await auth.authorize();
    auth.cancel();
    await expect(auth.poll(session)).rejects.toMatchObject({ code: "cancelled" });
    expect(transport.count).toBe(1);
  });

  it("ignores a late device response from a superseded authorize", async () => {
    let release: (response: HttpResponse) => void = () => undefined;
    const pending = new Promise<HttpResponse>((resolve) => {
      release = resolve;
    });
    transport.send = ((request: HttpRequest) => {
      transport.requests.push(request);
      return pending;
    }) as Transport["send"];

    const first = auth.authorize();
    auth.cancel();
    release(deviceResponse());
    await expect(first).rejects.toMatchObject({ code: "cancelled" });
  });
});

describe("access tokens and refresh", () => {
  let transport: FakeTransport;
  let storage: MemoryStorage;
  let auth: DeviceAuth;

  beforeEach(() => {
    useClock();
    transport = new FakeTransport();
    storage = new MemoryStorage();
    auth = new DeviceAuth(connection(), transport, storage);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns a still-valid token without any request", async () => {
    storage.value = { accessToken: ACCESS_TOKEN, expiresAt: NOW + 3_600_000 };
    expect(await auth.getAccessToken()).toBe(ACCESS_TOKEN);
    expect(transport.count).toBe(0);
  });

  it("explains a missing authorization", async () => {
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "auth" });
  });

  it("rejects corrupt stored credentials", async () => {
    storage.value = { accessToken: "  " } as OAuthCredentials;
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "local" });
    expect(isOAuthCredentials({ accessToken: "  " })).toBe(false);
  });

  it("refreshes with public-client fields a minute before expiry", async () => {
    storage.value = { accessToken: "old", refreshToken: "ghr_old", expiresAt: NOW + EXPIRY_CUSHION_MS };
    transport.reply(json(200, { access_token: "new", expires_in: 28800, refresh_token: "ghr_new" }));

    expect(await auth.getAccessToken()).toBe("new");
    expect(transport.last().url).toBe("https://github.com/login/oauth/access_token");
    expect(transport.fields()).toEqual({ client_id: "Iv1.public-client-id", grant_type: "refresh_token", refresh_token: "ghr_old" });
    expect(transport.last().body).not.toContain("client_secret");
    expect(storage.value).toEqual({ accessToken: "new", refreshToken: "ghr_new", expiresAt: NOW + 28_800_000 });
  });

  it("refreshes a token that has no expiry only when it is present", async () => {
    storage.value = { accessToken: ACCESS_TOKEN, refreshToken: "ghr_old" };
    expect(await auth.getAccessToken()).toBe(ACCESS_TOKEN);
    expect(transport.count).toBe(0);
  });

  it("refreshes a GitLab instance under its deployment path with public fields only", async () => {
    const gitlab = new DeviceAuth(
      connection({ provider: "gitlab", baseUrl: "https://git.example.com/gitlab", access: "read" }),
      transport,
      storage,
    );
    storage.value = { accessToken: "old", refreshToken: "gitlab_refresh", expiresAt: NOW - 1 };
    transport.reply(json(200, { access_token: "new", expires_in: 7200, refresh_token: "gitlab_refresh_2" }));

    expect(await gitlab.getAccessToken()).toBe("new");
    expect(transport.last().url).toBe("https://git.example.com/gitlab/oauth/token");
    expect(transport.fields()).toEqual({
      client_id: "Iv1.public-client-id",
      grant_type: "refresh_token",
      refresh_token: "gitlab_refresh",
    });
    expect(transport.last().body).not.toContain("client_secret");
    expect(transport.last().body).not.toContain("scope");
  });

  it("keeps the previous refresh token when the provider omits a new one", async () => {
    storage.value = { accessToken: "old", refreshToken: "ghr_old", expiresAt: NOW - 1 };
    transport.reply(json(200, { access_token: "new", expires_in: 3600 }));

    expect(await auth.getAccessToken()).toBe("new");
    expect(storage.value).toEqual({ accessToken: "new", refreshToken: "ghr_old", expiresAt: NOW + 3_600_000 });
  });

  it("refreshes once for concurrent callers", async () => {
    storage.value = { accessToken: "old", refreshToken: "ghr_old", expiresAt: NOW - 1 };
    transport.reply(json(200, { access_token: "new", expires_in: 3600 }));

    const results = await Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken()]);
    expect(results).toEqual(["new", "new", "new"]);
    expect(transport.count).toBe(1);
    expect(storage.saves).toBe(1);
  });

  it("clears the credential when the refresh token is dead", async () => {
    storage.value = { accessToken: "old", refreshToken: "ghr_old", expiresAt: NOW - 1 };
    transport.reply(json(200, { error: "bad_refresh_token", error_description: "expired" }));

    const failure = await auth.getAccessToken().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SyncError);
    expect((failure as SyncError).code).toBe("auth");
    expect((failure as SyncError).message).not.toContain("ghr_old");
    expect(storage.value).toBeNull();
    expect(storage.clears).toBe(1);
  });

  it("keeps the credential on a transient refresh failure", async () => {
    storage.value = { accessToken: "old", refreshToken: "ghr_old", expiresAt: NOW - 1 };
    transport.reply(json(500, {}));

    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "network" });
    expect(storage.value).toEqual({ accessToken: "old", refreshToken: "ghr_old", expiresAt: NOW - 1 });
  });

  it("keeps a rotated refresh token on disk when a login is cancelled meanwhile", async () => {
    storage.value = { accessToken: "old", refreshToken: "ghr_old", expiresAt: NOW - 1 };
    transport.reply(json(200, { access_token: "new", expires_in: 3600, refresh_token: "ghr_new" }));

    const outcome = auth.getAccessToken();
    auth.cancel();
    await expect(outcome).resolves.toBe("new");
    // The old token is already consumed at the provider, so the rotation must survive.
    expect(storage.value).toEqual({ accessToken: "new", refreshToken: "ghr_new", expiresAt: NOW + 3_600_000 });
  });

  it("does not store a refresh result produced after disconnect", async () => {
    storage.value = { accessToken: "old", refreshToken: "ghr_old", expiresAt: NOW - 1 };
    let release: (response: HttpResponse) => void = () => undefined;
    const pending = new Promise<HttpResponse>((resolve) => {
      release = resolve;
    });
    transport.send = ((request: HttpRequest) => {
      transport.requests.push(request);
      return pending;
    }) as Transport["send"];

    const outcome = auth.getAccessToken();
    await auth.disconnect();
    release(json(200, { access_token: "new", expires_in: 3600 }));

    await expect(outcome).rejects.toBeInstanceOf(SyncError);
    expect(storage.value).toBeNull();
  });
});

describe("disconnect", () => {
  let transport: FakeTransport;
  let storage: MemoryStorage;
  let auth: DeviceAuth;

  beforeEach(() => {
    useClock();
    transport = new FakeTransport();
    storage = new MemoryStorage();
    auth = new DeviceAuth(connection(), transport, storage);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("clears locally, sends nothing and later explains itself", async () => {
    storage.value = { accessToken: ACCESS_TOKEN, refreshToken: "ghr_one" };
    await auth.disconnect();

    expect(storage.value).toBeNull();
    expect(storage.clears).toBe(1);
    expect(transport.count).toBe(0);
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "auth" });
  });

  it("stops a grant in progress", async () => {
    transport.reply(deviceResponse());
    const session = await auth.authorize();
    await auth.disconnect();
    await expect(auth.poll(session)).rejects.toMatchObject({ code: "cancelled" });
  });
});

describe("diagnostics", () => {
  beforeEach(() => {
    useClock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never puts a code or token in an error message", async () => {
    const transport = new FakeTransport();
    const auth = new DeviceAuth(connection(), transport, new MemoryStorage());
    transport.reply(json(200, {
      device_code: DEVICE_CODE,
      user_code: "WDJB-MJHT",
      verification_uri: "https://github.com/login/device",
      expires_in: 900,
      interval: 5,
    }));
    const session = await auth.authorize();
    at(session.nextPollAt);
    transport.reply(json(200, { error: "authorization_denied_by_policy" }));

    const failure = (await auth.poll(session).catch((error: unknown) => error)) as SyncError;
    expect(failure).toBeInstanceOf(SyncError);
    for (const secret of [DEVICE_CODE, "WDJB-MJHT", ACCESS_TOKEN]) {
      expect(failure.message).not.toContain(secret);
    }
  });
});
