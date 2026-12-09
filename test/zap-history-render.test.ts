// G4 P7 (af92ee1 / A13): renderWriteSummaryLines accounts for every changed file:
//   shown file lines + "… and N more" == max(totalChanged, changedFiles.length).
// G4 P8 (af92ee1 / A5): renderDetachedRun never shows any 12+ char slice of a planted
//   credential, wherever it sits relative to the 4000-char tail boundary.
// Both functions exist at a8d5b67 (pre-fix) and dcb4915.
import { describe, expect, it } from "vitest";
import { renderDetachedRun, renderWriteSummaryLines } from "../src/render.js";
import { makeRng, G4_SEED } from "./zap-history-rng.js";

describe(`G4 P7/P8 render properties (seed 0x${G4_SEED.toString(16)})`, () => {
  it("P7: hidden changed-file count is total minus shown", () => {
    const rng = makeRng(G4_SEED + 7);
    for (let t = 0; t < 300; t++) {
      const listed = rng.int(1, 210);
      const total = rng.bool() ? listed : listed + rng.int(1, 5000);
      const maxShown = rng.int(1, 60);
      const changedFiles = Array.from({ length: listed }, (_, i) => ({
        path: `f${i}.txt`,
        status: "modified",
        beforeSha256: "a".repeat(64),
        afterSha256: "b".repeat(64),
      }));
      const lines = renderWriteSummaryLines(
        {
          changedFiles,
          totalChanged: total,
          ...(total > listed ? { truncated: true } : {}),
        } as never,
        maxShown,
      );
      const shown = lines.filter((l) => /f\d+\.txt/.test(l)).length;
      const more = lines.map((l) => /… and (\d+) more/.exec(l)).find(Boolean);
      const hidden = more ? Number(more[1]) : 0;
      expect(
        shown + hidden,
        `trial ${t}: listed=${listed} total=${total} maxShown=${maxShown} -> shown=${shown} hidden=${hidden}`,
      ).toBe(Math.max(total, listed));
    }
  });

  it("P8: a planted credential never leaks through the detached-run tail", () => {
    const rng = makeRng(G4_SEED + 8);
    const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    for (let t = 0; t < 200; t++) {
      let secret = "ghp_";
      while (secret.length < 40) secret += ALNUM[rng.int(0, ALNUM.length - 1)];
      const total = rng.int(4100, 9000);
      const at = rng.int(0, total - secret.length);
      const filler = (n: number) =>
        Array.from({ length: n }, () => rng.pick(["a", "b", " ", "\n", "z"])).join("");
      // token shapes need word boundaries, so the secret is space-delimited
      const body = `${filler(at)} ${secret} ${filler(total - at - secret.length)}`;
      const now = Date.now();
      const text = renderDetachedRun(
        {
          runId: "run_abcd",
          pid: 1,
          state: "running",
          tool: "delegate",
          lane: "read",
          priority: "normal",
          cwd: "/w",
          enqueuedAt: now,
          startedAt: now,
          partialOutput: `x${body}x`,
        } as never,
        "n0nce",
      );
      for (let k = 0; k + 12 <= secret.length; k++) {
        expect(
          text.includes(secret.slice(k, k + 12)),
          `trial ${t}: secret at ${at}/${total} leaked slice [${k},${k + 12})`,
        ).toBe(false);
      }
    }
  });
});
