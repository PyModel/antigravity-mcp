import { createHash } from "node:crypto";
import {
  readFileSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileCooldownStore } from "../src/cooldown-store.js";
import { CooldownRegistry } from "../src/quota.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    rmSync: vi.fn(fs.rmSync),
    readFileSync: vi.fn(fs.readFileSync),
    openSync: vi.fn(fs.openSync),
  };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quota-order-"));
});
afterEach(() => {
  vi.mocked(rmSync).mockReset();
  vi.mocked(openSync).mockReset();
  vi.mocked(readFileSync).mockReset();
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
  const open = vi.mocked(openSync).getMockImplementation()!;
  vi.mocked(openSync).mockImplementationOnce((...args) => {
    refresh(b, 1_000_001);
    writer.record("Flash", 1_090_001, 1_000_001, "estimate");
    expect(writer.load()).toEqual({ Flash: 1_090_001 });
    return open(...args);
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
  const markers = readdirSync(join(dir, "cooldowns.d"));
  expect(markers.length).toBeGreaterThan(0);
  expect(markers.length).toBeLessThanOrEqual(2);
  for (const name of markers)
    expect(name).toMatch(/^[a-f0-9]{64}-e-\d+-[a-f0-9]{32}(?:_[a-f0-9]{32})?$/);
  writer.set("Flash", 3600, "estimate", stalled);
  expect(other.active()).toEqual([]);
  writer.set("Flash", 3600, "model_backoff", stalled);
  expect(other.active()).toEqual([{ model: "Flash", secondsLeft: 1770 }]);
  other.clear(["Flash"]);
  expect(readdirSync(join(dir, "cooldowns.d"))).toEqual([
    expect.stringMatching(/^[a-f0-9]{64}-a-0-[a-f0-9]{32}$/),
  ]);
  expect(writer.active()).toEqual([]);
});

it.each(["staged", "published", "replaced"])(
  "preserves a fresh %s reset during the clear that its writer observed",
  (phase) => {
    const owner = new FileCooldownStore(dir);
    const peer = new FileCooldownStore(dir);
    let finishRename: (() => void) | undefined;
    const writer = new FileCooldownStore(dir, undefined, {
      rename(from, to) {
        if (phase === "staged") finishRename = () => renameSync(from, to);
        else renameSync(from, to);
      },
    });
    const open = vi.mocked(openSync).getMockImplementation()!;
    owner.record("Flash", 500, 0, "estimate");
    if (phase === "replaced") owner.record("Flash", 900, 0, "model_backoff");
    vi.mocked(openSync).mockImplementationOnce((...args) => {
      const fd = open(...args);
      writer.record("Flash", 900, 0, "model_backoff");
      return fd;
    });
    owner.clear(["Flash"]);
    if (phase === "staged") expect(finishRename).toBeDefined();
    finishRename?.();
    expect(peer.load()).toEqual({ Flash: 900 });
    owner.clear(["Flash"]);
    expect(writer.load()).toEqual({});
  },
);

it.each(["staged", "published"])(
  "honors a peer clear when its sweep cannot read the %s record",
  (phase) => {
    const owner = new FileCooldownStore(dir);
    const peer = new FileCooldownStore(dir);
    const clear = () => {
      vi.mocked(readFileSync).mockImplementationOnce(() => {
        throw Object.assign(new Error("unavailable"), { code: "EACCES" });
      });
      owner.clear(["Flash"]);
    };
    owner.clear(["Flash"]);
    const writer = new FileCooldownStore(dir, undefined, {
      rename(from, to) {
        if (phase === "staged") clear();
        renameSync(from, to);
      },
    });
    writer.record("Flash", 900, 0, "model_backoff");
    if (phase === "published") {
      expect(peer.load()).toEqual({ Flash: 900 });
      clear();
    }
    expect(new FileCooldownStore(dir).load()).toEqual({});
    expect(peer.load()).toEqual({});
    expect(writer.load()).toEqual({});
    new FileCooldownStore(dir).record("Flash", 900, 0, "model_backoff");
    expect(peer.load()).toEqual({ Flash: 900 });
  },
);

it("keeps a fresh observation when a later clear finishes between the two sweeps", () => {
  const owner = new FileCooldownStore(dir);
  const next = new FileCooldownStore(dir);
  owner.clear(["Flash"]);
  const read = vi.mocked(readFileSync).getMockImplementation()!;
  const writer = new FileCooldownStore(dir, undefined, {
    rename(from, to) {
      vi.mocked(readFileSync).mockImplementationOnce((...args) => {
        next.clear(["Flash"]);
        next.record("Flash", 900, 0, "model_backoff");
        return read(...args);
      });
      owner.clear(["Flash"]);
      renameSync(from, to);
    },
  });
  writer.record("Flash", 900, 0, "model_backoff");
  expect(new FileCooldownStore(dir).load()).toEqual({ Flash: 900 });
});

it("keeps the legacy reader's numeric fallback for both sources after a clear", () => {
  const writer = new FileCooldownStore(dir);
  writer.clear(["Flash"]);
  writer.record("Flash", 900, 0, "model_backoff");
  writer.record("Flash", 900, 0, "estimate");
  const records = join(dir, "cooldowns.d");
  // v2.14.2 first filters names, then falls back to numeric payload entries
  // when its filename parser doesn't understand a generation suffix.
  const files = readdirSync(records).filter((file) => /^[a-f0-9]{64}\.[\d.e+-]+\.json$/.test(file));
  expect(files).toHaveLength(2);
  for (const file of files) {
    const entries = Object.entries(JSON.parse(readFileSync(join(records, file), "utf8"))).filter(
      ([, value]) => Number.isFinite(value),
    );
    expect(entries).toEqual([["Flash", 900]]);
  }
  writer.clear(["Flash"], { keepModelBackoffs: true });
  const markers = readdirSync(records).filter((file) => !file.endsWith(".json"));
  expect(markers.sort()).toEqual([
    expect.stringMatching(/^[a-f0-9]{64}-a-0-[a-f0-9]{32}$/),
    expect.stringMatching(/^[a-f0-9]{64}-e-0-[a-f0-9]{32}$/),
  ]);
  expect(readdirSync(records)).toHaveLength(3);
  expect(writer.load()).toEqual({ Flash: 900 });
  writer.save({}, 900);
  expect(readdirSync(records).sort()).toEqual(markers);
});

it.each(["estimate", "model_backoff"] as const)(
  "rejects the first %s after a durable clear even if removal fails",
  (source) => {
    const writer = new FileCooldownStore(dir);
    const peer = new FileCooldownStore(dir);
    writer.record("Flash", 900, 0, source);
    expect(peer.load()).toEqual({ Flash: 900 });
    vi.mocked(rmSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("in use"), { code: "EBUSY" });
    });
    new FileCooldownStore(dir).clear(["Flash"]);
    const files = readdirSync(join(dir, "cooldowns.d"));
    expect(files).toHaveLength(2);
    const marker = files.find((file) => !file.endsWith(".json"));
    expect(marker).toMatch(/^[a-f0-9]{64}-a-0-[a-f0-9]{32}$/);
    expect(files.filter((file) => file.endsWith(".json"))).toHaveLength(1);
    expect(peer.load()).toEqual({});
    expect(new FileCooldownStore(dir).load()).toEqual({});
    writer.record("Flash", 900, 0, source);
    expect(peer.load()).toEqual({ Flash: 900 });
    writer.save({}, 900);
    expect(readdirSync(join(dir, "cooldowns.d"))).toEqual([marker]);
  },
);

it("applies the first marker before the sweep, only to matching observations", () => {
  const peer = new FileCooldownStore(dir);
  peer.record("Flash", 900, 0, "estimate");
  peer.record("Flash", 700, 0, "model_backoff");
  peer.record("Pro", 800, 0, "estimate");
  peer.record("Other", 900, 0, "estimate");
  const during: Record<string, number>[] = [];
  const open = vi.mocked(openSync).getMockImplementation()!;
  vi.mocked(openSync).mockImplementation((...args) => {
    const fd = open(...args);
    during.push(peer.load());
    return fd;
  });
  new FileCooldownStore(dir).clear(["Flash", "Pro"], { keepModelBackoffs: true, minUntilMs: 800 });
  expect(during).toEqual(Array(2).fill({ Flash: 700, Pro: 800, Other: 900 }));
});

it("keeps a genuine legacy write after the first marker readable on upgrade", () => {
  const peer = new FileCooldownStore(dir);
  peer.record("Flash", 900, 0, "estimate");
  peer.clear(["Flash"]);
  const hash = createHash("sha256").update("Flash").digest("hex");
  writeFileSync(join(dir, "cooldowns.d", hash + ".900.json"), '{"Flash":900}');
  expect(peer.load()).toEqual({ Flash: 900 });
  peer.clear(["Flash"]);
  expect(new FileCooldownStore(dir).load()).toEqual({});
});
