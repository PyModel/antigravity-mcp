import { writeFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import type { AccountQuota } from "../src/account-quota.js";
import { QuotaInventory } from "../src/delegation-quota.js";
import { ModelRegistry } from "../src/models.js";
import { CooldownRegistry } from "../src/quota.js";
import {
  LISTING,
  LOG_429,
  fakeAgy,
  fullCaps,
  makeDelegator,
  testConfig,
  toolNamed,
  valueOf,
} from "./support.js";

const model = "gemini-3.8-flash-high";
const unavailable: AccountQuota = { available: false, reason: "offline" };
afterEach(() => {
  vi.useRealTimers();
});

it.each(["expired", "cancelled", "listing", "usage"] as const)(
  "keeps direct backoff when refresh is %s",
  async (stage) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    if (stage === "cancelled") controller.abort();
    const list = vi.fn(async () => LISTING);
    const usage = vi.fn(async (): Promise<AccountQuota> => unavailable);
    let finish: (() => void) | undefined;
    if (stage === "listing")
      list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(LISTING);
          }),
      );
    if (stage === "usage")
      usage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(unavailable);
          }),
      );
    const cooldowns = new CooldownRegistry();
    const inventory = new QuotaInventory(testConfig, fullCaps, new ModelRegistry(list), cooldowns, {
      accountQuota: usage,
    });
    const deadline = Date.now() + (stage === "expired" ? 0 : 100);
    const done = vi.fn();
    const refresh = inventory
      .recordQuotaCooldown(model, undefined, "429", {
        signal: controller.signal,
        remainingMs: () => deadline - Date.now(),
      })
      .then(done);
    expect(cooldowns.cooling(model)).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledTimes(stage === "listing" || stage === "usage" ? 1 : 0);
    inventory.clearModelCooldown(model);
    finish?.();
    await vi.advanceTimersByTimeAsync(0);
    await refresh;
    expect(usage).toHaveBeenCalledTimes(stage === "usage" ? 1 : 0);
    expect(cooldowns.active()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["cold", "warm"])(
  "settles a %s 429 on cancellation while a shared usage probe is pending",
  async (mode) => {
    const controller = new AbortController();
    let throttled = false;
    const cold = fakeAgy(() => {
      if (mode === "warm") return { envelope: { response: "ok", conversationId: "conv-1" } };
      throttled = true;
      return {
        envelope: {
          status: "ERROR",
          error: "RESOURCE_EXHAUSTED (code 429)",
          numTurns: 0,
          totalTokens: 0,
        },
        exitCode: 1,
      };
    });
    let finish!: (quota: AccountQuota) => void;
    const probe = new Promise<AccountQuota>((resolve) => {
      finish = resolve;
    });
    let probing!: () => void;
    const started = new Promise<void>((resolve) => {
      probing = resolve;
    });
    const { delegator } = makeDelegator({
      cfg: { warmSessions: true },
      spawn: cold.spawn,
      accountQuota: async () => {
        if (!throttled) return unavailable;
        probing();
        return probe;
      },
      spawnSession: (_file, args) => ({
        write: () => {
          throttled = true;
          writeFileSync(valueOf(args, "--log-file")!, LOG_429 + "\n");
        },
        onData: () => {},
        onExit: () => {},
        kill: () => {},
      }),
    });
    const request = { cwd: "/repo", timeoutSec: 60 };
    try {
      const first = { ...request, tool: toolNamed("delegate"), args: { prompt: "first" } };
      const followUp = {
        ...request,
        tool: toolNamed("follow_up"),
        args: { session_id: "conv-1", question: "more?" },
        conversationId: "conv-1",
      };
      if (mode === "warm") await delegator.run(first);
      const result = delegator
        .run({ ...(mode === "warm" ? followUp : first), signal: controller.signal })
        .catch((err: unknown) => err);
      await started;
      expect(delegator.status().cooldowns[0]?.model).toBe(model);
      controller.abort();
      await expect(result).resolves.toMatchObject(
        mode === "warm"
          ? { name: "NotRepeatedError", cause: { name: "QuotaError" } }
          : { name: "QuotaError" },
      );
      finish({
        available: true,
        groups: [
          {
            name: "Gemini",
            description: "Models within this group: Gemini 3.8 Flash, Gemini 3.1 Pro.",
            buckets: [{ name: "5h", window: "5h", remainingFraction: 0, disabled: false }],
          },
        ],
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(delegator.status().cooldowns.map((entry) => entry.model)).toContain(
        "gemini-3.1-pro-low",
      );
      expect(cold.runs).toHaveLength(1);
    } finally {
      finish(unavailable);
      delegator.shutdown();
    }
  },
);
