// G4 P12 (a8d5b67; same family as 9d61166 D7): a state dir strictly inside a confinement root
// is carved out iff an independent segment-prefix oracle says it is inside — names such as
// "..foo" or "..." are children, not parent traversals. carveOuts(roots, stateDirs) exists at
// 4d5c379 (pre-fix) and dcb4915.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { carveOuts } from "../src/confine.js";
import { makeRng, G4_SEED } from "./zap-history-rng.js";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "g4-carve-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const segs = (p: string) => p.split("/").filter(Boolean);
const strictlyInside = (child: string, parent: string) => {
  const c = segs(child);
  const p = segs(parent);
  return c.length > p.length && p.every((s, i) => c[i] === s);
};

describe(`G4 P12 carve-out containment (seed 0x${G4_SEED.toString(16)})`, () => {
  it("carves out exactly the state dirs strictly inside a root", () => {
    const rng = makeRng(G4_SEED + 12);
    const NAMES = ["..foo", "...", "..a..", "a", ".x", "b..", "..."];
    for (let t = 0; t < 80; t++) {
      const root = path.join(base, `r${t}`);
      mkdirSync(root, { recursive: true });
      const depth = rng.int(1, 3);
      const stateRel = Array.from({ length: depth }, () => rng.pick(NAMES));
      const inside = rng.int(0, 3) !== 0;
      const state = inside
        ? path.join(root, ...stateRel)
        : path.join(base, `r${t}${rng.pick(["x", "..foo", ""])}`, "state");
      mkdirSync(state, { recursive: true });
      const got = carveOuts([root], [state]).includes(state);
      expect(got, `trial ${t}: root=${root} state=${state}`).toBe(strictlyInside(state, root));
    }
  });
});
