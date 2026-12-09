// Unit tests for the Claude Code mod's pure braille spinner and blue shimmer engine.
import { describe, expect, it } from "vitest";
import {
  ANIM_STEP_MS,
  BASE_RGB,
  DOT_RGB,
  ORBIT_FRAMES,
  PEAK_RGB,
  SHIMMER_BASE_COLOR,
  SHIMMER_GAMMA,
  SHIMMER_PEAK_COLOR,
  SHIMMER_RADIUS,
  SPINNER_COLOR,
  animStep,
  brailleFrame,
  shimmerCenter,
  shimmerColorAt,
  shimmerLineNodes,
  shimmerNodes,
  shimmerRuns,
  spinnerNode,
} from "../hooks/ui/shimmer.js";

describe("mod braille spinner & blue shimmer", () => {
  it("matches the configured 7-dot vertical orbit frames and RGB palette", () => {
    expect(ORBIT_FRAMES).toEqual(["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"]);
    expect(BASE_RGB).toEqual([104, 109, 118]);
    expect(PEAK_RGB).toEqual([194, 220, 255]);
    expect(DOT_RGB).toEqual([207, 212, 220]);
    expect(SHIMMER_BASE_COLOR).toBe("#686d76");
    expect(SHIMMER_PEAK_COLOR).toBe("#c2dcff");
    expect(SPINNER_COLOR).toBe("#cfd4dc");
    expect(SHIMMER_RADIUS).toBe(2.8);
    expect(SHIMMER_GAMMA).toBe(1.6);
  });

  it("advances braille orbit frames cleanly every ANIM_STEP_MS and clamps invalid timestamps", () => {
    const seq = Array.from({ length: ORBIT_FRAMES.length + 2 }, (_, i) =>
      brailleFrame(i * ANIM_STEP_MS),
    );
    expect(seq).toEqual([...ORBIT_FRAMES, ORBIT_FRAMES[0], ORBIT_FRAMES[1]]);
    expect(animStep(-100)).toBe(0);
    expect(animStep(Number.NaN)).toBe(0);
    expect(brailleFrame(Number.POSITIVE_INFINITY)).toBe(ORBIT_FRAMES[0]);
  });

  it("interpolates RGB with radius=2.8 and gamma=1.6 between base slate and peak ice-blue", () => {
    expect(shimmerColorAt(5, 5)).toBe("#c2dcff");
    expect(shimmerColorAt(5 + 2.8, 5)).toBe("#686d76");
    expect(shimmerColorAt(5 - 4, 5)).toBe("#686d76");

    // Exact match to Python reference: t = (1 - 1.0 / 2.8) ** 1.6
    const t = (1 - 1 / 2.8) ** 1.6;
    const expected = `#${Math.trunc(104 + 90 * t)
      .toString(16)
      .padStart(2, "0")}${Math.trunc(109 + 111 * t)
      .toString(16)
      .padStart(2, "0")}${Math.trunc(118 + 137 * t)
      .toString(16)
      .padStart(2, "0")}`;
    expect(shimmerColorAt(6, 5)).toBe(expected);
    expect(shimmerColorAt(4, 5)).toBe(expected);
  });

  it("sweeps shimmerCenter across spanCols + 6 starting from -3 and wrapping cleanly", () => {
    expect(shimmerCenter(0, 16)).toBe(-3);
    const mid = shimmerCenter(10 * ANIM_STEP_MS, 16);
    expect(mid).toBeGreaterThan(-3);
    expect(mid).toBeLessThan(19);
  });

  it("preserves text, coalesces identical colors and spaces, and keeps grapheme clusters intact", () => {
    const text = "Running command";
    const runs0 = shimmerRuns(text, 0);
    expect(runs0.map((r) => r.text).join("")).toBe(text);
    // At step 0, center=-3 -> all chars are >= 3 cols away -> coalesced into one base run.
    expect(runs0).toEqual([{ text, color: "#686d76" }]);

    // Mid-sweep: wave highlights a contiguous cluster of chars brighter than base.
    const runsMid = shimmerRuns(text, 8 * ANIM_STEP_MS);
    expect(runsMid.map((r) => r.text).join("")).toBe(text);
    expect(runsMid.length).toBeGreaterThan(1);
    expect(runsMid.some((r) => r.color !== "#686d76")).toBe(true);
    for (let i = 1; i < runsMid.length; i += 1) {
      expect(runsMid[i]?.color).not.toBe(runsMid[i - 1]?.color);
    }

    // Trailing padding spaces stay attached to the preceding run (never per-space nodes).
    const padded = shimmerRuns("running    ", 12 * ANIM_STEP_MS);
    expect(padded.map((r) => r.text).join("")).toBe("running    ");
    expect(padded.filter((r) => r.text === " ")).toEqual([]);

    // Surrogate-pair emoji and wide CJK stay intact without splitting code units.
    const wide = "🚀测试 run";
    const wideRuns = shimmerRuns(wide, 6 * ANIM_STEP_MS);
    expect(wideRuns.map((r) => r.text).join("")).toBe(wide);
    expect(wideRuns[0]?.text.startsWith("🚀")).toBe(true);
    for (const run of wideRuns) {
      expect(run.text).not.toMatch(
        /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
      );
    }
  });

  it("builds spinner and multi-segment shimmerLineNodes preserving static theme items", () => {
    const Text = (props: Record<string, unknown>) => ({ type: "Text", props });
    const sp = spinnerNode(Text, 4 * ANIM_STEP_MS);
    expect(sp).toEqual({
      type: "Text",
      props: { color: "#cfd4dc", children: ["⡿ "] },
    });

    const boldNodes = shimmerNodes(Text, "AGY", 5 * ANIM_STEP_MS, { bold: true });
    expect(boldNodes.every((n) => n.props.bold === true)).toBe(true);
    expect(boldNodes.map((n) => (n.props.children as string[])[0]).join("")).toBe("AGY");

    const line = shimmerLineNodes(
      Text,
      [
        { text: "AGY", bold: true, shimmer: true },
        { text: " " },
        { text: "1 running", shimmer: true },
        { text: " | ", dimColor: true },
        { text: "1 needs a look", color: "error" },
      ],
      8 * ANIM_STEP_MS,
      { spinner: " " },
    );
    expect(line[0]).toEqual({
      type: "Text",
      props: { color: "#cfd4dc", children: [`${brailleFrame(8 * ANIM_STEP_MS)} `] },
    });
    const joined = line.map((n) => (n.props.children as string[])[0]).join("");
    expect(joined).toBe(`${brailleFrame(8 * ANIM_STEP_MS)} AGY 1 running | 1 needs a look`);
    const errNode = line.find((n) => (n.props.children as string[])[0] === "1 needs a look");
    expect(errNode?.props.color).toBe("error");
    const shimmered = line.filter(
      (n) =>
        typeof n.props.color === "string" &&
        /^#[0-9a-f]{6}$/.test(n.props.color) &&
        n.props.color !== "#cfd4dc",
    );
    expect(shimmered.length).toBeGreaterThan(0);
  });
});
