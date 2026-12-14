import { afterEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { degradedCapabilities } from "../src/capabilities.js";
import { Delegator } from "../src/delegation.js";
import { computeEffectiveRoutes } from "../src/delegation-policy.js";
import { AgyFailure } from "../src/failure.js";
import { ModelRegistry } from "../src/models.js";
import { MemoryCooldownStore } from "../src/quota.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { UpstreamBreaker } from "../src/upstream-breaker.js";
import {
  FAST_TIMING,
  LISTING,
  fakeAgy,
  fullCaps,
  makeDelegator,
  testConfig,
  toolNamed,
} from "./support.js";

const liveDelegators: Delegator[] = [];
const asCall = (r: ToolResponse): CallToolResult => r as CallToolResult;

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of liveDelegators.splice(0)) d.shutdown();
});

describe("Finding 1: agy models spawn coalescing on failure", () => {
  it("fetches agy models only once during agy_status full when listing fails", async () => {
    let fetches = 0;
    const models = new ModelRegistry(async () => {
      fetches++;
      throw new Error("agy models timed out");
    });
    const agy = fakeAgy({ answer: "unused" });
    const delegator = new Delegator(
      testConfig,
      models,
      fullCaps,
      {
        spawn: agy.spawn,
        accountQuota: async () => ({ available: false, reason: "offline" }),
        listAgents: async () => [],
        timing: FAST_TIMING,
      },
      {},
    );
    liveDelegators.push(delegator);

    const statusHandler = createToolHandler(toolNamed("agy_status"), testConfig, delegator);
    const res = asCall(await statusHandler({ detail: "full" }));
    expect(res.isError).toBeUndefined();
    expect(fetches).toBe(1);
  });

  it("fetches agy models only once in computeEffectiveRoutes when listing fails", async () => {
    let fetches = 0;
    const models = new ModelRegistry(async () => {
      fetches++;
      throw new Error("agy models failed");
    });
    const routes = await computeEffectiveRoutes(testConfig, models, null);
    expect(routes.length).toBeGreaterThan(0);
    expect(fetches).toBe(1);
  });

  it("fetches agy models only once on explicit-model dispatch when listing fails", async () => {
    let fetches = 0;
    const models = new ModelRegistry(async () => {
      fetches++;
      throw new Error("agy models unavailable");
    });
    const agy = fakeAgy({ answer: "explicit-ok" });
    const delegator = new Delegator(
      testConfig,
      models,
      fullCaps,
      {
        spawn: agy.spawn,
        listAgents: async () => [],
        timing: FAST_TIMING,
        snapshot: async () => ({ method: "scan", digest: "clean" }),
      },
      {},
    );
    liveDelegators.push(delegator);

    const res = await delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "hello" },
      cwd: process.cwd(),
      model: "gemini-4-neon-high",
      timeoutSec: 30,
    });
    expect(res.output).toBe("explicit-ok");
    expect(fetches).toBe(1);
  });

  it("fetches agy models only once when askModel prompts with a failing listing", async () => {
    let fetches = 0;
    const cfg = { ...testConfig, askModel: true };
    const models = new ModelRegistry(async () => {
      fetches++;
      throw new Error("agy models unavailable");
    });
    const agy = fakeAgy({ answer: "unused" });
    const delegator = new Delegator(
      cfg,
      models,
      fullCaps,
      {
        spawn: agy.spawn,
        listAgents: async () => [],
        timing: FAST_TIMING,
        snapshot: async () => ({ method: "scan", digest: "clean" }),
      },
      {},
    );
    liveDelegators.push(delegator);

    await expect(
      delegator.dispatch({
        tool: toolNamed("delegate"),
        args: { prompt: "hello" },
        cwd: process.cwd(),
        timeoutSec: 30,
      }),
    ).rejects.toThrow(/No model has been chosen/i);
    expect(fetches).toBe(1);
  });

  it("still retries a separate later available() call after a failure (no negative TTL)", async () => {
    let fetches = 0;
    const models = new ModelRegistry(async () => {
      if (++fetches === 1) throw new Error("transient failure");
      return LISTING;
    });
    expect(await models.available()).toBeNull();
    expect(fetches).toBe(1);
    const second = await models.available();
    expect(second?.length).toBeGreaterThan(0);
    expect(fetches).toBe(2);
  });
});

describe("Finding 2: maybeReprobeCapabilities single-flight coalescing", () => {
  it("coalesces 4 concurrent degraded dispatches into 1 capability reprobe", async () => {
    let clock = 100_000;
    let probes = 0;
    let releaseProbe!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const agy = fakeAgy({ answer: "ok-after-reprobe" });
    const { cfg, delegator } = makeDelegator({
      caps: degradedCapabilities("spawn agy ENOENT", true),
      listing: async () => LISTING,
      spawn: agy.spawn,
      timing: FAST_TIMING,
      now: () => clock,
      reprobeCapabilities: async () => {
        probes++;
        await gate;
        return fullCaps;
      },
    });
    liveDelegators.push(delegator);

    const reqs = Array.from({ length: 4 }, (_, i) =>
      delegator.run({
        tool: toolNamed("analyze_files"),
        args: { files: ["README.md"], question: `q-${i}` },
        cwd: process.cwd(),
        timeoutSec: 30,
      }),
    );

    // Yield microtasks so all 4 dispatches enter maybeReprobeCapabilities concurrently.
    await new Promise((r) => setTimeout(r, 15));
    expect(probes).toBe(1);
    releaseProbe();

    const results = await Promise.all(reqs);
    expect(results.every((r) => r.output === "ok-after-reprobe")).toBe(true);
    expect(probes).toBe(1);
    expect(cfg).toBeDefined();
  });

  it("stamps cooldown at start and keeps force_refresh bypass when reprobe stays degraded", async () => {
    let clock = 100_000;
    let probes = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const agy = fakeAgy({ answer: "recovered" });
    const { delegator } = makeDelegator({
      caps: degradedCapabilities("spawn agy ENOENT", true),
      listing: async () => LISTING,
      spawn: agy.spawn,
      timing: FAST_TIMING,
      now: () => clock,
      reprobeCapabilities: async () => {
        probes++;
        if (probes === 1) {
          await firstGate;
          return degradedCapabilities("still missing", true);
        }
        return fullCaps;
      },
    });
    liveDelegators.push(delegator);

    const concurrent = Promise.all([
      delegator.maybeReprobeCapabilities(),
      delegator.maybeReprobeCapabilities(),
      delegator.maybeReprobeCapabilities(),
      delegator.maybeReprobeCapabilities(),
    ]);
    await new Promise((r) => setTimeout(r, 10));
    expect(probes).toBe(1);
    releaseFirst();
    expect(await concurrent).toEqual([false, false, false, false]);
    expect(probes).toBe(1);

    // Within 30s cooldown: skipped.
    clock += 10_000;
    expect(await delegator.maybeReprobeCapabilities(false)).toBe(false);
    expect(probes).toBe(1);

    // force_refresh bypasses cooldown and recovers.
    expect(await delegator.maybeReprobeCapabilities(true)).toBe(true);
    expect(probes).toBe(2);
  });
});

describe("Finding 3: UpstreamBreaker listener cleanup and unref'd timers", () => {
  it("leaves listener set size 0 after 100 aborted hold waiters and unrefs sleep timers", async () => {
    const timers: NodeJS.Timeout[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(fn, ms, ...args);
      timers.push(handle);
      return handle;
    }) as typeof setTimeout);

    const b = new UpstreamBreaker(new MemoryCooldownStore(), {
      maxWaitMs: 60_000,
      baseHoldMs: 60_000,
    });
    b.recordOutcome(new AgyFailure("network", "offline"));

    const controllers = Array.from({ length: 100 }, () => new AbortController());
    const waiters = controllers.map((ac) => b.admit(ac.signal));

    expect(timers.length).toBe(100);
    expect(timers.every((t) => !t.hasRef())).toBe(true);

    for (const ac of controllers) ac.abort();
    const settled = await Promise.allSettled(waiters);
    expect(settled.every((r) => r.status === "rejected")).toBe(true);

    const wakeSet = (b as unknown as { wakeListeners?: Set<unknown> }).wakeListeners;
    expect(wakeSet).toBeInstanceOf(Set);
    expect(wakeSet?.size).toBe(0);
    expect(b.waiterCount).toBe(0);
  });

  it("leaves probe listener set size 0 after 100 aborted probe waiters", async () => {
    const b = new UpstreamBreaker(new MemoryCooldownStore(), {
      maxWaitMs: 60_000,
      baseHoldMs: 0,
    });
    b.recordOutcome(new AgyFailure("network", "offline"));
    const probe = await b.admit();
    expect(probe.probe).toBe(true);

    const controllers = Array.from({ length: 100 }, () => new AbortController());
    const waiters = controllers.map((ac) => b.admit(ac.signal));
    expect(b.waiterCount).toBe(100);

    for (const ac of controllers) ac.abort();
    const settled = await Promise.allSettled(waiters);
    expect(settled.every((r) => r.status === "rejected")).toBe(true);
    expect(b.waiterCount).toBe(0);

    probe.release();
  });

  it("leaves listener set size 0 after timed-out hold waiters", async () => {
    const b = new UpstreamBreaker(new MemoryCooldownStore(), {
      maxWaitMs: 20,
      baseHoldMs: 60_000,
    });
    b.recordOutcome(new AgyFailure("network", "offline"));

    const waiters = Array.from({ length: 10 }, () => b.admit().catch((e: unknown) => e));
    expect(b.waiterCount).toBe(10);
    const errors = await Promise.all(waiters);
    expect(errors.every((e) => e instanceof AgyFailure && e.kind === "network")).toBe(true);
    expect(b.waiterCount).toBe(0);
  });
});
