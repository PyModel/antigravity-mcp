// G4 P4 (9d61166 / D5, builds on a8d5b67): safeBackupRelPath output, joined under the
// backup "files" dir, always stays inside it (POSIX and win32 join semantics).
// safeBackupRelPath is exported at a8d5b67 (pre-fix) and dcb4915; it takes a path API since 261b790.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { safeBackupRelPath } from "../src/write-tracker.js";
import { makeRng, G4_SEED } from "./zap-history-rng.js";

const SEGS = ["a", "b", "..", "..", ".", "..foo", "...", "C:", "d:", "x y", "_up_"];
const HEADS = ["", "", "/", "//", "\\\\", "C:/", "c:\\", "../", "..\\", "\\"];

describe(`G4 P4 backup path containment (seed 0x${G4_SEED.toString(16)})`, () => {
  it("joins every sanitized rel path strictly under <dir>/files", () => {
    const rng = makeRng(G4_SEED + 4);
    for (let i = 0; i < 500; i++) {
      const sep = rng.pick(["/", "\\"]);
      const parts = Array.from({ length: rng.int(1, 6) }, () => rng.pick(SEGS));
      const rel = rng.pick(HEADS) + parts.join(sep);
      for (const api of [path.posix, path.win32]) {
        // Since 261b790 the sanitizer takes the path API its result is joined with.
        const safe = safeBackupRelPath(rel, api);
        const base =
          api === path.posix ? "/cache/backups/run_x/files" : "D:\\cache\\backups\\run_x\\files";
        const joined = api.join(base, safe);
        const r = api.relative(base, joined);
        const inside =
          r === "" || (r !== ".." && !r.startsWith(`..${api.sep}`) && !api.isAbsolute(r));
        expect(
          inside,
          `case ${i} (${api === path.posix ? "posix" : "win32"}): ${JSON.stringify(rel)} -> ${JSON.stringify(safe)} -> ${joined}`,
        ).toBe(true);
      }
    }
  });
});
