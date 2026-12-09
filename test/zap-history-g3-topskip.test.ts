import path from "node:path";
import { describe, expect, it } from "vitest";
import { isTopLevelSkip } from "../src/worktree.js";

/**
 * G3 prototype (d5b4207, src/worktree.ts — IN-FLIGHT file), seed 0x5a4150c8.
 * Oracle: a listed entry is a top-level skip iff its path relative to the
 * repository root is exactly one segment named in TOP_SKIP, whatever separator
 * or trailing slash git used for the root.
 */
const SEED = 0x5a4150c8;

function makeRng(seed = SEED) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!,
    bool: () => next() < 0.5,
  };
}

const TOP_SKIP = ["node_modules", ".venv", "venv", "__pycache__", ".next", "dist"];
const OTHER = ["src", "lib", "node_modules2", "distro", "build"];

describe("G3 top-level skip normalisation", () => {
  it.each(["win32", "posix"] as const)(
    "P-G3-TOPSKIP (d5b4207): %s roots in any spelling match exactly one-segment TOP_SKIP entries",
    (flavour) => {
      const api = path[flavour];
      const rng = makeRng(SEED + (flavour === "win32" ? 0 : 1));
      for (let i = 0; i < 300; i++) {
        const segs = Array.from({ length: rng.int(1, 3) }, () =>
          rng.pick(["repo", "work", "a b", "x"]),
        );
        const sep = flavour === "win32" ? rng.pick(["/", "\\"]) : "/";
        const head = flavour === "win32" ? rng.pick(["C:", "D:"]) : "";
        const root = head + sep + segs.join(sep) + (rng.bool() ? sep : "");
        const nested = rng.int(0, 3) === 0;
        const name = rng.bool() ? rng.pick(TOP_SKIP) : rng.pick(OTHER);
        const rel = (nested ? `pkg/${name}` : name) + (rng.bool() ? "/" : "");
        const want = !nested && TOP_SKIP.includes(name);
        expect({ root, rel, skip: isTopLevelSkip(root, rel, api) }).toEqual({
          root,
          rel,
          skip: want,
        });
      }
    },
  );
});
