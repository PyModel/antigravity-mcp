import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccountQuota } from "../src/account-quota.js";
import { FileCooldownStore } from "../src/cooldown-store.js";
import { QuotaInventory } from "../src/delegation-quota.js";
import { ModelRegistry } from "../src/models.js";
import { CooldownRegistry } from "../src/quota.js";
import { LISTING, fullCaps, testConfig } from "./support.js";

const flash = "gemini-3.8-flash-high";
const pro = "gemini-3.1-pro-low";
const now = () => Date.now();
const group = (remainingFraction = 0): AccountQuota => ({
  available: true,
  groups: [
    {
      name: "Gemini",
      description: "Models within this group: Gemini 3.8 Flash, Gemini 3.1 Pro.",
      buckets: [
        {
          name: "5h",
          window: "5h",
          remainingFraction,
          disabled: false,
          resetTime: new Date(now() + 600_000).toISOString(),
        },
      ],
    },
  ],
});

function pending<T>() {
  let finish!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { promise, finish, fail };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(cooldowns = new CooldownRegistry(), listing = async () => LISTING) {
  const usage = pending<AccountQuota>();
  const accountQuota = vi.fn(() => usage.promise);
  const list = vi.fn(listing);
  const models = new ModelRegistry(list, { ttlMs: 0 });
  const inventory = new QuotaInventory(testConfig, fullCaps, models, cooldowns, { accountQuota });
  const controller = new AbortController();
  const budget = { signal: controller.signal, remainingMs: () => 1000 };
  return { usage, list, models, accountQuota, inventory, cooldowns, budget, controller };
}

it.each(["deadline", "cancellation"])(
  "does not restart a listing invalidated after %s",
  async (cutoff) => {
    const listing = pending<string>();
    const { inventory, models, list, accountQuota, controller, budget, cooldowns } = setup(
      undefined,
      () => listing.promise,
    );
    const call = inventory.recordQuotaCooldown(flash, 300, "HTTP 429", budget);
    if (cutoff === "cancellation") controller.abort();
    else await vi.advanceTimersByTimeAsync(1000);
    await call;
    models.invalidate();
    listing.finish(LISTING);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledOnce();
    expect(accountQuota).not.toHaveBeenCalled();
    expect(cooldowns.cooling(flash)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  ["exhausted", undefined],
  ["exhausted", 300],
  ["unavailable", undefined],
  ["rejected", undefined],
] as const)("discards invalidated %s usage before cutoff with reset %s", async (state, reset) => {
  const { inventory, usage, budget, accountQuota, cooldowns } = setup();
  const call = inventory.recordQuotaCooldown(flash, reset, "HTTP 429", budget);
  await vi.advanceTimersByTimeAsync(0);
  expect(accountQuota).toHaveBeenCalledOnce();
  inventory.invalidateQuota();
  if (state === "rejected") usage.fail(new Error("offline"));
  else if (state === "unavailable") usage.finish({ available: false, reason: "offline" });
  else usage.finish(group());
  await call;
  expect(cooldowns.active()).toEqual([{ model: flash, secondsLeft: reset ?? 60 }]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ["unavailable", false],
  ["unavailable", true],
  ["exhausted", false],
  ["exhausted", true],
])(
  "keeps the cooldowns of a failure that another one overtakes: %s, own read last %s",
  async (state, ownLast) => {
    const { inventory, usage, budget, accountQuota, cooldowns } = setup();
    const second = pending<AccountQuota>();
    const answer = () =>
      state === "exhausted" ? group() : ({ available: false, reason: "offline" } as const);
    const calls = [inventory.recordQuotaCooldown(flash, undefined, "HTTP 429", budget)];
    await vi.advanceTimersByTimeAsync(0);
    accountQuota.mockReturnValueOnce(second.promise);
    calls.push(inventory.recordQuotaCooldown("gpt-oss-120b-medium", undefined, "HTTP 429", budget));
    await vi.advanceTimersByTimeAsync(0);
    expect(accountQuota).toHaveBeenCalledTimes(2);
    for (const read of ownLast ? [second, usage] : [usage, second]) {
      read.finish(answer());
      await vi.advanceTimersByTimeAsync(0);
    }
    await Promise.all(calls);
    const seconds = Object.fromEntries(cooldowns.active().map((c) => [c.model, c.secondsLeft]));
    expect(seconds[flash]).toBe(900);
    expect(seconds[pro]).toBe(state === "exhausted" ? 600 : undefined);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("skips a model of a group known to be exhausted while a refresh runs", async () => {
  const { inventory, usage, accountQuota } = setup();
  usage.finish(group());
  await inventory.accountQuota();
  const refresh = pending<AccountQuota>();
  accountQuota.mockReturnValueOnce(refresh.promise);
  const refreshed = inventory.accountQuota(true);
  expect(await inventory.coolingFor(pro)).toContain('group "Gemini" exhausted');
  refresh.finish(group(1));
  await refreshed;
  expect(await inventory.coolingFor(pro)).toBeUndefined();
});

it.each(["usage", "listing"])("does not skip a route on invalidated %s", async (invalidated) => {
  const { inventory, usage, models, list, accountQuota } = setup();
  const skip = inventory.coolingFor(pro);
  await vi.advanceTimersByTimeAsync(0);
  expect(accountQuota).toHaveBeenCalledOnce();
  if (invalidated === "usage") inventory.invalidateQuota();
  else models.invalidate();
  usage.finish(group());
  expect(await skip).toBeUndefined();
  expect(list).toHaveBeenCalledOnce();
});

it.each(["deadline", "cancellation"])(
  "publishes a late exhausted group for a second bridge after %s without undoing peer clears",
  async (cutoff) => {
    const dir = mkdtempSync(path.join(tmpdir(), "quota-handoff-"));
    try {
      const peer = new CooldownRegistry(new FileCooldownStore(dir));
      const { usage, inventory, budget, accountQuota, list, controller } = setup(
        new CooldownRegistry(new FileCooldownStore(dir)),
      );
      const done = vi.fn();
      const call = inventory.recordQuotaCooldown(flash, 300, "HTTP 429", budget).then(done);
      await vi.advanceTimersByTimeAsync(0);
      expect(accountQuota).toHaveBeenCalledOnce();
      expect(done).not.toHaveBeenCalled();
      if (cutoff === "cancellation") controller.abort();
      await vi.advanceTimersByTimeAsync(1000);
      expect(done).toHaveBeenCalledOnce();
      await call;
      expect(peer.active()).toEqual([{ model: flash, secondsLeft: 299 }]);
      const cleared = "gemini-3.1-pro-high";
      peer.clear([cleared]);
      await vi.advanceTimersByTimeAsync(2000);
      usage.finish(group());
      await vi.advanceTimersByTimeAsync(0);
      expect(peer.active()).toContainEqual({ model: pro, secondsLeft: 297 });
      expect(peer.active()).toContainEqual({ model: flash, secondsLeft: 297 });
      expect(peer.cooling(cleared)).toBe(false);
      expect(list).toHaveBeenCalledOnce();
      expect(accountQuota).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("pairs a late listing with fresh cached usage without starting a new probe", async () => {
  const listing = pending<string>();
  const { inventory, usage, accountQuota, list, budget, cooldowns } = setup(
    undefined,
    () => listing.promise,
  );
  usage.finish(group());
  await inventory.accountQuota();
  const call = inventory.recordQuotaCooldown(flash, undefined, "HTTP 429", budget);
  await vi.advanceTimersByTimeAsync(1000);
  await call;
  expect(cooldowns.active()).toEqual([{ model: flash, secondsLeft: 59 }]);
  listing.finish(LISTING);
  await vi.advanceTimersByTimeAsync(0);
  expect(cooldowns.active()).toContainEqual({ model: pro, secondsLeft: 599 });
  expect(list).toHaveBeenCalledOnce();
  expect(accountQuota).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([0, 1])(
  "uses only the latest in-flight refresh (%s remaining) at cutoff",
  async (remaining) => {
    const { inventory, usage, budget, controller, cooldowns, accountQuota } = setup();
    accountQuota.mockResolvedValueOnce(group());
    await inventory.accountQuota();
    const call = inventory.recordQuotaCooldown(flash, 300, "HTTP 429", budget);
    await vi.advanceTimersByTimeAsync(0);
    const fresh = pending<AccountQuota>();
    accountQuota.mockReturnValueOnce(fresh.promise);
    const refresh = inventory.accountQuota(true);
    controller.abort();
    await call;
    usage.finish(group(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(cooldowns.active()).toEqual([{ model: flash, secondsLeft: 300 }]);
    fresh.finish(group(remaining));
    await refresh;
    await vi.advanceTimersByTimeAsync(0);
    expect(cooldowns.cooling(pro)).toBe(remaining === 0);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("pairs the latest usage with the replacement listing during a handoff", async () => {
  const { inventory, usage, list, accountQuota, controller, budget, cooldowns } = setup();
  const call = inventory.recordQuotaCooldown(flash, 300, "HTTP 429", budget);
  await vi.advanceTimersByTimeAsync(0);
  const fresh = pending<AccountQuota>();
  accountQuota.mockReturnValueOnce(fresh.promise);
  const next = "gemini-3.1-pro-new";
  list.mockResolvedValueOnce(LISTING.replace(pro, next));
  const refresh = inventory.accountQuota(true);
  controller.abort();
  await call;
  usage.finish(group(1));
  fresh.finish(group());
  await refresh;
  await vi.advanceTimersByTimeAsync(0);
  expect(cooldowns.cooling(next)).toBe(true);
  expect(cooldowns.cooling(pro)).toBe(false);
  expect(list).toHaveBeenCalledTimes(2);
  expect(accountQuota).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["unavailable", "rejected", "full", "superseded", "abandoned"])(
  "leaves just the direct backoff when late evidence is %s",
  async (state) => {
    const { inventory, usage, budget, controller, cooldowns, accountQuota, list } = setup();
    const call = inventory.recordQuotaCooldown(flash, undefined, "HTTP 429", budget);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await call;
    if (state === "abandoned") {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(vi.getTimerCount()).toBe(0);
    }
    if (state === "superseded") inventory.invalidateQuota();
    if (state === "rejected") usage.fail(new Error("offline"));
    else if (state === "unavailable") usage.finish({ available: false, reason: "offline" });
    else usage.finish(group(state === "full" ? 1 : 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(cooldowns.active()).toEqual([
      { model: flash, secondsLeft: state === "abandoned" ? 30 : 60 },
    ]);
    expect(accountQuota).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);
