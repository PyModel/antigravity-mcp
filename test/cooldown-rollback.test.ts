import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { modelHash } from "../src/cooldown-clears.js";
import { FileCooldownStore, prepareCooldownRollback } from "../src/cooldown-store.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, rmSync: vi.fn(fs.rmSync), unlinkSync: vi.fn(fs.unlinkSync) };
});

let dir: string;
let records: string;
let store: FileCooldownStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agy-quota-rollback-"));
  records = join(dir, "cooldowns.d");
  store = new FileCooldownStore(dir);
});
afterEach(() => {
  vi.resetAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function denied(): never {
  throw Object.assign(new Error("in use"), { code: "EBUSY" });
}

// v2.14.2 reads numeric expiries without checking for matching clears.
function legacyView() {
  const entries = new Map<string, number>();
  for (const name of readdirSync(records)) {
    if (!/^[a-f0-9]{64}\.[\d.e+-]+\.json$/.test(name)) continue;
    const raw = JSON.parse(readFileSync(join(records, name), "utf8"));
    for (const [model, until] of Object.entries(raw)) {
      if (typeof until === "number" && until > (entries.get(model) ?? 0)) entries.set(model, until);
    }
  }
  return Object.fromEntries(entries);
}

function interruptedClear(model: string) {
  store.record(model, 900, 0, "model_backoff");
  vi.mocked(rmSync).mockImplementation(denied);
  store.clear([model]);
  vi.mocked(rmSync).mockReset();
  return join(
    records,
    readdirSync(records).find((name) => name.startsWith(modelHash(model) + "."))!,
  );
}

it("reconciles both generations and keeps later and unrelated records", () => {
  expect(prepareCooldownRollback(dir)).toBe(0);
  expect(existsSync(records)).toBe(false);
  store.clear(["observed"]);
  interruptedClear("observed");
  interruptedClear("first");
  const old = interruptedClear("again");
  store.record("again", 900, 0, "model_backoff");
  store.record("other", 700, 0, "estimate");
  writeFileSync(join(records, modelHash("first") + ".600.json"), '{"first":600}');
  const recovered = { first: 600, again: 900, other: 700 };
  expect(store.load()).toEqual(recovered);
  expect(legacyView()).toEqual({ ...recovered, observed: 900, first: 900 });
  expect(prepareCooldownRollback(dir)).toBe(3);
  expect(existsSync(old)).toBe(false);
  expect(legacyView()).toEqual(recovered);
  expect(store.load()).toEqual(recovered);
  expect(prepareCooldownRollback(dir)).toBe(0);
});

it("keeps the threshold and scope of a selective clear", () => {
  store.record("A", 600, 0, "estimate");
  store.record("A", 900, 0, "estimate");
  store.record("B", 900, 0, "model_backoff");
  vi.mocked(rmSync).mockImplementation(denied);
  store.clear(["A", "B"], { minUntilMs: 600, keepModelBackoffs: true });
  vi.mocked(rmSync).mockReset();
  expect(prepareCooldownRollback(dir)).toBe(1);
  expect(legacyView()).toEqual({ A: 600, B: 900 });
});

it("reports a partial cleanup and finishes safely on the next run", () => {
  interruptedClear("A");
  interruptedClear("B");
  const unlink = vi.mocked(unlinkSync).getMockImplementation()!;
  vi.mocked(unlinkSync).mockImplementationOnce(unlink).mockImplementationOnce(denied);
  expect(() => prepareCooldownRollback(dir)).toThrow();
  expect(Object.keys(legacyView())).toHaveLength(1);
  expect(prepareCooldownRollback(dir)).toBe(1);
  expect(legacyView()).toEqual({});
});

it("validates all candidates before removing any superseded record", () => {
  const valid = interruptedClear("A");
  const invalid = interruptedClear("B");
  const original = readFileSync(valid, "utf8");
  writeFileSync(invalid, '{"B":901}');

  expect(() => prepareCooldownRollback(dir)).toThrow("Inconsistent cooldown file");
  expect(readFileSync(valid, "utf8")).toBe(original);
  expect(readFileSync(invalid, "utf8")).toBe('{"B":901}');
});

it("refuses to certify a cache that changed during cleanup", () => {
  interruptedClear("A");
  const unlink = vi.mocked(unlinkSync).getMockImplementation()!;
  vi.mocked(unlinkSync).mockImplementationOnce((file) => {
    unlink(file);
    store.record("A", 900, 0, "model_backoff");
  });
  expect(() => prepareCooldownRollback(dir)).toThrow();
  expect(prepareCooldownRollback(dir)).toBe(0);
  expect(legacyView()).toEqual({ A: 900 });
});

it.each([
  '{"B":900}',
  '{"A":700}',
  '{"A":900,"B":700}',
  '{"A":900,"notes":"preserve"}',
  '{"A":900,"A:clears":"invalid"}',
  '{"A":1,"A":900}',
  "invalid",
])("refuses invalid or mismatched cache records before removal (%#)", (content) => {
  const file = interruptedClear("A");
  writeFileSync(file, content);
  expect(() => prepareCooldownRollback(dir)).toThrow();
  expect(readFileSync(file, "utf8")).toBe(content);
});

it.skipIf(process.platform === "win32")("does not follow a linked record or directory", () => {
  const file = interruptedClear("A");
  const target = join(dir, "unrelated");
  writeFileSync(target, readFileSync(file));
  unlinkSync(file);
  symlinkSync(target, file);
  expect(() => prepareCooldownRollback(dir)).toThrow();
  expect(existsSync(file)).toBe(true);
  const link = join(dir, "link");
  symlinkSync(dir, link);
  expect(() => prepareCooldownRollback(link)).toThrow();
  expect(existsSync(target)).toBe(true);
});

it("preserves a record changed in place during cleanup", () => {
  const files = [interruptedClear("A"), interruptedClear("B")];
  const unlink = vi.mocked(unlinkSync).getMockImplementation()!;
  vi.mocked(unlinkSync).mockImplementationOnce((file) => {
    unlink(file);
    writeFileSync(
      files.find((other) => other !== file)!,
      "unexpected change",
    );
  });
  expect(() => prepareCooldownRollback(dir)).toThrow();
  expect(files.filter(existsSync)).toHaveLength(1);
  expect(readFileSync(files.find(existsSync)!, "utf8")).toBe("unexpected change");
});
