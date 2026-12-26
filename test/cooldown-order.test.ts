import { mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileCooldownStore } from "../src/cooldown-store.js";
import { CooldownRegistry } from "../src/quota.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quota-order-"));
});
afterEach(() => {
  vi.mocked(writeFileSync).mockReset();
  rmSync(dir, { recursive: true, force: true });
});

it("keeps the later clear when overlapping refreshes publish out of threshold order", () => {
  let writable = false;
  const writer = new FileCooldownStore(dir, undefined, {
    rename: (from, to) => {
      if (!writable) throw new Error("busy");
      renameSync(from, to);
    },
  });
  const a = new FileCooldownStore(dir);
  const b = new FileCooldownStore(dir);
  const refresh = (store: FileCooldownStore, now: number) =>
    store.clear(["Flash"], { minUntilMs: now + 60_000, keepModelBackoffs: true }, now);
  const write = vi.mocked(writeFileSync).getMockImplementation()!;
  vi.mocked(writeFileSync).mockImplementationOnce((...args) => {
    refresh(b, 1_000_001);
    writer.record("Flash", 1_090_001, 1_000_001, "estimate");
    expect(writer.load()).toEqual({ Flash: 1_090_001 });
    write(...args);
  });
  refresh(a, 1_000_000);
  refresh(b, 1_060_002);
  writable = true;
  writer.save({}, 1_060_003);
  expect(new FileCooldownStore(dir).load()).toEqual({});
});

it("compacts superseded refreshes without losing a stalled writer's clear", () => {
  let time = 1_000_000;
  const now = () => time;
  const writer = new CooldownRegistry(new FileCooldownStore(dir), now);
  const other = new CooldownRegistry(new FileCooldownStore(dir), now);
  const stalled = writer.observe();
  for (let step = 0; step < 30; step++) {
    other.clear(["Flash"], { keepModelBackoffs: true, minUntilMs: time + 60_000 });
    time += 61_000;
  }
  expect(readdirSync(join(dir, "cooldown-clears.d")).length).toBeLessThanOrEqual(2);
  writer.set("Flash", 3600, "estimate", stalled);
  expect(other.active()).toEqual([]);
  writer.set("Flash", 3600, "model_backoff", stalled);
  expect(other.active()).toEqual([{ model: "Flash", secondsLeft: 1770 }]);
  other.clear(["Flash"]);
  expect(readdirSync(join(dir, "cooldown-clears.d"))).toHaveLength(1);
  expect(writer.active()).toEqual([]);
});
