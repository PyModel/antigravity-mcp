import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AccountQuota } from "../src/account-quota.js";
import { modelHash } from "../src/cooldown-clears.js";
import { FileCooldownStore } from "../src/cooldown-store.js";
import { CooldownRegistry, MemoryCooldownStore } from "../src/quota.js";
import { snapshotTree } from "../src/worktree.js";
import { fakeAgy, makeDelegator, toolNamed } from "./support.js";

const flash = "gemini-3.8-flash-high";
const pro = "gemini-3.1-pro-low";
const request = {
  tool: toolNamed("delegate"),
  args: { prompt: "first" },
  cwd: "/repo",
  timeoutSec: 60,
};
const unavailable = { available: false as const, reason: "offline" };
const full: AccountQuota = {
  available: true,
  groups: [
    {
      name: "Gemini",
      description: "Models within this group: Gemini 3.8 Flash, Gemini 3.1 Pro.",
      buckets: [{ name: "5h", window: "5h", remainingFraction: 1, disabled: false }],
    },
  ],
};
const failure = {
  envelope: { status: "ERROR", error: "HTTP 429. Resets in 600s", numTurns: 0, totalTokens: 0 },
  exitCode: 1,
};
const clean = { method: "scan" as const, digest: "before" };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((finish, fail) => {
    resolve = finish;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup(kind: "memory" | "disk", holdSecond = false) {
  const dir = mkdtempSync(path.join(tmpdir(), "quota-fingerprint-"));
  dirs.push(dir);
  const cache = path.join(dir, "cache");
  const store = kind === "disk" ? new FileCooldownStore(cache) : new MemoryCooldownStore();
  const writes = vi.spyOn(store, "record");
  const clears = vi.spyOn(store, "clear");
  const now = () => 1_000_000;
  const cooldowns = new CooldownRegistry(store, now);
  const usage = vi.fn(async (): Promise<AccountQuota> => unavailable);
  const checking = deferred();
  const release = deferred();
  const next = deferred();
  const end = deferred();
  let first = true;
  const agy = fakeAgy(() => {
    if (!first) {
      next.resolve();
      return { answer: "ok", hold: holdSecond ? end.promise : undefined };
    }
    first = false;
    return failure;
  });
  let scans = 0;
  const { delegator } = makeDelegator({
    now,
    cooldowns,
    spawn: agy.spawn,
    accountQuota: usage,
    snapshot: async (cwd) => {
      if (cwd !== dir) return clean;
      if (++scans === 2) {
        checking.resolve();
        await release.promise;
      }
      // The bridge cache is inside this protected workspace.
      return snapshotTree(dir);
    },
  });
  return {
    dir,
    cache,
    cooldowns,
    writes,
    clears,
    usage,
    checking: checking.promise,
    resume: release.resolve,
    failCheck: release.reject,
    next: next.promise,
    end: end.resolve,
    agy,
    delegator,
  };
}

it.each([
  ["memory", "offline"],
  ["memory", "full"],
  ["disk", "offline"],
  ["disk", "full"],
] as const)(
  "routes around a %s backoff with %s usage while the failed plan checks the workspace",
  async (kind, quota) => {
    const {
      dir,
      cache,
      cooldowns,
      writes,
      clears,
      usage,
      checking,
      resume,
      next,
      end,
      agy,
      delegator,
    } = setup(kind, true);
    if (quota === "full") usage.mockResolvedValue(full);
    const first = delegator
      .run({ ...request, cwd: dir, model: flash })
      .catch((err: unknown) => err);
    try {
      await checking;
      expect(usage).not.toHaveBeenCalled();
      expect(existsSync(cache)).toBe(false);
      const whileChecking = cooldowns.active();
      const concurrent = delegator.run({ ...request, args: { prompt: "second" } });
      await next;
      expect(agy.modelOf(agy.runs[1]!)).toBe(pro);
      expect(whileChecking).toEqual([{ model: flash, secondsLeft: 600 }]);
      expect(existsSync(cache)).toBe(false);
      expect(clears).not.toHaveBeenCalled();
      resume();
      expect(await first).toMatchObject({ name: "QuotaError" });
      end();
      expect((await concurrent).model).toBe(pro);
      expect(agy.runs).toHaveLength(2);
      expect(writes).toHaveBeenCalledOnce();
      expect(usage).toHaveBeenCalledTimes(2);
      if (kind === "disk")
        expect(
          new CooldownRegistry(new FileCooldownStore(cache), () => 1_000_000).cooling(flash),
        ).toBe(true);
    } finally {
      resume();
      end();
      await first;
      delegator.shutdown();
    }
  },
);

it.each(["memory", "disk", "v2.14.2"] as const)(
  "reconciles a shorter %s estimate under a direct backoff only once",
  async (kind) => {
    const { cache, cooldowns, clears, usage, delegator } = setup(
      kind === "memory" ? "memory" : "disk",
    );
    usage.mockResolvedValue(full);
    try {
      if (kind === "v2.14.2") {
        const records = path.join(cache, "cooldowns.d");
        mkdirSync(records, { recursive: true });
        writeFileSync(
          path.join(records, modelHash(flash) + ".1180000.json"),
          JSON.stringify({ [flash]: 1_180_000 }),
        );
      } else {
        cooldowns.set(flash, 180, "estimate");
      }
      cooldowns.set(flash, 600, "model_backoff");
      await delegator.accountQuota(true);
      expect(clears).toHaveBeenCalledOnce();
      expect(cooldowns.active()).toEqual([{ model: flash, secondsLeft: 600 }]);
      await delegator.accountQuota(true);
      expect(clears).toHaveBeenCalledOnce();
    } finally {
      delegator.shutdown();
    }
  },
);

it.each([true, false])(
  "uses the measured workspace change (%s) to decide on failover",
  async (changed) => {
    const { dir, cache, cooldowns, writes, usage, checking, resume, agy, delegator } =
      setup("disk");
    const first = delegator.run({ ...request, cwd: dir }).catch((err: unknown) => err);
    try {
      await checking;
      expect(usage).toHaveBeenCalledOnce();
      expect(existsSync(cache)).toBe(false);
      expect(cooldowns.cooling(flash)).toBe(true);
      if (changed) writeFileSync(path.join(dir, "edited.txt"), "edited");
      resume();
      expect(await first).toMatchObject(changed ? { name: "NotRepeatedError" } : { model: pro });
      expect(agy.runs).toHaveLength(changed ? 1 : 2);
      expect(writes).toHaveBeenCalledOnce();
      expect(usage).toHaveBeenCalledTimes(2);
    } finally {
      resume();
      await first;
      delegator.shutdown();
    }
  },
);

it("honors a peer clear while a check is pending and skips probes after cancellation", async () => {
  const { dir, cache, cooldowns, writes, usage, checking, resume, agy, delegator } = setup("disk");
  const controller = new AbortController();
  const first = delegator
    .run({ ...request, cwd: dir, model: flash, signal: controller.signal })
    .catch((err: unknown) => err);
  try {
    await checking;
    expect(cooldowns.cooling(flash)).toBe(true);
    const peer = new CooldownRegistry(new FileCooldownStore(cache), () => 1_000_000);
    peer.clear([flash]);
    expect(cooldowns.cooling(flash)).toBe(false);
    controller.abort();
    resume();
    await first;
    expect(peer.cooling(flash)).toBe(false);
    expect(cooldowns.cooling(flash)).toBe(false);
    expect(agy.runs).toHaveLength(1);
    expect(writes).toHaveBeenCalledOnce();
    expect(usage).not.toHaveBeenCalled();
  } finally {
    resume();
    await first;
    delegator.shutdown();
  }
});

it("publishes the direct record even if a workspace check throws", async () => {
  const { dir, cache, writes, usage, checking, failCheck, agy, delegator } = setup("disk");
  try {
    const first = delegator.run({ ...request, cwd: dir, model: flash });
    await checking;
    failCheck(new Error("check failed"));
    await expect(first).rejects.toThrow("check failed");
    expect(new CooldownRegistry(new FileCooldownStore(cache), () => 1_000_000).cooling(flash)).toBe(
      true,
    );
    expect(agy.runs).toHaveLength(1);
    expect(writes).toHaveBeenCalledOnce();
    expect(usage).not.toHaveBeenCalled();
  } finally {
    delegator.shutdown();
  }
});

it("publishes a write failure before the usage probe without a plan check", async () => {
  const { dir, cache, writes, usage, resume, agy, delegator } = setup("disk");
  const peer = new CooldownRegistry(new FileCooldownStore(cache), () => 1_000_000);
  let visible = false;
  usage.mockImplementation(async () => {
    visible = peer.cooling(flash);
    return unavailable;
  });
  try {
    resume();
    await expect(
      delegator.run({ ...request, cwd: dir, model: flash, write: true }),
    ).rejects.toMatchObject({ name: "QuotaError" });
    expect(visible).toBe(true);
    expect(agy.runs).toHaveLength(1);
    expect(writes).toHaveBeenCalledOnce();
    expect(usage).toHaveBeenCalledOnce();
  } finally {
    delegator.shutdown();
  }
});
