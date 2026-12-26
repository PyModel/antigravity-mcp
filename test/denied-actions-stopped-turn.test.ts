import { describe, expect, it } from "vitest";
import { NotRepeatedError, type Delegation } from "../src/delegation-types.js";
import { extractInterruptedTurn, mergeFailedWrapUp } from "../src/soft-deadline.js";
import { continueWithSteers, STEERED_INTERRUPT, SteerBox } from "../src/steering.js";

const early = { action: "write_file", displayName: "Write" };
const late = { action: "run_command", displayName: "Shell" };
const first: Delegation = {
  output: "first answer",
  attempts: [],
  sessionId: "s",
  timedOut: false,
  deniedActions: [early],
  usage: {
    inputTokens: 1,
    outputTokens: 1,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 2,
  },
  numTurns: 1,
  warm: false,
  redactions: 0,
};
const stopped = (fields: object = {}) =>
  Object.assign(new Error("stopped"), {
    conversationId: "s",
    numTurns: 1,
    deniedActions: [late],
    ...fields,
  });

function steer(runTurn: () => Promise<Delegation>, start: Delegation = first) {
  const box = new SteerBox();
  box.open("r");
  box.submit("r", "look again");
  return continueWithSteers({
    runId: "r",
    box,
    signal: new AbortController().signal,
    onSteering: () => {},
    secondsLeft: () => 60,
    first: start,
    runTurn,
  });
}

describe("denied actions of a turn that did not finish", () => {
  it.each([false, true])("stay with an interrupted turn (wrapped=%s)", (wrapped) => {
    const err = wrapped ? new NotRepeatedError(stopped(), "retried") : stopped();
    expect(extractInterruptedTurn(err, {})).toMatchObject({
      ok: true,
      delegation: { deniedActions: [late] },
    });
  });

  it("join those of the work when its wrap-up turn fails", () => {
    expect(mergeFailedWrapUp(first, stopped(), "stopped").deniedActions).toEqual([early, late]);
  });

  it("join those of the run when its steering turn fails", async () => {
    const failed = () => Promise.reject(stopped());
    expect((await steer(failed)).deniedActions).toEqual([early, late]);
    await expect(
      steer(failed, { ...first, finishedReason: STEERED_INTERRUPT }),
    ).rejects.toMatchObject({ deniedActions: [early, late] });
  });

  it("join those of the run when another conversation answered the message", async () => {
    const other = async () => ({ ...first, sessionId: "other", deniedActions: [late] });
    const result = await steer(other);
    expect(result.output).toBe("first answer");
    expect(result.deniedActions).toEqual([early, late]);
  });
});
