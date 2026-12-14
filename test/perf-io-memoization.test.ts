import { afterEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import path from "node:path";

const ioCounts = vi.hoisted(() => ({
  readFileSyncPaths: [] as string[],
  openPaths: [] as string[],
  reset() {
    this.readFileSyncPaths.length = 0;
    this.openPaths.length = 0;
  },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (typeof args[0] === "string") ioCounts.readFileSyncPaths.push(args[0]);
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      if (typeof args[0] === "string") ioCounts.openPaths.push(args[0]);
      return actual.open(...args);
    }) as typeof actual.open,
  };
});

import {
  appendFileSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { FileCooldownStore } from "../src/cooldown-store.js";
import { LogTail } from "../src/logtail.js";
import { FilePreferenceStore } from "../src/preferences.js";

const dirs: string[] = [];
function scratch(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  ioCounts.reset();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Finding 4: FilePreferenceStore stat-fingerprint memoization", () => {
  it("performs 0 reads on repeated loads when unchanged and re-reads after cross-process atomic rename", () => {
    const dir = scratch("perf-prefs-");
    const reader = new FilePreferenceStore(dir);
    const writer = new FilePreferenceStore(dir);

    writer.save({ model: "gemini-4-neon-high", effort: "high", setAt: "2026-12-14T00:00:00Z" });
    ioCounts.reset();

    expect(reader.load()).toEqual({
      model: "gemini-4-neon-high",
      effort: "high",
      setAt: "2026-12-14T00:00:00Z",
    });
    expect(ioCounts.readFileSyncPaths).toHaveLength(1);

    ioCounts.reset();
    for (let i = 0; i < 10; i++) {
      expect(reader.load()?.model).toBe("gemini-4-neon-high");
    }
    expect(ioCounts.readFileSyncPaths).toHaveLength(0);

    // Cross-process style atomic-rename write via separate instance.
    writer.save({ model: "gemini-4-carbon-high", effort: "high", setAt: "2026-12-14T00:01:00Z" });
    ioCounts.reset();

    expect(reader.load()?.model).toBe("gemini-4-carbon-high");
    expect(ioCounts.readFileSyncPaths).toHaveLength(1);

    ioCounts.reset();
    expect(reader.load()?.model).toBe("gemini-4-carbon-high");
    expect(ioCounts.readFileSyncPaths).toHaveLength(0);
  });

  it("detects removal and legacy fallback transitions after memoizing", () => {
    const current = scratch("perf-prefs-cur-");
    const legacy = scratch("perf-prefs-leg-");
    new FilePreferenceStore(legacy).save({ model: "legacy-model", setAt: "t0" });

    const reader = new FilePreferenceStore(current, legacy);
    expect(reader.load()?.model).toBe("legacy-model");
    ioCounts.reset();
    expect(reader.load()?.model).toBe("legacy-model");
    expect(ioCounts.readFileSyncPaths).toHaveLength(0);

    // Primary file appears later.
    new FilePreferenceStore(current).save({ model: "primary-model", setAt: "t1" });
    ioCounts.reset();
    expect(reader.load()?.model).toBe("primary-model");
    expect(ioCounts.readFileSyncPaths).toHaveLength(1);

    // Primary file deleted: falls back to legacy again.
    rmSync(path.join(current, "preferences.json"));
    expect(reader.load()?.model).toBe("legacy-model");
  });
});

describe("Finding 4: FileCooldownStore stat-fingerprint memoization and filename-based expiry", () => {
  it("performs 0 reads on repeated loads when unchanged and re-reads only changed files", () => {
    const dir = scratch("perf-cd-");
    const reader = new FileCooldownStore(dir);
    const writer = new FileCooldownStore(dir);

    writeFileSync(path.join(dir, "cooldowns.json"), JSON.stringify({ legacy: 4_000 }));
    writer.save({ "model-a": 5_000, "model-b": 9_000 }, 1_000);
    ioCounts.reset();

    expect(reader.load()).toEqual({ legacy: 4_000, "model-a": 5_000, "model-b": 9_000 });
    expect(ioCounts.readFileSyncPaths).toHaveLength(3);

    ioCounts.reset();
    for (let i = 0; i < 10; i++) {
      expect(reader.load()).toEqual({ legacy: 4_000, "model-a": 5_000, "model-b": 9_000 });
    }
    expect(ioCounts.readFileSyncPaths).toHaveLength(0);

    // Cross-process atomic-rename write adds one new record file.
    writer.save({ "model-c": 12_000 }, 1_000);
    ioCounts.reset();

    expect(reader.load()).toEqual({
      legacy: 4_000,
      "model-a": 5_000,
      "model-b": 9_000,
      "model-c": 12_000,
    });
    expect(ioCounts.readFileSyncPaths).toHaveLength(1);

    // Cross-process deletion of a record file is observed without reading surviving files.
    writer.clear(["model-c"]);
    ioCounts.reset();
    expect(reader.load()).toEqual({
      legacy: 4_000,
      "model-a": 5_000,
      "model-b": 9_000,
    });
    expect(ioCounts.readFileSyncPaths).toHaveLength(0);
  });

  it("parses until from cooldowns.d filename in save() and clear() without reading files", () => {
    const dir = scratch("perf-cd-suffix-");
    const store = new FileCooldownStore(dir);
    store.save({ "model-short": 5_000, "model-long": 50_000 }, 1_000);
    expect(readdirSync(path.join(dir, "cooldowns.d"))).toHaveLength(2);

    // save() expires model-short using filename suffix without reading any file.
    ioCounts.reset();
    store.save({ "model-other": 60_000 }, 10_000);
    expect(ioCounts.readFileSyncPaths).toHaveLength(0);
    expect(store.load()).toEqual({ "model-long": 50_000, "model-other": 60_000 });

    // clear() with minUntilMs filters by filename suffix without reading any file.
    store.save({ "model-burst": 20_000 }, 10_000);
    ioCounts.reset();
    store.clear(["model-burst", "model-long"], { minUntilMs: 25_000 });
    expect(ioCounts.readFileSyncPaths).toHaveLength(0);
    expect(store.load()).toEqual({ "model-burst": 20_000, "model-other": 60_000 });
  });
});

describe("Finding 5: LogTail stat-first avoids open() on idle and missing-file ticks", () => {
  it("does not call open() while waiting for creation or on unchanged idle ticks, while preserving append/truncate/rotation", async () => {
    const dir = scratch("perf-logtail-");
    const file = path.join(dir, "run.log");
    const tail = new LogTail(file);

    // Delayed creation: file does not exist yet -> 0 opens.
    ioCounts.reset();
    for (let i = 0; i < 5; i++) {
      expect(await tail.read()).toBe("");
    }
    expect(ioCounts.openPaths).toHaveLength(0);

    // File appears with initial line -> 1 open.
    writeFileSync(file, "first line\n");
    ioCounts.reset();
    expect(await tail.read()).toBe("first line\n");
    expect(ioCounts.openPaths).toHaveLength(1);

    // Idle ticks while file is unchanged -> 0 opens.
    ioCounts.reset();
    for (let i = 0; i < 10; i++) {
      expect(await tail.read()).toBe("");
    }
    expect(ioCounts.openPaths).toHaveLength(0);

    // Appended content -> 1 open, returns only appended line.
    appendFileSync(file, "second line\n");
    ioCounts.reset();
    expect(await tail.read()).toBe("second line\n");
    expect(ioCounts.openPaths).toHaveLength(1);

    // Truncated shorter in place -> resets offset and reads new content.
    writeFileSync(file, "short\n");
    ioCounts.reset();
    expect(await tail.read()).toBe("short\n");
    expect(ioCounts.openPaths).toHaveLength(1);

    // Rotated via atomic rename to a new file of identical size -> detects rotation and reads.
    const rotatedTmp = path.join(dir, "rotated.log");
    writeFileSync(rotatedTmp, "fresh\n");
    renameSync(rotatedTmp, file);
    ioCounts.reset();
    expect(await tail.read()).toBe("fresh\n");
    expect(ioCounts.openPaths).toHaveLength(1);
  });
});
