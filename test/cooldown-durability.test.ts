import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileCooldownStore } from "../src/cooldown-store.js";
import { CooldownRegistry } from "../src/quota.js";
import { fakeAgy, makeDelegator, toolNamed } from "./support.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: vi.fn(fs.readdirSync),
    writeFileSync: vi.fn(fs.writeFileSync),
    openSync: vi.fn(fs.openSync),
    closeSync: vi.fn(fs.closeSync),
    rmSync: vi.fn(fs.rmSync),
  };
});

let dir: string;
const records = () => join(dir, "cooldowns.d");
const denied = () => {
  throw Object.assign(new Error("cache unavailable"), { code: "EACCES" });
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quota-storage-"));
});
afterEach(() => {
  vi.resetAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it("orders a success during a drain even if the separate marker path is blocked", () => {
  const writer = new FileCooldownStore(dir);
  const observed = writer.observe();
  writeFileSync(join(dir, "cooldown-clears.d"), "not a directory");
  new FileCooldownStore(dir).clear(["Flash"]);
  writer.record("Flash", 900, 0, "model_backoff", observed);
  expect(writer.load()).toEqual({});
  expect(new FileCooldownStore(dir).load()).toEqual({});
  writer.record("Flash", 900, 0, "model_backoff");
  expect(new FileCooldownStore(dir).load()).toEqual({ Flash: 900 });
});

it.each(["before", "after"])("honors a marker creation failure %s rename", (phase) => {
  const peer = new FileCooldownStore(dir);
  const writer = new FileCooldownStore(dir, undefined, {
    rename(from, to) {
      if (phase === "after") renameSync(from, to);
      vi.mocked(openSync).mockImplementationOnce(denied);
      vi.mocked(rmSync).mockImplementationOnce(denied);
      peer.clear(["Flash"]);
      if (phase === "before") renameSync(from, to);
    },
  });
  writer.record("Flash", 900, 0, "model_backoff");
  expect(new FileCooldownStore(dir).load()).toEqual({});
  expect(peer.load()).toEqual({});
  expect(writer.load()).toEqual({});
});

it("keeps scope and threshold when a marker file cannot be created, then compacts it", () => {
  const writer = new FileCooldownStore(dir);
  const peer = new FileCooldownStore(dir);
  const observed = writer.observe();
  vi.mocked(openSync).mockImplementationOnce(denied);
  peer.clear(["Flash"], { minUntilMs: 500, keepModelBackoffs: true });
  writer.record("Flash", 900, 0, "estimate", observed);
  writer.record("Flash", 500, 0, "estimate", observed);
  expect(new FileCooldownStore(dir).load()).toEqual({ Flash: 500 });
  writer.record("Flash", 700, 0, "model_backoff", observed);
  writer.record("Pro", 800, 0, "estimate", observed);
  expect(new FileCooldownStore(dir).load()).toEqual({ Flash: 700, Pro: 800 });
  peer.clear(["Flash"]);
  expect(new FileCooldownStore(dir).load()).toEqual({ Pro: 800 });
  expect(readdirSync(records()).filter((f) => statSync(join(records(), f)).isDirectory())).toEqual(
    [],
  );
});

it.each(["retained", "superseded"])(
  "does not repeat a %s clear after an ambiguous error",
  (state) => {
    const peer = new FileCooldownStore(dir);
    const close = vi.mocked(closeSync).getMockImplementation()!;
    vi.mocked(closeSync).mockImplementationOnce((fd) => {
      close(fd);
      if (state === "superseded") peer.clear(["Flash"]);
      peer.record("Flash", 900, 0, "model_backoff");
      denied();
    });
    new FileCooldownStore(dir).clear(["Flash"]);
    expect(peer.load()).toEqual({ Flash: 900 });
    expect(readdirSync(records())).toHaveLength(2);
  },
);

it("does not authorize a delayed publication on an unreadable directory", () => {
  const writer = new FileCooldownStore(dir);
  const observed = writer.observe();
  new FileCooldownStore(dir).clear(["Flash"]);
  vi.mocked(readdirSync).mockImplementation(denied);
  writer.record("Flash", 900, 0, "model_backoff", observed);
  expect(writer.load()).toEqual({});
  vi.mocked(readdirSync).mockReset();
  writer.save({ Pro: 600 }, 0);
  expect(new FileCooldownStore(dir).load()).toEqual({ Pro: 600 });
  expect(readdirSync(records()).filter((f) => f.endsWith(".json"))).toHaveLength(1);
});

it.each(["before", "during"] as const)(
  "revalidates a deferred backoff after a failed scan %s publication",
  (when) => {
    const store = new FileCooldownStore(dir);
    const writer = new CooldownRegistry(store, () => 1_000_000);
    const publish = writer.set("Flash", 600, "model_backoff", writer.observe(), true);
    const active = [{ model: "Flash", secondsLeft: 600 }];
    expect(writer.active()).toEqual(active);
    vi.mocked(readdirSync).mockImplementation(denied);
    expect(writer.active()).toEqual([]);
    if (when === "during") publish?.();
    vi.mocked(readdirSync).mockReset();
    const peer = new FileCooldownStore(dir);
    expect(peer.load()).toEqual({});
    expect(writer.active()).toEqual(active);
    if (when === "before") publish?.();
    else store.save({}, 1_000_001);
    expect(peer.load()).toEqual({ Flash: 1_600_000 });
  },
);

it("rejects a deferred backoff if a peer cleared it during an unavailable scan", () => {
  const writer = new FileCooldownStore(dir);
  const publish = writer.record("Flash", 900, 0, "model_backoff", writer.observe(), true);
  const peer = new FileCooldownStore(dir);
  peer.clear(["Flash"]);
  vi.mocked(readdirSync).mockImplementation(denied);
  expect(writer.load()).toEqual({});
  publish?.(1);
  vi.mocked(readdirSync).mockReset();
  expect(writer.load()).toEqual({});
  writer.save({}, 2);
  expect(peer.load()).toEqual({});
  expect(readdirSync(records()).filter((file) => file.endsWith(".json"))).toEqual([]);
});

it("keeps an equal fresh backoff if a stale attempt finishes last during an outage", () => {
  const writer = new FileCooldownStore(dir);
  const peer = new FileCooldownStore(dir);
  const stale = writer.record("Flash", 900, 0, "model_backoff", writer.observe(), true);
  peer.clear(["Flash"]);
  const fresh = writer.record("Flash", 900, 0, "model_backoff", writer.observe(), true);
  vi.mocked(readdirSync).mockImplementation(denied);
  fresh?.(1);
  stale?.(2);
  expect(writer.load()).toEqual({});
  vi.mocked(readdirSync).mockReset();
  expect(peer.load()).toEqual({});
  writer.save({}, 3);
  expect(peer.load()).toEqual({ Flash: 900 });
});

it.each(["queue", "rename"])("keeps a verified backoff through an outage at %s", (phase) => {
  const writer = new FileCooldownStore(dir);
  const observed = writer.observe();
  if (phase === "queue") vi.mocked(readdirSync).mockImplementation(denied);
  else {
    const write = vi.mocked(writeFileSync).getMockImplementation()!;
    vi.mocked(writeFileSync).mockImplementationOnce((...args) => {
      write(...args);
      vi.mocked(readdirSync).mockImplementation(denied);
    });
  }
  writer.record("Flash", 900, 0, "model_backoff", observed);
  expect(writer.load()).toEqual({});
  vi.mocked(readdirSync).mockReset();
  expect(readdirSync(records())).toEqual([]);
  expect(writer.load()).toEqual({ Flash: 900 });
  writer.save({}, 1);
  expect(new FileCooldownStore(dir).load()).toEqual({ Flash: 900 });
});

it("keeps unverified observations local and does not replay them after storage recovers", () => {
  const writer = new FileCooldownStore(dir);
  vi.mocked(readdirSync).mockImplementation(denied);
  writer.record("Flash", 900, 0, "model_backoff");
  expect(writer.load()).toEqual({ Flash: 900 });
  vi.mocked(readdirSync).mockReset();
  writer.save({ Pro: 600 }, 0);
  expect(writer.load()).toEqual({ Pro: 600 });
  expect(new FileCooldownStore(dir).load()).toEqual({ Pro: 600 });
});

it.each(["pending", "deferred", "peer clear", "initial outage"])(
  "routes around a local reset during a failed marker scan (%s)",
  async (phase) => {
    const flash = "gemini-3.8-flash-high";
    const pro = "gemini-3.1-pro-low";
    const now = () => 1_000_000;
    const store = new FileCooldownStore(dir);
    const cooldowns = new CooldownRegistry(store, now);
    const peer = new FileCooldownStore(dir);
    const agy = fakeAgy({ answer: "ok" });
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      cooldowns,
      now,
      accountQuota: async () => ({ available: false, reason: "offline" }),
    });
    const run = () =>
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "auto" },
        cwd: "/repo",
        timeoutSec: 60,
      });
    try {
      if (phase === "initial outage") vi.mocked(readdirSync).mockImplementation(denied);
      const publish = cooldowns.set(flash, 600, "model_backoff", cooldowns.observe(), true);
      if (phase === "peer clear") peer.clear([flash]);
      vi.mocked(readdirSync).mockImplementation(denied);
      if (phase !== "deferred") publish?.();
      const active = [{ model: flash, secondsLeft: 600 }];
      expect(delegator.status().cooldowns).toEqual(phase === "initial outage" ? active : []);
      const during = await run();
      expect(during.model).toBe(pro);
      expect(during.attempts).toEqual([expect.stringContaining("quota cooldown, 10m left")]);
      vi.mocked(readdirSync).mockReset();
      expect(peer.load()).toEqual({});
      const survives = phase === "pending" || phase === "deferred";
      expect(delegator.status().cooldowns).toEqual(survives ? active : []);
      if (phase === "deferred") publish?.();
      else store.save({}, now());
      expect(peer.load()).toEqual(survives ? { [flash]: 1_600_000 } : {});
      const recovered = survives ? pro : flash;
      expect((await run()).model).toBe(recovered);
      expect(agy.runs.map(agy.modelOf)).toEqual([pro, recovered]);
    } finally {
      delegator.shutdown();
    }
  },
);

it("allows automatic selection after an inaccessible direct reset expires despite an uncertain estimate", async () => {
  const flash = "gemini-3.8-flash-high";
  let time = 1_000_000;
  const now = () => time;
  const cooldowns = new CooldownRegistry(new FileCooldownStore(dir), now);
  const observed = cooldowns.observe();
  const agy = fakeAgy({ answer: "ok" });
  const { delegator } = makeDelegator({
    spawn: agy.spawn,
    cooldowns,
    now,
    accountQuota: async () => ({ available: false, reason: "offline" }),
  });
  try {
    vi.mocked(readdirSync).mockImplementation(denied);
    cooldowns.set(flash, 60, "model_backoff", observed);
    cooldowns.set(flash, 600, "estimate", observed);
    time += 60_000;
    const result = await delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "auto" },
      cwd: "/repo",
      timeoutSec: 60,
    });
    expect(result.model).toBe(flash);
    expect(result.attempts).toEqual([]);
    expect(agy.runs.map(agy.modelOf)).toEqual([flash]);
  } finally {
    delegator.shutdown();
  }
});

it.each(["EACCES", "ENOENT"])(
  "never treats a failed %s marker scan as empty for cached records",
  (code) => {
    const peer = new FileCooldownStore(dir);
    peer.record("Flash", 900, 0, "model_backoff");
    expect(peer.load()).toEqual({ Flash: 900 });
    vi.mocked(rmSync).mockImplementationOnce(denied);
    new FileCooldownStore(dir).clear(["Flash"]);
    const read = vi.mocked(readdirSync).getMockImplementation()!;
    vi.mocked(readdirSync)
      .mockImplementation(() => {
        throw Object.assign(new Error("marker scan failed"), { code });
      })
      .mockImplementationOnce(read);
    expect(peer.load()).toEqual({});
  },
);

it("preserves legitimate records through a single failed directory read", () => {
  const peer = new FileCooldownStore(dir);
  peer.record("Pro", 700, 0, "model_backoff");
  vi.mocked(readdirSync).mockImplementationOnce(denied);
  expect(new FileCooldownStore(dir).load()).toEqual({ Pro: 700 });
});

it("keeps the legacy directory and canonical v2.14.2 record isolated from new markers", () => {
  const legacy = join(dir, "legacy");
  const migrated = new FileCooldownStore(dir, legacy);
  mkdirSync(records(), { recursive: true });
  mkdirSync(join(legacy, "cooldowns.d"), { recursive: true });
  const hash = createHash("sha256").update("Flash").digest("hex");
  writeFileSync(join(legacy, "cooldowns.d", hash + ".700.json"), '{"Flash":700}');
  migrated.clear(["Flash"]);
  expect(migrated.load()).toEqual({ Flash: 700 });
  expect(new FileCooldownStore(dir).load()).toEqual({});
  writeFileSync(join(records(), hash + ".900.json"), '{"Flash":900}');
  expect(migrated.load()).toEqual({ Flash: 900 });
  migrated.clear(["Flash"]);
  expect(migrated.load()).toEqual({ Flash: 700 });
  expect(readdirSync(join(legacy, "cooldowns.d"))).toEqual([hash + ".700.json"]);
});

it("keeps equal deferred records independent across flushes and intervening clears", () => {
  const writer = new FileCooldownStore(dir);
  const peer = new FileCooldownStore(dir);
  const first = writer.record("Flash", 900, 0, "model_backoff", writer.observe(), true);
  expect(writer.load()).toEqual({ Flash: 900 });
  writer.save({ Pro: 600 }, 0);
  expect(peer.load()).toEqual({ Pro: 600 });
  peer.clear(["Flash"]);
  const fresh = writer.record("Flash", 900, 0, "model_backoff", writer.observe(), true);
  first?.(1);
  expect(peer.load()).toEqual({ Pro: 600 });
  expect(writer.load()).toEqual({ Flash: 900, Pro: 600 });
  fresh?.(2);
  expect(peer.load()).toEqual({ Flash: 900, Pro: 600 });
  peer.clear(["Flash"]);
  fresh?.(3);
  expect(peer.load()).toEqual({ Pro: 600 });
});

it("does not publish expired or locally cleared deferred records", () => {
  const writer = new FileCooldownStore(dir);
  const expired = writer.record("Flash", 900, 0, "model_backoff", writer.observe(), true);
  const cleared = writer.record("Pro", 1200, 0, "model_backoff", writer.observe(), true);
  writer.clear(["Pro"]);
  cleared?.(10);
  expired?.(900);
  expect(writer.load()).toEqual({});
  expect(new FileCooldownStore(dir).load()).toEqual({});
});

it("keeps model IDs that match object keys visible before and after publication", () => {
  const store = new FileCooldownStore(dir);
  const models = ["constructor", "toString", "__proto__"];
  const publish = models.map((model) =>
    store.record(model, 900, 0, "model_backoff", store.observe(), true),
  );
  const expected = Object.fromEntries(models.map((model) => [model, 900]));
  expect(store.load()).toEqual(expected);
  for (const commit of publish) commit?.();
  expect(new FileCooldownStore(dir).load()).toEqual(expected);
  store.clear(models);
  expect(store.load()).toEqual({});
});
