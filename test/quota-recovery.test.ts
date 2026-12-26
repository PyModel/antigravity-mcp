import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AccountQuota } from "../src/account-quota.js";
import { FileCooldownStore } from "../src/cooldown-store.js";
import { Delegator } from "../src/delegation.js";
import { QuotaInventory } from "../src/delegation-quota.js";
import { ModelRegistry } from "../src/models.js";
import { CooldownRegistry } from "../src/quota.js";
import {
  FAST_TIMING,
  LISTING,
  LOG_429,
  envelopeJson,
  fakeAgy,
  fullCaps,
  makeDelegator,
  testConfig,
  toolNamed,
  valueOf,
} from "./support.js";

const flash = "gemini-3.8-flash-high";
const pro = "gemini-3.1-pro-low";
const request = {
  tool: toolNamed("delegate"),
  args: { prompt: "check" },
  cwd: "/repo",
  timeoutSec: 60,
};
const fullQuota = async (): Promise<AccountQuota> => ({
  available: true,
  groups: [
    {
      name: "Gemini",
      description: "Models within this group: Gemini 3.8 Flash, Gemini 3.1 Pro.",
      buckets: [{ name: "5h", window: "5h", remainingFraction: 1, disabled: false }],
    },
  ],
});

const live: Delegator[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("model reset evidence", () => {
  const terminal = (error: string) =>
    JSON.stringify({
      event: "result",
      result: JSON.parse(
        envelopeJson({
          status: "ERROR",
          error,
          numTurns: 0,
          totalTokens: 0,
          conversationId: "conv-1",
        }),
      ),
    }) + "\n";

  it.each([
    ["during shutdown", "HTTP 429", "", "HTTP 429. Resets in 600s", true, 600],
    [
      "after a shorter log reset",
      "HTTP 429. Resets in 61s",
      "",
      "HTTP 429. Resets in 600s",
      false,
      600,
    ],
    [
      "after longer historical resets",
      LOG_429,
      "HTTP 429. Resets in 720s",
      "HTTP 429. Resets in 600s",
      false,
      600,
    ],
    ["from stderr during shutdown", "HTTP 429", "HTTP 429. Resets in 600s", "HTTP 429", true, 600],
    [
      "from the latest valid log entry",
      "HTTP 429. Resets in 61s\nHTTP 429. Resets in 600s",
      "",
      "HTTP 429. Resets in 5ms",
      false,
      600,
    ],
    ["when no newer reset arrives", "HTTP 429. Resets in 61s", "", "HTTP 429", true, 61],
  ] as const)(
    "uses the cold terminal reset %s",
    async (_, log, stderr, error, stopping, seconds) => {
      const agy = fakeAgy({ log: log + "\n", neverExit: stopping, exitCode: 1 });
      const { delegator } = makeDelegator({
        spawn: (...args) => ({
          ...agy.spawn(...args),
          stdout: () => (!stopping || agy.kills.length ? terminal(error) : ""),
          stderr: () => (!stopping || agy.kills.length ? stderr : ""),
        }),
        accountQuota: fullQuota,
        timing: { quotaStallMs: 0 },
        now: () => 1_000_000,
      });
      live.push(delegator);
      await expect(delegator.run({ ...request, model: flash })).rejects.toMatchObject({
        name: "QuotaError",
        resetSeconds: seconds,
        resetText: seconds + "s",
        message: expect.stringContaining("resets in " + seconds + "s"),
        conversationId: "conv-1",
        usageKnown: true,
        numTurns: 0,
        ...(stopping ? { finishedReason: expect.stringMatching(/^quota_/) } : {}),
      });
      await delegator.accountQuota(true);
      expect(delegator.status().cooldowns).toEqual([{ model: flash, secondsLeft: seconds }]);
      expect(agy.runs).toHaveLength(1);
    },
  );

  it.each(["envelope", "shutdown", "shutdown stderr", "shutdown log", "unconfirmed shutdown"])(
    "retains the warm terminal reset from %s",
    async (source) => {
      const cold = fakeAgy({ envelope: { response: "first", conversationId: "conv-1" } });
      const { delegator } = makeDelegator({
        cfg: { warmSessions: true },
        spawn: cold.spawn,
        accountQuota: fullQuota,
        now: () => 1_000_000,
        spawnSession: (_file, args) => {
          const log = valueOf(args, "--log-file")!;
          let emit!: (data: string) => void;
          let exit!: () => void;
          let close!: () => void;
          let stderr = "";
          const done = new Promise<void>((resolve) => {
            close = resolve;
          });
          const result = terminal("HTTP 429. Resets in 600s");
          return {
            write: () => {
              writeFileSync(log, "HTTP 429. Resets in 61s\n");
              if (source === "envelope") emit(result);
              if (source === "shutdown") emit(result.slice(0, 15));
            },
            onData: (cb) => {
              emit = cb;
            },
            onExit: (cb) => {
              exit = cb;
            },
            stderr: () => stderr,
            wait: () => done,
            kill: (signal) => {
              if (signal !== "SIGTERM") return;
              setImmediate(() => {
                if (source === "shutdown") emit(result.slice(15).trimEnd());
                if (source === "unconfirmed shutdown") emit(result);
                if (source === "shutdown stderr") stderr = "HTTP 429. Resets in 600s";
                if (source === "shutdown log") appendFileSync(log, "HTTP 429. Resets in 600s");
                close();
                exit();
              });
              return source !== "unconfirmed shutdown";
            },
          };
        },
      });
      live.push(delegator);
      await delegator.run(request);
      await expect(
        delegator.run({
          ...request,
          tool: toolNamed("follow_up"),
          args: { session_id: "conv-1", question: "more?" },
          conversationId: "conv-1",
        }),
      ).rejects.toMatchObject({
        name: "NotRepeatedError",
        cause: {
          name: "QuotaError",
          conversationId: "conv-1",
          resetSeconds: 600,
          resetText: "600s",
          ...(source === "unconfirmed shutdown"
            ? { treeKillUnconfirmed: true, finishedReason: "quota_reset_after_deadline" }
            : {}),
        },
      });
      await delegator.accountQuota(true);
      expect(delegator.status().cooldowns).toEqual([{ model: flash, secondsLeft: 600 }]);
      expect(cold.runs).toHaveLength(1);
    },
  );

  it.each([60, 61, 600])("honors a %is reset even when account quota is full", async (seconds) => {
    let now = 1_000_000;
    let first = true;
    const agy = fakeAgy(() => {
      if (!first) return { answer: "ok" };
      first = false;
      return {
        envelope: {
          status: "ERROR",
          error: `RESOURCE_EXHAUSTED (code 429). Resets in ${seconds}s`,
          numTurns: 0,
          totalTokens: 0,
        },
        exitCode: 1,
      };
    });
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      accountQuota: fullQuota,
      now: () => now,
    });
    live.push(delegator);
    await expect(delegator.run({ ...request, model: flash })).rejects.toThrow(/429/);
    expect(delegator.status().cooldowns).toEqual([{ model: flash, secondsLeft: seconds }]);
    await delegator.accountQuota(true);
    expect((await delegator.run(request)).model).toBe(pro);
    now += seconds * 1_000;
    expect((await delegator.run(request)).model).toBe(flash);
    expect(agy.runs.map(agy.modelOf)).toEqual([flash, pro, flash]);
  });

  it("preserves a direct reset across a restart and clears it on pinned success", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "reset-"));
    dirs.push(dir);
    const now = () => 1_000_000;
    const open = (agy: ReturnType<typeof fakeAgy>) => {
      const d = new Delegator(
        testConfig,
        new ModelRegistry(async () => LISTING),
        fullCaps,
        {
          cooldowns: new CooldownRegistry(new FileCooldownStore(dir), now),
          now,
          spawn: agy.spawn,
          timing: FAST_TIMING,
          snapshot: async () => ({ method: "scan", digest: "unchanged" }),
          listAgents: async () => [],
          accountQuota: fullQuota,
        },
        {},
      );
      live.push(d);
      return d;
    };
    const a = open(
      fakeAgy({
        envelope: { status: "ERROR", error: "HTTP 429. Resets in 10m" },
        exitCode: 1,
      }),
    );
    await expect(a.run({ ...request, model: flash })).rejects.toThrow(/429/);
    const b = open(fakeAgy({ answer: "ok" }));
    expect((await b.run(request)).model).toBe(pro);
    await b.run({ ...request, model: flash });
    expect(a.status().cooldowns).toEqual([]);
    expect(new FileCooldownStore(dir).load()).toEqual({});
  });

  it("does not clear a cooldown from an obsolete probe still waiting for the model list", async () => {
    let starting!: () => void;
    const started = new Promise<void>((resolve) => {
      starting = resolve;
    });
    let finish!: (listing: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const models = new ModelRegistry(() => {
      starting();
      return pending;
    });
    const now = () => 1_000_000;
    const cooldowns = new CooldownRegistry(undefined, now);
    cooldowns.set(flash, 1_200);
    const inventory = new QuotaInventory(testConfig, fullCaps, models, cooldowns, {
      accountQuota: fullQuota,
      now,
    });
    const probe = inventory.accountQuota();
    await started;
    inventory.invalidateQuota();
    finish(LISTING);
    await probe;
    expect(cooldowns.cooling(flash)).toBe(true);
    await inventory.accountQuota();
    expect(cooldowns.cooling(flash)).toBe(false);
  });

  it.each([
    ["disk", undefined, 60],
    ["disk", 600, 600],
    ["memory", undefined, 60],
    ["memory", 600, 600],
  ] as const)(
    "clears only the estimate for overlapping %s cooldowns with reset %s",
    async (kind, seconds, expected) => {
      const now = () => 1_000_000;
      const dir = mkdtempSync(path.join(tmpdir(), "reset-"));
      dirs.push(dir);
      const cooldowns = new CooldownRegistry(
        kind === "disk" ? new FileCooldownStore(dir) : undefined,
        now,
      );
      const inventory = new QuotaInventory(
        testConfig,
        fullCaps,
        new ModelRegistry(async () => LISTING),
        cooldowns,
        {
          accountQuota: fullQuota,
          now,
        },
      );
      cooldowns.set(flash, 3_600);
      await inventory.recordQuotaCooldown(flash, seconds, "HTTP 429");
      expect(cooldowns.active()).toEqual([{ model: flash, secondsLeft: expected }]);
      cooldowns.set(flash, 2_400);
      expect(cooldowns.active()).toEqual([{ model: flash, secondsLeft: 2_400 }]);
      await inventory.accountQuota(true);
      expect(cooldowns.active()).toEqual([{ model: flash, secondsLeft: expected }]);
      inventory.clearModelCooldown(flash);
      expect(cooldowns.active()).toEqual([]);
    },
  );

  it("records a warm log-only 429 without replaying the sent follow-up", async () => {
    const cold = fakeAgy({ envelope: { response: "ok", conversationId: "conv-1" } });
    const { delegator } = makeDelegator({
      cfg: { warmSessions: true },
      spawn: cold.spawn,
      now: () => 1_000_000,
      spawnSession: (_file, args) => ({
        write: () => writeFileSync(valueOf(args, "--log-file")!, LOG_429 + "\n"),
        onData: () => {},
        onExit: () => {},
        kill: () => {},
      }),
    });
    live.push(delegator);
    const first = await delegator.run(request);
    expect(first.model).toBe(flash);
    await expect(
      delegator.run({
        ...request,
        tool: toolNamed("follow_up"),
        args: { session_id: "conv-1", question: "more?" },
        conversationId: "conv-1",
      }),
    ).rejects.toMatchObject({
      name: "NotRepeatedError",
      cause: {
        name: "QuotaError",
        conversationId: "conv-1",
        finishedReason: "quota_reset_after_deadline",
        usageKnown: false,
      },
    });
    expect(cold.runs).toHaveLength(1);
    expect(delegator.status().usage[0]?.unknownRuns).toBe(1);
    expect(delegator.status().cooldowns).toEqual([
      { model: flash, secondsLeft: 4 * 3_600 + 24 * 60 },
    ]);
    expect((await delegator.run(request)).model).toBe(pro);
  });
});

it.each(["memory", "file"])(
  "a success during shutdown supersedes a late warm reset in %s",
  async (kind) => {
    const dir = mkdtempSync(path.join(tmpdir(), "late-reset-"));
    dirs.push(dir);
    const now = () => 1_000_000;
    const open = () => new CooldownRegistry(new FileCooldownStore(dir), now);
    const cooldowns = kind === "file" ? open() : new CooldownRegistry(undefined, now);
    const peer = kind === "file" ? open() : cooldowns;
    const cold = fakeAgy({ envelope: { response: "first", conversationId: "conv-1" } });
    let stopping!: () => void;
    const started = new Promise<void>((resolve) => {
      stopping = resolve;
    });
    let close!: () => void;
    const done = new Promise<void>((resolve) => {
      close = resolve;
    });
    const { delegator } = makeDelegator({
      cfg: { warmSessions: true },
      spawn: cold.spawn,
      accountQuota: fullQuota,
      cooldowns,
      now,
      spawnSession: (_file, args) => ({
        write: () => writeFileSync(valueOf(args, "--log-file")!, LOG_429 + "\n"),
        onData: () => {},
        onExit: () => {},
        kill: () => {
          stopping();
          return true;
        },
        wait: () => done,
        stderr: () => "HTTP 429. Resets in 600s",
      }),
    });
    live.push(delegator);
    const { delegator: other } = makeDelegator({ spawn: cold.spawn, now, cooldowns: peer });
    live.push(other);
    await delegator.run(request);
    const turn = delegator
      .run({
        ...request,
        tool: toolNamed("follow_up"),
        args: { session_id: "conv-1", question: "more?" },
        conversationId: "conv-1",
      })
      .catch((error) => error);
    await started;
    try {
      expect((await other.run({ ...request, model: flash })).model).toBe(flash);
    } finally {
      close();
    }
    expect(await turn).toMatchObject({
      name: "NotRepeatedError",
      cause: { name: "QuotaError", resetSeconds: 600 },
    });
    expect(cold.runs).toHaveLength(2);
    expect(delegator.status().cooldowns).toEqual([]);
    expect(peer.active()).toEqual([]);
  },
);

it.each(["idle", "quota"])(
  "a cold %s stop cannot undo a successful clear during shutdown",
  async (reason) => {
    const cooldowns = new CooldownRegistry(undefined, () => 1_000_000);
    const cold = fakeAgy({ log: "HTTP 429\n", neverExit: true });
    const { delegator } = makeDelegator({
      cooldowns,
      now: () => 1_000_000,
      timing: { idleStallMs: 15, quotaStallMs: reason === "idle" ? 60_000 : 0 },
      spawn: (...args) => {
        const proc = cold.spawn(...args);
        return {
          ...proc,
          kill(signal) {
            if (signal === "SIGTERM") cooldowns.clear([flash]);
            return proc.kill(signal);
          },
        };
      },
    });
    live.push(delegator);
    await expect(delegator.run({ ...request, model: flash })).rejects.toThrow(/429/);
    expect(cold.kills).toContain("SIGTERM");
    expect(cooldowns.active()).toEqual([]);
  },
);

it("does not subtract probe time twice or undo a success while awaiting usage", async () => {
  let time = 1_000_000;
  const now = () => time;
  const cooldowns = new CooldownRegistry(undefined, now);
  const inventory = new QuotaInventory(
    testConfig,
    fullCaps,
    new ModelRegistry(async () => LISTING),
    cooldowns,
    {
      now,
      accountQuota: async () => {
        time += 10_000;
        cooldowns.clear([flash]);
        return {
          available: true,
          groups: [
            {
              name: "Gemini",
              description: "Models within this group: Gemini 3.8 Flash, Gemini 3.1 Pro.",
              buckets: [
                {
                  name: "5h",
                  window: "5h",
                  remainingFraction: 0,
                  disabled: false,
                  resetTime: new Date(time + 600_000).toISOString(),
                },
              ],
            },
          ],
        };
      },
    },
  );
  await inventory.recordQuotaCooldown(flash, undefined, "HTTP 429");
  expect(cooldowns.cooling(flash)).toBe(false);
  expect(cooldowns.active().find((row) => row.model === pro)?.secondsLeft).toBe(600);
});
