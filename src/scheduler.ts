/**
 * Standalone foreground sync scheduler for Universal Gitless Sync.
 *
 * The plugin never syncs in the background. The host (src/main.ts) decides whether sync is allowed
 * at all - layout ready, connection bound, OAuth token present, window visible, online, no modal and
 * no manual operation in flight - and reports that single boolean through setActive(). This module
 * only decides *when* a foreground run may start and whether that run may upload. It never reads the
 * vault, never touches a provider and never inspects the DOM, so it is testable on its own.
 *
 * Time source: globalThis.setTimeout/clearTimeout plus Date.now() are used directly. That is exactly
 * the pair Vitest's fake timers patch by default, so a test can drive every deadline with
 * vi.advanceTimersByTimeAsync() while the agreed constructor stays a single callback.
 *
 * Guarantees:
 * - Inactive until setActive(true); stop() is permanent. Deactivation clears every timer, drops
 *   queued work and invalidates stillQuiet() for a run that is already in flight without re-sending
 *   that request.
 * - One run at a time. Requests arriving during a run are coalesced into a single follow-up run.
 * - No run starts with upload=true unless the vault has been quiet for DEFAULT_QUIET_MS at dispatch
 *   time. The check lives in one place (pump), so late timers, merged requests, a continuation or a
 *   delayed retry cannot bypass it.
 * - stillQuiet() belongs to one run: the first change(), deactivation or stop() kills it for good,
 *   and it never becomes true again later even if more than a quiet window elapses.
 * - retryAfterMs is clamped to 1s..1day and delays both pull and upload requests, including requests
 *   that arrive after the hint.
 * - A throwing or rejecting callback is contained: no unhandled rejection and no retry loop. The
 *   periodic poll is the recovery path.
 *
 * Deliberate trade-offs:
 * - Periodic polls are pull-only. They never reset or bypass the local quiet window.
 * - checkSoon() is always pull-only. It signals focus/readiness while the user works, so letting it
 *   upload would spam plans and commits.
 * - A continuation that only carries pushes is dropped when a newer change already re-armed the
 *   trailing timer: the trailing timer owns that upload, and dropping avoids a useless pull round
 *   trip right after a save.
 * - A non-finite retryAfterMs is ignored rather than clamped, so a broken hint cannot freeze sync.
 */

export const DEFAULT_QUIET_MS = 60_000;
export const DEFAULT_REMOTE_POLL_MS = 120_000;
/** Delay before continuing after the host reported remaining work; also bounds the continue rate. */
export const CONTINUATION_MS = 5_000;
export const MIN_RETRY_MS = 1_000;
export const MAX_RETRY_MS = 86_400_000;

export interface ForegroundJob {
  /** True only for runs the scheduler believes may upload; false means pull-only work. */
  readonly upload: boolean;
  /**
   * False once this run has been invalidated (a file change, deactivation or stop). Long jobs should
   * check it immediately before pushing; it can never turn true again for the same run.
   */
  stillQuiet(): boolean;
}

export interface ForegroundResult {
  /** Genuine remaining pull work; the host must not set this for deferred or blocked paths. */
  readonly morePulls?: boolean;
  /** Genuine remaining push work; the host must not set this for deferred or blocked paths. */
  readonly morePushes?: boolean;
  /** Ask for a quiet period, e.g. a rate limit. Delays pulls and uploads alike. */
  readonly retryAfterMs?: number;
  /** Only for transient, definitely unsent or rejected attempts, never ambiguous writes. */
  readonly retryUpload?: boolean;
}

/** What a queued request is allowed to do. Merging two requests ORs both flags. */
interface Intent {
  pull: boolean;
  upload: boolean;
}

type Timer = ReturnType<typeof setTimeout>;

function retryDelay(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, Math.ceil(value)));
}

function asResult(value: ForegroundResult | void): ForegroundResult | undefined {
  return typeof value === "object" && value !== null ? value : undefined;
}

export class ForegroundScheduler {
  private active = false;
  private stopped = false;
  private running = false;
  /** Bumped by every invalidation so a job's stillQuiet() cannot come back to life. */
  private generation = 0;
  /** Bumped when the active session ends, so results from an older session are ignored. */
  private session = 0;
  private queued: Intent | undefined;
  private queuedAt = 0;
  private dispatchTimer: Timer | undefined;
  private dispatchAt = 0;
  private quietTimer: Timer | undefined;
  private pollTimer: Timer | undefined;
  private lastActivityAt = 0;
  private retryUntil = 0;

  constructor(private readonly run: (job: ForegroundJob) => Promise<ForegroundResult | void>) {}

  /**
   * Called by the host with its combined "usable now" decision (layout ready, bound, authorized and
   * visible/online, not busy, no modal). The first true starts one upload check after a full quiet
   * window and, unless the caller just synced, an immediate pull. Repeated true changes nothing.
   */
  setActive(active: boolean, catchUp = true): void {
    if (this.stopped || active === this.active) return;
    if (!active) {
      this.deactivate();
      return;
    }
    this.active = true;
    this.generation += 1;
    const now = Date.now();
    this.lastActivityAt = now;
    // A retry hint from the remote outlives a visibility blip: it is about the provider, not this
    // session, so a quick hide/show must not defeat the backoff.
    this.resetQuietTimer();
    this.schedulePoll();
    if (catchUp) this.enqueue({ pull: true, upload: false }, now);
  }

  /**
   * A vault write was observed. Restarts the trailing quiet timer and invalidates the stillQuiet() of
   * a run already in flight. While inactive this is ignored: activation starts a whole quiet window.
   */
  changed(): void {
    if (this.stopped || !this.active) return;
    this.generation += 1;
    this.lastActivityAt = Date.now();
    this.resetQuietTimer();
  }

  /**
   * Asks for a pull as soon as possible (focus, readiness, manual refresh). It never bypasses the
   * upload quiet window: the job it starts is always pull-only.
   */
  checkSoon(): void {
    if (this.stopped || !this.active) return;
    this.enqueue({ pull: true, upload: false });
  }

  /** Stop new work permanently, e.g. on plugin unload. Already issued requests cannot be recalled. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.active = false;
    this.session += 1;
    this.generation += 1;
    this.dropPending();
  }

  private deactivate(): void {
    this.active = false;
    this.session += 1;
    this.generation += 1;
    this.lastActivityAt = 0;
    this.dropPending();
  }

  private dropPending(): void {
    this.queued = undefined;
    this.queuedAt = 0;
    this.clearDispatchTimer();
    this.clearQuietTimer();
    this.clearPollTimer();
  }

  /** Queues a request and lets the single dispatch point decide when it may run. */
  private enqueue(intent: Intent, at = Date.now()): void {
    if (this.stopped || !this.active) return;
    const queued = this.queued;
    if (queued) {
      queued.pull = queued.pull || intent.pull;
      queued.upload = queued.upload || intent.upload;
      this.queuedAt = Math.min(this.queuedAt, at);
    } else {
      this.queued = { pull: intent.pull, upload: intent.upload };
      this.queuedAt = at;
    }
    this.pump();
  }

  /**
   * The only place a run starts. Serializes runs, honours the retry delay and enforces the upload
   * quiet window, so every caller (timer, event, continuation, retry) gets the same rules.
   */
  private pump(): void {
    if (this.stopped || !this.active || this.running) return;
    const intent = this.queued;
    if (!intent) return;
    const now = Date.now();
    if (Math.max(this.queuedAt, this.retryUntil) > now) {
      this.armDispatch(Math.max(this.queuedAt, this.retryUntil));
      return;
    }
    this.queued = undefined;
    this.queuedAt = 0;
    this.retryUntil = 0;
    this.clearDispatchTimer();
    if (intent.upload && !this.quietAt(now)) {
      // A change landed after this request was queued. changed() already re-armed the trailing
      // timer, which owns the upload; only an explicitly requested pull still runs now.
      if (!intent.pull) {
        this.armQuietTimer();
        return;
      }
      intent.upload = false;
    }
    void this.execute(intent.upload);
  }

  private async execute(upload: boolean): Promise<void> {
    const session = this.session;
    const generation = this.generation;
    this.running = true;
    let result: ForegroundResult | undefined;
    try {
      result = asResult(await this.run({
        upload,
        stillQuiet: () => this.active && !this.stopped && generation === this.generation,
      }));
    } catch {
      // A failed run is not retried here: the periodic poll is the recovery path, so a callback that
      // keeps throwing can never turn into a spin loop.
      result = undefined;
    }
    this.running = false;
    if (this.stopped) return;
    if (!this.active || session !== this.session) {
      // The session ended while this ran. Its timers are gone, so it must not hand back a
      // continuation or a retry delay to whichever session is active now.
      this.pump();
      return;
    }
    this.applyResult(result);
    this.pump();
  }

  private applyResult(result: ForegroundResult | undefined): void {
    if (!result) return;
    const now = Date.now();
    const retry = retryDelay(result.retryAfterMs);
    if (retry !== undefined) {
      this.retryUntil = Math.max(this.retryUntil, now + retry);
      if (result.retryUpload) this.enqueue({ pull: true, upload: true }, this.retryUntil);
    }
    const morePulls = result.morePulls === true;
    const morePushes = result.morePushes === true;
    if (!morePulls && !morePushes) return;
    // A fresh plan a few seconds later keeps batches moving without a tight loop. Pushes still have
    // to pass the quiet-window gate at dispatch time.
    this.enqueue({ pull: morePulls, upload: morePushes }, now + CONTINUATION_MS);
  }

  private quietAt(when: number): boolean {
    return when - this.lastActivityAt >= DEFAULT_QUIET_MS;
  }

  private onQuiet(): void {
    // The scheduled upload: a full window passed without an observed change.
    this.enqueue({ pull: true, upload: true });
  }

  private onPoll(): void {
    this.pollTimer = undefined;
    if (this.stopped || !this.active) return;
    this.schedulePoll();
    this.enqueue({ pull: true, upload: false });
  }

  private schedulePoll(): void {
    this.clearPollTimer();
    this.pollTimer = setTimeout(() => { this.pollTimer = undefined; this.onPoll(); }, DEFAULT_REMOTE_POLL_MS);
  }

  /** Trailing timer used by changed() and activation: always restarted from the last activity. */
  private resetQuietTimer(): void {
    this.clearQuietTimer();
    const delay = Math.max(0, this.lastActivityAt + DEFAULT_QUIET_MS - Date.now());
    this.quietTimer = setTimeout(() => { this.quietTimer = undefined; this.onQuiet(); }, delay);
  }

  /** Re-arms an upload that a change postponed when no timer is pending. Never arms into the past. */
  private armQuietTimer(): void {
    if (this.quietTimer !== undefined || this.stopped || !this.active) return;
    const due = this.lastActivityAt + DEFAULT_QUIET_MS;
    const now = Date.now();
    if (due <= now) return;
    this.quietTimer = setTimeout(() => { this.quietTimer = undefined; this.onQuiet(); }, due - now);
  }

  /** Delayed dispatch for a retry hint or a continuation. Keeps the earliest pending deadline. */
  private armDispatch(at: number): void {
    const delay = Math.max(1, at - Date.now());
    const target = Date.now() + delay;
    if (this.dispatchTimer !== undefined) {
      if (this.dispatchAt <= target) return;
      this.clearDispatchTimer();
    }
    this.dispatchAt = target;
    this.dispatchTimer = setTimeout(() => { this.dispatchTimer = undefined; this.pump(); }, delay);
  }

  private clearDispatchTimer(): void {
    if (this.dispatchTimer === undefined) return;
    clearTimeout(this.dispatchTimer);
    this.dispatchTimer = undefined;
    this.dispatchAt = 0;
  }

  private clearQuietTimer(): void {
    if (this.quietTimer === undefined) return;
    clearTimeout(this.quietTimer);
    this.quietTimer = undefined;
  }

  private clearPollTimer(): void {
    if (this.pollTimer === undefined) return;
    clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
  }
}
