// Queued steers folded into turn 1: the longest sendable prefix is taken, a
// queued `mode: "replace"` is never skipped in favour of later appends, and an
// unsendable replacement is dropped instead of leaking into the next turn.
import { describe, expect, it } from "vitest";
import { assertPromptIsSendable, MAX_PROMPT_BYTES } from "../src/runner-args.js";
import {
  composeQueuedPrompt,
  foldQueuedSteersForStart,
  SteerBox,
  type SteerMode,
  type SteerRecord,
} from "../src/steering.js";

const filler = (tag: string, chars: number) => `${tag}:${"x".repeat(chars)}`;

interface Queued {
  text: string;
  mode: SteerMode;
}

function fold(
  runId: string,
  box: SteerBox,
  prompt: string,
  transformReplacement?: (raw: string) => string,
): {
  prompt: string;
  commit: () => void;
  rollback: (reason: string) => void;
  logs: SteerRecord[][];
} {
  const logs: SteerRecord[][] = [];
  const res = foldQueuedSteersForStart({
    runId,
    box,
    prompt,
    allowLeadingDash: true,
    ...(transformReplacement ? { transformReplacement } : {}),
    onSteering: (log) => logs.push(log),
  });
  return { ...res, logs };
}

/** Independent oracle: the largest prefix whose composed prompt passes the argv checks. */
function largestSendablePrefix(
  prompt: string,
  entries: readonly Queued[],
  transform?: (raw: string) => string,
): number {
  let best = 0;
  for (let k = 1; k <= entries.length; k++) {
    try {
      assertPromptIsSendable(composeQueuedPrompt(prompt, entries.slice(0, k), transform), {
        allowLeadingDash: true,
      });
      best = k;
    } catch {
      break;
    }
  }
  return best;
}

const appendsOf = (count: number): Queued[] =>
  Array.from({ length: count }, (_, i) => ({ text: filler(`steer-${i}`, 4_000), mode: "append" }));

describe("queued steer folding before turn 1", () => {
  it("takes the longest sendable prefix and leaves the rest for the next turn", () => {
    const box = new SteerBox(() => 1_000, false);
    box.open("run_prefix");
    const entries = appendsOf(40);
    for (const e of entries) expect(box.submit("run_prefix", e.text).accepted).toBe(true);

    const expected = largestSendablePrefix("BASE PROMPT", entries);
    expect(expected).toBeGreaterThan(0);
    expect(expected).toBeLessThan(entries.length);

    const { prompt, commit } = fold("run_prefix", box, "BASE PROMPT");
    expect(prompt).toBe(composeQueuedPrompt("BASE PROMPT", entries.slice(0, expected)));
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(MAX_PROMPT_BYTES);

    expect(box.log("run_prefix")?.filter((r) => r.status === "sending")).toHaveLength(expected);
    commit();
    const log = box.log("run_prefix") ?? [];
    const delivered = log.filter((r) => r.status === "delivered");
    expect(delivered).toHaveLength(expected);
    expect(delivered.every((r) => r.afterTurn === 0)).toBe(true);
    expect(log.filter((r) => r.status === "pending")).toHaveLength(entries.length - expected);

    // The leftovers stay queued for the turn boundary.
    expect(box.take("run_prefix")).toHaveLength(entries.length - expected);
  });

  it("marks the folded batch dropped when turn 1 never starts", () => {
    const box = new SteerBox(() => 1_000, false);
    box.open("run_rollback");
    box.submit("run_rollback", "first");
    box.submit("run_rollback", "second");

    const { prompt, rollback } = fold("run_rollback", box, "BASE");
    expect(prompt).toContain("first");
    expect(prompt).toContain("second");

    rollback("turn 1 never started");
    const log = box.log("run_rollback") ?? [];
    expect(log).toHaveLength(2);
    expect(log.every((r) => r.status === "dropped")).toBe(true);
    expect(log[0]?.reason).toContain("turn 1 never started");
    expect(box.take("run_rollback")).toHaveLength(0);
  });

  it("applies a queued replacement even when the appends after it do not fit", () => {
    const box = new SteerBox(() => 1_000, false);
    box.open("run_replace");
    expect(box.submit("run_replace", "ORIGINAL PROMPT", "replace").accepted).toBe(true);
    const entries: Queued[] = [{ text: "ORIGINAL PROMPT", mode: "replace" }, ...appendsOf(40)];
    for (const e of entries.slice(1)) expect(box.submit("run_replace", e.text).accepted).toBe(true);

    const expected = largestSendablePrefix("BASE PROMPT", entries);
    expect(expected).toBeGreaterThanOrEqual(1);

    const { prompt, commit } = fold("run_replace", box, "BASE PROMPT");
    expect(prompt).toBe(composeQueuedPrompt("BASE PROMPT", entries.slice(0, expected)));
    expect(prompt.startsWith("ORIGINAL PROMPT")).toBe(true);
    expect(prompt).not.toContain("BASE PROMPT");

    expect(box.log("run_replace")?.filter((r) => r.status === "sending")).toHaveLength(expected);
    commit();
    const log = box.log("run_replace") ?? [];
    expect(log.filter((r) => r.status === "delivered")).toHaveLength(expected);
    expect(log.filter((r) => r.status === "pending")).toHaveLength(entries.length - expected);
  });

  it("drops an unsendable replacement instead of leaking it into the next turn", () => {
    const box = new SteerBox(() => 1_000, false);
    box.open("run_unfit");
    expect(box.submit("run_unfit", "REPLACEMENT", "replace").accepted).toBe(true);

    const { prompt, logs } = fold("run_unfit", box, "BASE PROMPT", (raw) => filler(raw, 200_000));
    expect(prompt).toBe("BASE PROMPT");
    expect(logs.length).toBeGreaterThan(0);

    const log = box.log("run_unfit") ?? [];
    expect(log).toHaveLength(1);
    expect(log[0]?.status).toBe("dropped");
    expect(log[0]?.reason).toContain("exceeded sendable prompt limits");
    expect(box.take("run_unfit")).toHaveLength(0);
  });
});
