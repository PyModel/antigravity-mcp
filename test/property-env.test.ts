import { afterEach, expect, it, vi } from "vitest";
import { envInt } from "./property-env.js";

afterEach(() => vi.unstubAllEnvs());

it.each(["", " ", "0", "-3", "1.5", "abc", "Infinity", "9007199254740992"])(
  "INV_RUNS=%j falls back to the default",
  (value) => {
    vi.stubEnv("INV_RUNS", value);
    expect(envInt("INV_RUNS", 150)).toBe(150);
  },
);

it("keeps a valid count, and a negative seed when the caller allows it", () => {
  vi.stubEnv("INV_RUNS", "5000");
  vi.stubEnv("INV_SEED", "-790988114");
  expect(envInt("INV_RUNS", 150)).toBe(5000);
  expect(envInt("INV_SEED", 1, Number.MIN_SAFE_INTEGER)).toBe(-790988114);
});
