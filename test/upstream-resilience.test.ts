import { describe, expect, it } from "vitest";
import { sharedHoldUntil, UpstreamBreaker } from "../src/upstream-breaker.js";
import { AgyFailure, recoveryFor } from "../src/failure.js";
import { MemoryCooldownStore, QuotaError } from "../src/quota.js";
import { runAgy } from "../src/runner.js";
import {
  FAST_TIMING,
  fakeAgy,
  fullCaps,
  LOG_429,
  makeDelegator,
  testConfig,
  toolNamed,
} from "./support.js";

const network = () =>
  new AgyFailure("network", "There was a network issue connecting to the server");
const auth = () => new AgyFailure("unauthenticated", "authentication failed or timed out");
const breaker = (store = new MemoryCooldownStore(), maxWaitMs = 5_000) =>
  new UpstreamBreaker(store, { maxWaitMs, baseHoldMs: 60 });

describe("upstream breaker: no run starts into an outage", () => {
  it("holds new runs after a network failure, then lets one probe before the rest", async () => {
    const b = breaker();
    expect((await b.admit()).probe).toBe(false);
    b.recordOutcome(network());

    const t0 = Date.now();
    const probe = await b.admit();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50);
    expect(probe.probe).toBe(true);

    let secondIn = false;
    const second = b.admit().then((lease) => ((secondIn = true), lease));
    await new Promise((r) => setTimeout(r, 30));
    expect(secondIn).toBe(false);

    b.recordHealthy();
    probe.release();
    expect((await second).probe).toBe(false);
    expect(b.state()).toBeUndefined();
  });

  it("shares the hold with every bridge on the machine", async () => {
    const store = new MemoryCooldownStore();
    const a = breaker(store);
    a.recordOutcome(network());
    expect(sharedHoldUntil(store.load())).toBeGreaterThan(Date.now());
    const other = breaker(store);
    const t0 = Date.now();
    await other.admit();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(40);
  });

  it("fails waiting runs at once after two sign-in failures, keeping one probe", async () => {
    const b = breaker();
    b.recordOutcome(auth());
    const probe = await b.admit();
    expect(probe.probe).toBe(true);
    const waiter = b.admit().catch((e: unknown) => e);
    b.recordOutcome(auth());
    probe.release();
    const err = (await waiter) as AgyFailure;
    expect(err).toBeInstanceOf(AgyFailure);
    expect(err.kind).toBe("unauthenticated");
    expect(err.finishedReason).toBe("not_started");
    expect(err.numTurns).toBe(0);
    // A later run still checks: a sign-in may have fixed it.
    expect((await b.admit()).probe).toBe(true);
  });

  it("gives up after the wait limit with a not-started failure that is safe to retry", async () => {
    const b = breaker(new MemoryCooldownStore(), 30);
    b.recordOutcome(network());
    b.recordOutcome(network());
    const err = (await b.admit().catch((e: unknown) => e)) as AgyFailure;
    expect(err.kind).toBe("network");
    expect(err.finishedReason).toBe("not_started");
    expect(recoveryFor(err.kind, { finishedReason: err.finishedReason })).toEqual({
      retryable: true,
      started: false,
      next: "Nothing ran; retry the same call.",
    });
  });

  it("does not spin when a probe that already answered is still running", async () => {
    const b = new UpstreamBreaker(new MemoryCooldownStore(), { maxWaitMs: 200, baseHoldMs: 0 });
    b.recordOutcome(network());
    const probe = await b.admit();
    expect(probe.probe).toBe(true);
    b.recordHealthy(); // the model answered; the probe run keeps going
    b.recordOutcome(network()); // another run fails meanwhile
    const t0 = Date.now();
    const next = await b.admit();
    expect(next.probe).toBe(true);
    expect(Date.now() - t0).toBeLessThan(150);
    probe.release();
  });

  it("holds through sign-in failures that arrive during an outage", async () => {
    const b = breaker();
    b.recordOutcome(network());
    b.recordOutcome(auth());
    b.recordOutcome(auth());
    expect(b.state()).toMatchObject({ kind: "network", failures: 3 });
    const lease = await b.admit();
    expect(lease.probe).toBe(true);
  });

  it("treats a quota error as proof the upstream answered", () => {
    const b = breaker();
    b.recordOutcome(network());
    b.recordOutcome(new QuotaError("M", {}));
    expect(b.state()).toEqual(undefined);
  });

  it("aborts a waiting run when the caller cancels", async () => {
    const b = breaker();
    b.recordOutcome(network());
    const ac = new AbortController();
    const waiting = b.admit(ac.signal).catch((e: unknown) => e);
    ac.abort();
    expect(String(await waiting)).toMatch(/cancelled by client/);
  });
});

describe("quota stall: agy sitting on a 429 is stopped so the bridge can fail over", () => {
  it("stops a run that logged a 429 and streamed nothing after it", async () => {
    const agy = fakeAgy({ neverExit: true, log: `${LOG_429}\n` });
    const t0 = Date.now();
    const err = (await runAgy(
      // Only a streaming run is watched: without events, silence proves nothing.
      // A deadline past the logged reset, so only the stall can stop it.
      { prompt: "q", cwd: "/repo", model: "M", timeoutSec: 86_400, onSessionId: () => {} },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: { ...FAST_TIMING, quotaStallMs: 50 } },
    ).catch((e: unknown) => e)) as QuotaError;
    expect(err).toBeInstanceOf(QuotaError);
    expect(err.finishedReason).toBe("quota_stall");
    expect(err.resetSeconds).toBe(4 * 3600 + 24 * 60);
    expect(agy.kills).toContain("SIGTERM");
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

describe("outage then recovery through the delegator", () => {
  it("holds the next call until the hold passes, reports it in agy_status, and clears on success", async () => {
    let calls = 0;
    const agy = fakeAgy(() =>
      calls++ < 2
        ? {
            envelope: {
              status: "ERROR",
              error: "There was a network issue connecting to the server, please try again.",
              numTurns: 0,
              totalTokens: 0,
            },
            exitCode: 1,
          }
        : { answer: "back" },
    );
    const { delegator } = makeDelegator({ spawn: agy.spawn, timing: { upstreamHoldMs: 100 } });
    const req = {
      tool: toolNamed("web_lookup"),
      args: { query: "docs" },
      cwd: "/repo",
      timeoutSec: 60,
    };

    const failed = (await delegator.run(req).catch((e: unknown) => e)) as Error;
    expect(String(failed)).toMatch(/network issue/);
    expect(delegator.status().upstream).toMatchObject({ kind: "network", failures: 2 });

    const t0 = Date.now();
    const ok = await delegator.run(req);
    expect(ok.output).toBe("back");
    // The second failure doubled the hold to 200ms.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    expect(delegator.status().upstream).toBeUndefined();
  });
});

describe("recovery advice names the next step", () => {
  it("tells the caller to resume a started write through its session", () => {
    const advice = recoveryFor("network", { sessionId: "s-1" });
    expect(advice.retryable).toBe(true);
    expect(advice.started).toBe(true);
    expect(advice.next).toMatch(/follow_up with session s-1/);
  });

  it("never calls a run the bridge refused to replay retryable", () => {
    const advice = recoveryFor("network", { sessionId: "s-1", replayRefused: true });
    expect(advice.retryable).toBe(false);
    expect(advice.next).toMatch(/follow_up with session s-1/);
  });

  it("points a quota failure at another model group", () => {
    expect(recoveryFor("quota", {}).next).toMatch(/another quota group/);
  });
});
