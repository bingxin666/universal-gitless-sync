import { SyncError, type Connection, type HttpResponse, type Transport } from "../model";
import {
  credentialsFromTokenResponse,
  needsRefresh,
  requireCredentials,
  type CredentialStorage,
  type OAuthCredentials,
} from "./credentials";
import { resolveEndpoints, type ProviderEndpoints } from "./provider";
import {
  createSession,
  extendInterval,
  retryDelay,
  SessionRegistry,
  type DeviceSession,
} from "./sessions";
import { finiteNumber } from "./values";
import {
  classifyDeviceError,
  classifyRefreshError,
  DEVICE_GRANT_TYPE,
  encodeForm,
  interpretResponse,
  oauthErrorOf,
  REFRESH_GRANT_TYPE,
} from "./wire";

/** OAuth responses are tiny; anything larger is a protocol problem, not a token. */
const RESPONSE_LIMIT = 64 * 1024;

const FORM_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/x-www-form-urlencoded",
  accept: "application/json",
};

/**
 * Device-authorization requests are public-client requests. These allowlists are the
 * enforcement point: `client_secret`, `code`, `redirect_uri` or a PKCE verifier can never
 * reach a request, whatever a caller passes in.
 */
const DEVICE_FIELDS = ["client_id", "device_code", "grant_type", "scope"] as const;
const REFRESH_FIELDS = ["client_id", "grant_type", "refresh_token"] as const;

function publicForm<K extends readonly string[]>(
  allowed: K,
  fields: Readonly<Record<string, string | undefined>>,
): string {
  const picked: Record<string, string> = {};
  for (const key of allowed) {
    const value = fields[key];
    if (value !== undefined) picked[key] = value;
  }
  return encodeForm(picked);
}

/**
 * OAuth-only Device Authorization Grant (RFC 8628) for GitHub.com GitHub Apps and GitLab
 * instances at 17.9 or later. Every request is a public-client request: no client secret,
 * no PKCE, no PAT. Nothing here owns a timer — the UI owns the poll clock and calls `poll`
 * once per tick, so background behaviour stays visible to the host.
 */
export class DeviceAuth {
  private readonly registry = new SessionRegistry();
  /** Bumped by `authorize`, `cancel` and `disconnect`; older grants are stale. */
  private grantEpoch = 0;
  /** Bumped only by `disconnect`, so cancelling a login cannot discard a rotation. */
  private credentialEpoch = 0;
  private current: { readonly session: DeviceSession; readonly endpoints: ProviderEndpoints } | null = null;
  private refreshing: Promise<string> | null = null;
  private disconnected = false;

  constructor(
    private readonly connection: Connection,
    private readonly transport: Transport,
    private readonly storage: CredentialStorage,
  ) {}

  /**
   * Starts a fresh grant, superseding any grant already in progress. Only the public session is
   * returned; the device code stays in private state and is never handed to the UI.
   */
  async authorize(): Promise<DeviceSession> {
    const endpoints = resolveEndpoints(this.connection);
    this.grantEpoch += 1;
    const epoch = this.grantEpoch;
    this.supersede("replaced");
    this.disconnected = false;

    const body = publicForm(DEVICE_FIELDS, {
      client_id: this.connection.clientId,
      scope: endpoints.scope,
    });
    const payload = await this.request(endpoints.deviceUrl, body, "device");
    if (this.grantEpoch !== epoch) {
      throw new SyncError("cancelled", "授权流程已取消或已重新开始。");
    }
    const oauthError = oauthErrorOf(payload);
    if (oauthError !== null) {
      const decision = classifyDeviceError(oauthError.code);
      throw decision.kind === "terminal"
        ? new SyncError(decision.code, decision.message)
        : new SyncError("protocol", "授权服务器未返回设备代码，请稍后重试。");
    }
    const created = createSession(payload, endpoints, Date.now(), epoch);
    this.registry.add(created.session, created.state);
    this.current = { session: created.session, endpoints };
    return created.session;
  }

  /**
   * One scheduled check of the grant. The caller waits until `session.nextPollAt`; a premature
   * call is refused locally instead of being sent.
   *
   * Returns `"pending"` while the user has not finished and `"authorized"` exactly once, after
   * credentials are stored. Terminal outcomes end the grant and throw a safe `SyncError`; any
   * response that arrives after `cancel` is discarded without storing anything.
   */
  async poll(session: DeviceSession): Promise<"pending" | "authorized"> {
    const state = this.registry.state(session);
    if (state === undefined) throw this.retiredError(session);
    if (state.generation !== this.grantEpoch) throw this.retiredError(session);
    const endpoints = this.current?.endpoints ?? resolveEndpoints(this.connection);
    const now = Date.now();
    if (now >= session.expiresAt) {
      this.registry.finish(session, "expired");
      this.clearCurrent(session);
      throw new SyncError("auth", "验证码已过期，请重新开始授权。");
    }
    if (now < session.nextPollAt) {
      throw new SyncError("rate-limit", "验证码尚未生效，请稍后再试。", session.nextPollAt - now);
    }
    session.nextPollAt = now + state.intervalMs;

    const body = publicForm(DEVICE_FIELDS, {
      client_id: this.connection.clientId,
      device_code: state.deviceCode,
      grant_type: DEVICE_GRANT_TYPE,
    });

    let payload: Record<string, unknown>;
    try {
      payload = await this.request(endpoints.tokenUrl, body, "token");
    } catch (error) {
      if (this.registry.state(session) !== state) throw this.retiredError(session);
      const code = error instanceof SyncError ? error.code : "network";
      // Only a transient failure keeps the grant alive; anything else is terminal for it.
      if (code !== "network" && code !== "rate-limit" && code !== "limit") {
        this.registry.finish(session, "failed");
        this.clearCurrent(session);
        throw error instanceof SyncError
          ? error
          : new SyncError("network", "无法连接授权服务器，请检查网络后重试。");
      }
      state.failures += 1;
      const hint = error instanceof SyncError ? error.retryAfterMs : undefined;
      session.nextPollAt = Date.now() + retryDelay(state, hint);
      throw error;
    }
    state.failures = 0;
    if (this.registry.state(session) !== state || this.grantEpoch !== state.generation) {
      throw this.retiredError(session);
    }

    const oauthError = oauthErrorOf(payload);
    if (oauthError !== null) {
      const decision = classifyDeviceError(oauthError.code);
      if (decision.kind === "pending") return "pending";
      if (decision.kind === "slow-down") {
        const asked = finiteNumber(payload["interval"]);
        const wait = extendInterval(state, asked !== undefined && asked > 0 ? asked * 1000 : undefined);
        session.nextPollAt = Date.now() + wait;
        return "pending";
      }
      this.registry.finish(session, "failed");
      this.clearCurrent(session);
      throw new SyncError(decision.code, decision.message);
    }

    let credentials: OAuthCredentials;
    try {
      credentials = credentialsFromTokenResponse(payload, Date.now(), null);
    } catch (error) {
      this.registry.finish(session, "failed");
      this.clearCurrent(session);
      throw error;
    }

    // Retire before storing, so a cancelled grant can never leave a credential behind.
    this.registry.finish(session, "authorized");
    this.clearCurrent(session);
    if (this.grantEpoch !== state.generation) throw this.retiredError(session);
    await this.save(credentials);
    return "authorized";
  }

  /**
   * Stops the current grant. An in-flight response is discarded by the epoch check, so a late
   * `authorized` result cannot store credentials. Stored credentials are left alone.
   */
  cancel(): void {
    this.grantEpoch += 1;
    this.supersede("cancelled");
  }

  /**
   * Returns a usable access token, refreshing once for concurrent callers when the token is
   * expired or inside the expiry cushion.
   */
  async getAccessToken(): Promise<string> {
    const pending = this.refreshing;
    if (pending !== null) return pending;
    const started = this.readToken();
    this.refreshing = started;
    try {
      return await started;
    } finally {
      if (this.refreshing === started) this.refreshing = null;
    }
  }

  /**
   * Ends the local authorization: stops any grant and clears stored credentials. There is no
   * server-side revoke in the MVP and no `client_secret` to revoke with. Later calls fail with
   * an explanatory `SyncError` so the UI can prompt for a new authorization.
   */
  async disconnect(): Promise<void> {
    this.grantEpoch += 1;
    this.credentialEpoch += 1;
    this.supersede("cancelled");
    this.disconnected = true;
    try {
      await this.storage.clear();
    } catch {
      throw new SyncError("local", "本地授权信息清除失败，请重试或在设置中手动清除。");
    }
  }

  private async readToken(): Promise<string> {
    const epoch = this.credentialEpoch;
    if (this.disconnected) throw new SyncError("auth", "已断开连接，请重新授权。");
    const stored = await this.storage.load();
    if (this.disconnected || this.credentialEpoch !== epoch) {
      throw new SyncError("cancelled", "授权状态已改变，本次读取结果已丢弃。");
    }
    if (stored === null) throw new SyncError("auth", "尚未授权，请先连接账户。");
    const credentials = requireCredentials(stored);
    if (!needsRefresh(credentials, Date.now())) return credentials.accessToken;
    const refreshToken = credentials.refreshToken;
    if (refreshToken === undefined) throw new SyncError("auth", "授权已过期，请重新授权。");
    const renewed = await this.refreshToken(credentials, refreshToken, epoch);
    if (this.disconnected || this.credentialEpoch !== epoch) {
      throw new SyncError("cancelled", "授权状态已改变，本次刷新结果已丢弃。");
    }
    await this.save(renewed);
    return renewed.accessToken;
  }

  private async refreshToken(
    previous: OAuthCredentials,
    refreshToken: string,
    epoch: number,
  ): Promise<OAuthCredentials> {
    const endpoints = resolveEndpoints(this.connection);
    const body = publicForm(REFRESH_FIELDS, {
      client_id: this.connection.clientId,
      grant_type: REFRESH_GRANT_TYPE,
      refresh_token: refreshToken,
    });
    const payload = await this.request(endpoints.tokenUrl, body, "token");
    // Only a disconnect invalidates a rotation: the response already consumed the old refresh
    // token, so the caller keeps it rather than stranding the user with a dead credential.
    if (this.disconnected || this.credentialEpoch !== epoch) {
      throw new SyncError("cancelled", "授权状态已改变，本次刷新结果已丢弃。");
    }
    const oauthError = oauthErrorOf(payload);
    if (oauthError !== null) {
      const failure = classifyRefreshError(oauthError.code);
      if (failure.clear) {
        // The refresh token is provably dead; drop it so the UI asks for a new grant.
        try {
          await this.storage.clear();
        } catch {
          // Ignored: the auth error below is what the caller needs.
        }
      }
      throw new SyncError(failure.code, failure.message);
    }
    return credentialsFromTokenResponse(payload, Date.now(), previous);
  }

  private async request(url: string, body: string, context: "device" | "token"): Promise<Record<string, unknown>> {
    let response: HttpResponse;
    try {
      response = await this.transport.send({
        url,
        method: "POST",
        headers: FORM_HEADERS,
        body,
        limit: RESPONSE_LIMIT,
      });
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError("network", "无法连接授权服务器，请检查网络后重试。");
    }
    return interpretResponse(response, context, Date.now());
  }

  private async save(credentials: OAuthCredentials): Promise<void> {
    try {
      await this.storage.save(credentials);
    } catch {
      throw new SyncError("local", "授权凭据保存失败，请检查本地存储后重试。");
    }
  }

  /** Marks whatever grant is current as ended, without touching the epoch counters. */
  private supersede(reason: "cancelled" | "replaced"): void {
    const current = this.current;
    this.current = null;
    if (current !== null) this.registry.finish(current.session, reason);
  }

  private clearCurrent(session: DeviceSession): void {
    if (this.current?.session === session) this.current = null;
  }

  /** A safe, explanatory error for a session that can no longer be polled. */
  private retiredError(session: DeviceSession): SyncError {
    switch (this.registry.outcome(session)) {
      case "authorized":
        return new SyncError("auth", "本次授权已完成，请勿重复轮询。");
      case "cancelled":
      case "replaced":
        return new SyncError("cancelled", "授权流程已取消或已重新开始。");
      case "expired":
        return new SyncError("auth", "验证码已过期，请重新开始授权。");
      case "failed":
        return new SyncError("auth", "本次授权已结束，请重新开始授权。");
      default:
        return new SyncError("config", "授权会话已失效，请重新开始授权。");
    }
  }
}

export type { CredentialStorage, OAuthCredentials } from "./credentials";
export { EXPIRY_CUSHION_MS, isOAuthCredentials } from "./credentials";
export type { DeviceSession } from "./sessions";
