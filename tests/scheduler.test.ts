import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONTINUATION_MS, DEFAULT_QUIET_MS, DEFAULT_REMOTE_POLL_MS, ForegroundScheduler, MAX_RETRY_MS, MIN_RETRY_MS,
} from "../src/scheduler";
import type { ForegroundJob, ForegroundResult } from "../src/scheduler";

/**
 * Scheduler-only tests. Everything the scheduler sees is a stub: a callback that records the job it
 * was handed and either resolves from a scripted value or stays pending until the test releases it.
 * No vault, no provider, no DOM.
 *
 * Fake clock: the scheduler reads Date.now() and globalThis.setTimeout/clearTimeout, which are
 * exactly what vi.useFakeTimers() replaces by default (vitest 4 fakes setTimeout, clearTimeout, Date
 * and friends together). Advancing fake time therefore moves the clock the scheduler measures
 * against and fires its timers in the order Obsidian would, with no real 60s wait. Every advance uses
 * advanceTimersByTimeAsync so promise callbacks interleave with timer callbacks.
 *
 * When a test runs in `manual` mode the callback returns a promise the test settles by hand; this is
 * how "one run in flight" and "a run that outlives its session" are exercised.
 */

const QUIET = DEFAULT_QUIET_MS;
const POLL = DEFAULT_REMOTE_POLL_MS;
const now = (): number => Date.now();

interface Call {
  readonly upload: boolean;
  readonly at: number;
  readonly stillQuiet: () => boolean;
  settle(result?: ForegroundResult): void;
  fail(error: unknown): void;
}

/** Records every job and decides when each one finishes. */
class Rig {
  readonly calls: Call[] = [];
  readonly pending: Call[] = [];
  /** Values handed to runs in automatic mode, in order; an empty queue resolves undefined. */
  readonly scripted: (ForegroundResult | undefined)[] = [];
  /** Automatic (default) settles each run at once from `scripted`; manual waits for the test. */
  manual = false;
  readonly scheduler = new ForegroundScheduler(job => this.dispatch(job));

  private dispatch(job: ForegroundJob): Promise<ForegroundResult | void> {
    const result = this.manual ? undefined : this.scripted.shift();
    return new Promise<ForegroundResult | void>((resolvePromise, rejectPromise) => {
      const call: Call = {
        upload: job.upload,
        at: now(),
        stillQuiet: job.stillQuiet,
        settle: settled => { this.drop(call); resolvePromise(settled); },
        fail: error => { this.drop(call); rejectPromise(error); },
      };
      this.calls.push(call);
      if (this.manual) this.pending.push(call);
      else resolvePromise(result);
    });
  }

  private drop(call: Call): void {
    const index = this.pending.indexOf(call);
    if (index >= 0) this.pending.splice(index, 1);
  }

  get count(): number {
    return this.calls.length;
  }

  uploads(): number {
    return this.calls.filter(call => call.upload).length;
  }

  last(): Call {
    const call = this.calls.at(-1);
    if (!call) throw new Error("no run recorded");
    return call;
  }

  /** Settles the oldest still-pending run and lets the scheduler continue. */
  async finish(result?: ForegroundResult): Promise<void> {
    const call = this.pending[0];
    if (!call) throw new Error("no pending run");
    call.settle(result);
    await flush();
  }
}

/** Let already-queued microtasks (the scheduler awaiting the callback) run. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** Advance to an absolute fake-clock time; timeline tests state deadlines instead of deltas. */
async function advanceTo(target: number): Promise<void> {
  const delta = target - now();
  if (delta > 0) await advance(delta);
}

let rig: Rig;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  rig = new Rig();
});

afterEach(() => {
  rig.scheduler.stop();
  vi.useRealTimers();
});

describe("activation gate", () => {
  it("stays inactive until setActive(true) and ignores early requests", async () => {
    rig.scheduler.changed();
    rig.scheduler.checkSoon();
    rig.scheduler.setActive(false);
    await advance(5 * QUIET);
    expect(rig.count).toBe(0);
  });

  it("starts one immediate pull-only catch-up", async () => {
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(1);
    expect(rig.last().upload).toBe(false);
    expect(rig.last().at).toBe(0);
    expect(rig.last().stillQuiet()).toBe(true);
  });

  it("cannot upload before a whole quiet window has passed since activation", async () => {
    // A change observed while inactive must not shorten the first window.
    rig.scheduler.changed();
    await advance(2 * QUIET);
    const activated = now();
    rig.scheduler.changed();
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(1);
    expect(rig.last().upload).toBe(false);

    await advance(QUIET - 1);
    expect(rig.count).toBe(1);
    expect(rig.uploads()).toBe(0);

    await advance(1);
    expect(rig.count).toBe(2);
    expect(rig.last().upload).toBe(true);
    expect(rig.last().at).toBe(activated + QUIET);
  });

  it("ignores repeated setActive(true) without duplicating timers or catch-ups", async () => {
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(1);

    await advance(QUIET / 2);
    rig.scheduler.setActive(true);
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(1);

    // The first window still ends 60s after activation, not 60s after the repeat calls.
    await advance(QUIET / 2 - 1);
    expect(rig.count).toBe(1);
    await advance(1);
    expect(rig.count).toBe(2);
    expect(rig.last().upload).toBe(true);

    // Repeated activation must not arm a second poll chain: the next poll lands at 120s exactly.
    await advance(POLL - QUIET - 1);
    rig.scheduler.setActive(true);
    rig.scheduler.checkSoon();
    await flush();
    expect(rig.count).toBe(3);
    await advance(1);
    expect(rig.count).toBe(4);
    expect(rig.last().at).toBe(POLL);
  });
});

describe("trailing quiet window", () => {
  it("collapses rapid saves into a single upload run", async () => {
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(1);

    for (let step = 0; step < 10; step += 1) {
      await advance(5_000);
      rig.scheduler.changed();
    }
    // Ten saves, 50s of continuous activity: only the catch-up has run.
    expect(rig.count).toBe(1);
    expect(rig.uploads()).toBe(0);

    await advance(QUIET - 1);
    expect(rig.uploads()).toBe(0);
    await advance(1);
    expect(rig.count).toBe(2);
    expect(rig.last().upload).toBe(true);
    // 50s of saves plus one full quiet window, and exactly one upload attempt for all ten saves.
    expect(rig.last().at).toBe(50_000 + QUIET);
  });

  it("lets an independent pull run while an edit is still in progress", async () => {
    rig.scheduler.setActive(true);
    await flush();
    await advance(10_000);
    rig.scheduler.changed();
    rig.scheduler.checkSoon();
    await flush();

    expect(rig.count).toBe(2);
    expect(rig.last().upload).toBe(false);
    expect(rig.last().at).toBe(10_000);

    // The upload still waits for the full window that the save restarted.
    await advance(QUIET - 1);
    expect(rig.uploads()).toBe(0);
    await advance(1);
    expect(rig.uploads()).toBe(1);
    expect(rig.last().at).toBe(10_000 + QUIET);
  });

  it("never uploads on checkSoon, even when the vault has been quiet for long", async () => {
    rig.scheduler.setActive(true);
    await flush();
    await advance(QUIET);
    expect(rig.uploads()).toBe(1);

    await advance(1);
    rig.scheduler.checkSoon();
    await flush();
    expect(rig.count).toBe(3);
    expect(rig.last().upload).toBe(false);

    await advance(1);
    rig.scheduler.checkSoon();
    await flush();
    expect(rig.last().upload).toBe(false);
    expect(rig.uploads()).toBe(1);
  });

  it("ignores changed() while inactive", async () => {
    rig.scheduler.changed();
    await advance(QUIET * 3);
    rig.scheduler.setActive(true);
    await flush();
    rig.scheduler.changed();
    await flush();
    expect(rig.count).toBe(1);
    expect(rig.uploads()).toBe(0);
    await advance(QUIET);
    expect(rig.uploads()).toBe(1);
  });
});

describe("stillQuiet", () => {
  it("is invalidated immediately by a change and never recovers", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    await rig.finish();
    await advance(QUIET);

    const upload = rig.last();
    expect(rig.count).toBe(2);
    expect(upload.upload).toBe(true);
    expect(upload.stillQuiet()).toBe(true);

    rig.scheduler.changed();
    expect(upload.stillQuiet()).toBe(false);

    // Even far beyond a fresh quiet window the same run stays invalid.
    await advance(QUIET * 5);
    expect(upload.stillQuiet()).toBe(false);
    expect(rig.count).toBe(2);
  });

  it("belongs to one run: the next run is quiet again", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    await rig.finish();
    await advance(QUIET);

    const first = rig.last();
    await advance(1);
    rig.scheduler.changed();
    expect(first.stillQuiet()).toBe(false);
    await rig.finish();

    // The independent pull at t=120s does not consume the scheduled upload at t=120s+1.
    await advance(QUIET - 1);
    expect(rig.last().upload).toBe(false);
    await rig.finish();
    await advance(1);
    expect(rig.count).toBe(4);
    expect(rig.last().upload).toBe(true);
    expect(rig.last().stillQuiet()).toBe(true);
  });

  it("is invalidated by deactivation while the run is in flight", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    const call = rig.last();
    expect(call.stillQuiet()).toBe(true);
    rig.scheduler.setActive(false);
    expect(call.stillQuiet()).toBe(false);
    await rig.finish();
    await advance(QUIET * 5);
    expect(rig.count).toBe(1);
  });
});

describe("deactivation, re-entry and stop", () => {
  it("clears timers and queued work on setActive(false)", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    rig.scheduler.checkSoon();
    rig.scheduler.changed();
    rig.scheduler.setActive(false);
    await rig.finish();
    await advance(QUIET * 10);
    expect(rig.count).toBe(1);
  });

  it("starts a fresh session after re-activation", async () => {
    rig.scheduler.setActive(true);
    await flush();
    rig.scheduler.setActive(false);
    const reactivated = now();
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(2);
    expect(rig.last().upload).toBe(false);
    expect(rig.last().at).toBe(reactivated);
    void reactivated;
  });

  it("does not let a run that outlived its session schedule work for the new one", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    const stale = rig.last();
    rig.scheduler.setActive(false);
    rig.scheduler.setActive(true);
    // The catch-up of the new session cannot start while the old run still holds the lock.
    await flush();
    expect(rig.count).toBe(1);

    stale.settle({ morePulls: true, morePushes: true });
    await flush();
    // The stale continuation was dropped; only the new session's catch-up ran.
    expect(rig.count).toBe(2);
    expect(rig.last().upload).toBe(false);
    await advance(CONTINUATION_MS * 3);
    expect(rig.count).toBe(2);
  });

  it("makes stop permanent", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    const call = rig.last();
    rig.scheduler.stop();
    expect(call.stillQuiet()).toBe(false);
    await rig.finish({ morePulls: true });
    rig.scheduler.setActive(true);
    rig.scheduler.changed();
    rig.scheduler.checkSoon();
    await advance(QUIET * 10);
    expect(rig.count).toBe(1);
  });
});

describe("serialization and coalescing", () => {
  it("keeps one run in flight and coalesces everything requested meanwhile", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(1);

    rig.scheduler.checkSoon();
    rig.scheduler.checkSoon();
    rig.scheduler.checkSoon();
    rig.scheduler.changed();
    rig.scheduler.checkSoon();
    await flush();
    expect(rig.count).toBe(1);

    await rig.finish();
    expect(rig.count).toBe(2);
    expect(rig.last().upload).toBe(false);
    await rig.finish();
    await flush();
    expect(rig.count).toBe(2);

    // changed() restarted the window; the merged upload intent survives until it elapses.
    await advance(QUIET - 1);
    expect(rig.count).toBe(2);
    await advance(1);
    expect(rig.count).toBe(3);
    expect(rig.uploads()).toBe(1);
  });

  it("does not start a second run while a pull is finishing", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    await advance(1_000);
    rig.scheduler.checkSoon();
    rig.scheduler.checkSoon();
    await rig.finish();
    expect(rig.count).toBe(2);
    // Both extra requests became one follow-up, not two.
    await rig.finish();
    await flush();
    expect(rig.count).toBe(2);
  });

  it("runs a follow-up at once when it is queued after the quiet window already elapsed", async () => {
    // Late timer: the run itself took longer than the quiet window, so the queued upload is due now.
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    await advance(QUIET + 5_000);
    rig.scheduler.changed();
    await advance(QUIET + 5_000);
    rig.scheduler.changed();
    await advance(QUIET + 5_000);
    // changed() re-arms the trailing timer each time, so the only pending work is the upload.
    await rig.finish();
    expect(rig.count).toBe(2);
    expect(rig.last().upload).toBe(true);
  });
});

describe("remote polling", () => {
  it("polls every 120s without local changes and stays pull-only while editing", async () => {
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(1);

    // A save every 10s for 110s keeps the quiet window open and postpones the upload.
    for (let step = 1; step <= 11; step += 1) {
      await advance(10_000);
      rig.scheduler.changed();
    }
    expect(rig.count).toBe(1);
    expect(rig.uploads()).toBe(0);

    await advance(POLL - 110_000 - 1);
    expect(rig.count).toBe(1);
    await advance(1);
    // The 120s poll arrives even though the last save was 10s ago; it may not upload yet.
    expect(rig.count).toBe(2);
    expect(rig.last().at).toBe(POLL);
    expect(rig.last().upload).toBe(false);

    // 60s after the last save (t=170s) the trailing timer uploads exactly once.
    await advance(50_000 - 1);
    expect(rig.uploads()).toBe(0);
    await advance(1);
    expect(rig.count).toBe(3);
    expect(rig.last().at).toBe(170_000);
    expect(rig.last().upload).toBe(true);

    // A later poll stays pull-only even after the vault has been idle for a full window.
    await advance(POLL * 2 - 170_000);
    expect(rig.count).toBe(4);
    expect(rig.last().at).toBe(POLL * 2);
    expect(rig.last().upload).toBe(false);
  });

  it("stops polling when deactivated", async () => {
    rig.scheduler.setActive(true);
    await flush();
    await advance(POLL - 1);
    expect(rig.count).toBe(2); // catch-up + the quiet upload at 60s
    rig.scheduler.setActive(false);
    await advance(POLL * 5);
    expect(rig.count).toBe(2);
  });
});

describe("continuation and retry", () => {
  it("re-plans after 5s when the host reports more pull work", async () => {
    rig.scripted.push({ morePulls: true }, { morePulls: true });
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(1);

    await advance(CONTINUATION_MS - 1);
    expect(rig.count).toBe(1);
    await advance(1);
    expect(rig.count).toBe(2);
    expect(rig.last().at).toBe(CONTINUATION_MS);
    expect(rig.last().upload).toBe(false);

    await advance(CONTINUATION_MS);
    expect(rig.count).toBe(3);
    expect(rig.last().at).toBe(CONTINUATION_MS * 2);

    // The third result is empty, so the chain ends instead of spinning.
    await advance(CONTINUATION_MS * 5);
    expect(rig.count).toBe(3);
  });

  it("never lets a continuation upload before a quiet window", async () => {
    rig.scripted.push({ morePushes: true, morePulls: true });
    rig.scheduler.setActive(true);
    await flush();
    await advance(1_000);
    rig.scheduler.changed();
    await advance(CONTINUATION_MS - 1_000);

    // Pull work continues immediately, but the push half is deferred to the quiet timer.
    expect(rig.count).toBe(2);
    expect(rig.last().at).toBe(CONTINUATION_MS);
    expect(rig.last().upload).toBe(false);

    await advance(1_000 + QUIET - CONTINUATION_MS - 1);
    expect(rig.uploads()).toBe(0);
    await advance(1);
    expect(rig.uploads()).toBe(1);
    expect(rig.last().at).toBe(1_000 + QUIET);
  });

  it("drops a push-only continuation when a newer save already owns the upload", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    await rig.finish();
    await advanceTo(QUIET);
    const upload = rig.last();
    expect(upload.upload).toBe(true);

    await advanceTo(QUIET + 1_000);
    rig.scheduler.changed();
    upload.settle({ morePushes: true });
    await flush();

    // The trailing timer already owns this upload, so no extra 5s round trip is made.
    await advanceTo(QUIET + 1_000 + CONTINUATION_MS);
    expect(rig.count).toBe(2);

    // The independent 120s poll still runs, and it is pull-only: the changed() window has not ended.
    await advanceTo(POLL);
    expect(rig.count).toBe(3);
    expect(rig.last().upload).toBe(false);
    expect(rig.last().at).toBe(POLL);
    await rig.finish();

    // Exactly at the re-armed window the deferred push upload runs, without the 5s continuation.
    await advanceTo(QUIET + 1_000 + QUIET);
    expect(rig.count).toBe(4);
    expect(rig.last().upload).toBe(true);
    expect(rig.last().at).toBe(QUIET + 1_000 + QUIET);
  });

  it("replans an explicitly retryable upload only after both backoff and quiet time", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await rig.finish();
    await advance(QUIET);
    expect(rig.last().upload).toBe(true);
    await rig.finish({ retryAfterMs: 20_000, retryUpload: true });
    await advance(5_000);
    rig.scheduler.changed();
    await advance(15_000);
    expect(rig.last().upload).toBe(false);
    await rig.finish();
    await advanceTo(POLL);
    expect(rig.last().upload).toBe(false);
    await rig.finish();
    await advanceTo(QUIET * 2 + 5_000);
    expect(rig.last().upload).toBe(true);
  });

  it("delays both requests by retryAfterMs, including ones that arrive afterwards", async () => {
    rig.scripted.push({ retryAfterMs: 30_000 });
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(1);

    rig.scheduler.checkSoon();
    await advanceTo(10_000);
    rig.scheduler.changed();
    rig.scheduler.checkSoon();
    await advanceTo(29_999);
    expect(rig.count).toBe(1);

    await advance(1);
    expect(rig.count).toBe(2);
    expect(rig.last().upload).toBe(false);
    expect(rig.last().at).toBe(30_000);

    // The retry did not restart the quiet window: the upload still needs 60s after the save at 10s.
    await advanceTo(70_000 - 1);
    expect(rig.uploads()).toBe(0);
    await advance(1);
    expect(rig.uploads()).toBe(1);
    expect(rig.last().at).toBe(70_000);
  });

  it("clamps retryAfterMs into 1s..1day", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    await rig.finish({ retryAfterMs: 0 });

    rig.scheduler.checkSoon();
    await advance(MIN_RETRY_MS - 1);
    expect(rig.count).toBe(1);
    await advance(1);
    expect(rig.count).toBe(2);
    expect(rig.last().at).toBe(MIN_RETRY_MS);

    await rig.finish({ retryAfterMs: MAX_RETRY_MS * 100 });
    rig.scheduler.checkSoon();
    const deadline = MIN_RETRY_MS + MAX_RETRY_MS;
    await advance(MAX_RETRY_MS - 1);
    expect(rig.count).toBe(2);
    await advance(1);
    expect(rig.count).toBe(3);
    expect(rig.last().at).toBe(deadline);
    // The quiet timer and eleven polls fired meanwhile and were held back, not dropped.
    expect(rig.last().upload).toBe(true);
  });

  it("ignores a non-finite retryAfterMs instead of freezing", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    await rig.finish({ retryAfterMs: Number.NaN });
    rig.scheduler.checkSoon();
    expect(rig.count).toBe(2);
    expect(rig.last().upload).toBe(false);
  });

  it("keeps a retry hint across a visibility blip", async () => {
    rig.manual = true;
    rig.scheduler.setActive(true);
    await flush();
    await rig.finish({ retryAfterMs: 60_000 });

    // Hide and show again 10s later. The hint is about the provider, so it still holds.
    await advance(10_000);
    rig.scheduler.setActive(false);
    rig.scheduler.setActive(true);
    await flush();
    expect(rig.count).toBe(1);

    await advance(49_999);
    expect(rig.count).toBe(1);
    await advance(1);
    expect(rig.count).toBe(2);
    expect(rig.last().at).toBe(60_000);
  });
});

describe("throwing callbacks", () => {
  it("contains rejections: no unhandled rejection and no immediate retry", async () => {
    let attempts = 0;
    const scheduler = new ForegroundScheduler(async () => {
      attempts += 1;
      throw new Error("boom");
    });
    scheduler.setActive(true);
    await flush();
    // A rejection here would fail the whole test run as an unhandled rejection.
    expect(attempts).toBe(1);

    await advance(QUIET - 1);
    expect(attempts).toBe(1);
    // The scheduled quiet-window upload is the next attempt, not a retry of the failure.
    await advance(1);
    expect(attempts).toBe(2);

    await advance(POLL - QUIET - 1);
    expect(attempts).toBe(2);
    await advance(1);
    expect(attempts).toBe(3);

    // Exactly one attempt per poll afterwards: recovery without a spin loop.
    await advance(POLL * 3);
    expect(attempts).toBe(6);
    scheduler.stop();
  });

  it("does not spin when the scheduler is never deactivated but the host fails", async () => {
    let attempts = 0;
    const scheduler = new ForegroundScheduler(() => {
      attempts += 1;
      return Promise.reject(new Error("boom"));
    });
    scheduler.setActive(true);
    await flush();
    await advance(QUIET * 3);
    // One catch-up, one quiet upload, then one poll per 120s: bounded, not a tight loop.
    expect(attempts).toBe(3);
    scheduler.stop();
  });

  it("stops the continuation chain when a run rejects", async () => {
    let attempts = 0;
    const scheduler = new ForegroundScheduler(async job => {
      attempts += 1;
      if (job.upload) throw new Error("upload failed");
    });
    scheduler.setActive(true);
    await flush();
    expect(attempts).toBe(1);
    // A rejection carries no morePulls/morePushes, so nothing is scheduled before the poll.
    await advance(CONTINUATION_MS * 4);
    expect(attempts).toBe(1);
    await advance(QUIET);
    expect(attempts).toBe(2);
    scheduler.stop();
  });
});
