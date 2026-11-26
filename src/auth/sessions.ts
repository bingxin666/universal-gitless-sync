import { SyncError } from "../model";
import { canonicalVerificationUrl, type ProviderEndpoints } from "./provider";
import { finiteNumber, tokenString } from "./values";

/** Default lifetime when the provider omits `expires_in` (RFC 8628 leaves it to the server). */
const DEFAULT_DEVICE_TTL_MS = 900_000;
const MIN_DEVICE_TTL_MS = 1_000;
const MAX_DEVICE_TTL_MS = 86_400_000;
/** RFC 8628 §3.2: an absent `interval` means 5 seconds. */
const DEFAULT_INTERVAL_MS = 5_000;
/** RFC 8628 §3.5: `slow_down` asks the client to increase its interval by 5 seconds. */
export const SLOW_DOWN_STEP_MS = 5_000;
const MIN_INTERVAL_MS = 1_000;
export const MAX_INTERVAL_MS = 300_000;

/**
 * What the UI is allowed to see. The `device_code` lives only in the private state kept
 * beside this object, so it can never be rendered, copied or logged by accident.
 *
 * Pass the exact object back to `poll`; the private state is found by identity, so a copy
 * (for example one round-tripped through JSON or persisted) is not a pollable session.
 */
export interface DeviceSession {
  /** Canonical provider page to open. Never carries a code, a query or a credential. */
  readonly verificationUrl: string;
  /** The short code the user types on that page. */
  readonly userCode: string;
  /** Epoch milliseconds after which the grant is dead and a new one is required. */
  readonly expiresAt: number;
  /** Earliest allowed poll, epoch milliseconds. Advanced in place by `poll`. */
  nextPollAt: number;
}

/** Private per-grant state; never exported from the package entry point. */
export interface GrantState {
  readonly deviceCode: string;
  /** Current polling interval in milliseconds, raised by `slow_down`. */
  intervalMs: number;
  /** Identifies the grant that created this session; superseded grants are ignored. */
  readonly generation: number;
  /** Consecutive transport failures, used for bounded back-off. */
  failures: number;
  /** Set once the grant can no longer produce a token, for any reason. */
  terminal: boolean;
}

export interface CreatedSession {
  readonly session: DeviceSession;
  readonly state: GrantState;
}

export type RetireReason = "authorized" | "cancelled" | "expired" | "failed" | "replaced";

function clampInterval(seconds: number | undefined): number {
  if (seconds === undefined || seconds <= 0) return DEFAULT_INTERVAL_MS;
  return Math.min(Math.max(seconds * 1000, MIN_INTERVAL_MS), MAX_INTERVAL_MS);
}

function deviceTtl(seconds: number | undefined): number {
  if (seconds === undefined || seconds <= 0) return DEFAULT_DEVICE_TTL_MS;
  return Math.min(Math.max(seconds * 1000, MIN_DEVICE_TTL_MS), MAX_DEVICE_TTL_MS);
}

/** A code the user retypes: printable ASCII, no spaces, bounded. */
function readUserCode(value: unknown): string {
  if (typeof value !== "string") throw new SyncError("protocol", "授权服务器未返回设备验证码。");
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 64 || !/^[\u0021-\u007e]+$/.test(trimmed)) {
    throw new SyncError("protocol", "授权服务器返回的设备验证码格式无效。");
  }
  return trimmed;
}

/**
 * Validates a device-authorization response and derives the public session. The device code is
 * kept in the returned private state only and never appears on the session.
 */
export function createSession(
  payload: Readonly<Record<string, unknown>>,
  endpoints: ProviderEndpoints,
  now: number,
  generation: number,
): CreatedSession {
  const deviceCode = tokenString(payload["device_code"]);
  if (deviceCode === undefined) throw new SyncError("protocol", "授权服务器未返回设备代码。");
  const code = readUserCode(payload["user_code"]);
  const rawUri = payload["verification_uri"];
  const verificationUrl = canonicalVerificationUrl(typeof rawUri === "string" ? rawUri : undefined, endpoints);
  const expiresAt = now + deviceTtl(finiteNumber(payload["expires_in"]));
  const intervalMs = clampInterval(finiteNumber(payload["interval"]));
  const session: DeviceSession = { verificationUrl, userCode: code, expiresAt, nextPollAt: now + intervalMs };
  return { session, state: { deviceCode, intervalMs, generation, failures: 0, terminal: false } };
}

/** Largest wait we will accept for a retryable failure, so a bad network cannot stall a login. */
export const MAX_BACKOFF_MS = 60_000;

/**
 * Wait time after a retryable failure: the server's own hint when it gave one, otherwise a
 * doubling back-off from the current interval. Bounded by `MAX_BACKOFF_MS`.
 */
export function retryDelay(state: GrantState, hintedMs: number | undefined): number {
  if (hintedMs !== undefined && Number.isFinite(hintedMs) && hintedMs > 0) {
    return Math.min(hintedMs, MAX_BACKOFF_MS);
  }
  const delay = state.intervalMs * 2 ** Math.min(state.failures, 6);
  return Math.min(delay, MAX_BACKOFF_MS);
}

/**
 * RFC 8628 §3.5 back-off: raise the interval by the step, or up to the interval the server
 * named when it sent one. Capped so a hostile `slow_down` loop cannot stall polling forever.
 */
export function extendInterval(state: GrantState, serverIntervalMs?: number): number {
  const raised = serverIntervalMs !== undefined && Number.isFinite(serverIntervalMs)
    ? Math.max(state.intervalMs + SLOW_DOWN_STEP_MS, serverIntervalMs)
    : state.intervalMs + SLOW_DOWN_STEP_MS;
  state.intervalMs = Math.min(raised, MAX_INTERVAL_MS);
  return state.intervalMs;
}

/**
 * By-identity bookkeeping for grant state, plus the outcome of a finished grant so a later
 * `poll` can explain itself instead of silently succeeding.
 */
export class SessionRegistry {
  private readonly states = new WeakMap<DeviceSession, GrantState>();
  private readonly outcomes = new WeakMap<DeviceSession, RetireReason>();

  add(session: DeviceSession, state: GrantState): void {
    this.states.set(session, state);
    this.outcomes.delete(session);
  }

  state(session: DeviceSession): GrantState | undefined {
    return this.states.get(session);
  }

  outcome(session: DeviceSession): RetireReason | undefined {
    return this.outcomes.get(session);
  }

  /** Ends a grant. The outcome is kept so a repeat `poll` can report why, then nothing else. */
  retire(session: DeviceSession): void {
    const state = this.states.get(session);
    if (state !== undefined) state.terminal = true;
    this.states.delete(session);
  }

  finish(session: DeviceSession, reason: RetireReason): void {
    this.retire(session);
    this.outcomes.set(session, reason);
  }
}
