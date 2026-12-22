import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { SteerBox, type SteerMode } from "../src/steering.js";
import { envInt } from "./property-env.js";

const RUNS = envInt("INV_RUNS", 1_000);

/**
 * Every accepted steer ends as delivered, dropped or uncertain, exactly once and in
 * order, and none is accepted after the run decided it had nothing more to deliver.
 */

const step = fc.oneof(
  {
    weight: 5,
    arbitrary: fc
      .constantFrom<SteerMode>("append", "append", "replace", "interrupt")
      .map((mode) => ({
        op: "submit" as const,
        mode,
      })),
  },
  { weight: 1, arbitrary: fc.nat(4).map((fit) => ({ op: "start" as const, fit })) },
  {
    weight: 3,
    arbitrary: fc
      .constantFrom("delivered" as const, "failed" as const, "unsent" as const)
      .map((end) => ({ op: "boundary" as const, end })),
  },
  { weight: 1, arbitrary: fc.constant({ op: "seal" as const }) },
);

describe("SteerBox", () => {
  it("accounts for every accepted steer once and refuses the rest", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 30 }), fc.boolean(), (steps, hookWorks) => {
        let clock = 0;
        let interrupts = 0;
        const box = new SteerBox(() => ++clock, false);
        box.open("r");
        box.setInterruptHook("r", () => {
          interrupts++;
          return hookWorks;
        });
        /** Model: what each accepted steer must end as. */
        const accepted: { text: string; mode: SteerMode; want: string }[] = [];
        let started = false;
        let sealed = false;
        let turn = 0;
        const pending = () => accepted.filter((a) => a.want === "pending");

        for (const s of steps) {
          if (s.op === "submit") {
            const text = `steer-${accepted.length}-${clock}`;
            const hooksBefore = interrupts;
            const out = box.submit("r", text, s.mode);
            const refuse = sealed || (s.mode === "replace" && started);
            expect(out.accepted).toBe(!refuse);
            if (!out.accepted) {
              expect(out.reason).toBeTruthy();
              expect(interrupts).toBe(hooksBefore);
              continue;
            }
            if (s.mode === "replace") for (const p of pending()) p.want = "dropped";
            accepted.push({ text, mode: s.mode, want: "pending" });
            expect(out.position).toBe(pending().length);
            expect(interrupts - hooksBefore).toBe(s.mode === "interrupt" && started ? 1 : 0);
            expect(out.interrupted === true).toBe(s.mode === "interrupt" && started && hookWorks);
          } else if (s.op === "start") {
            if (started) continue;
            const queue = pending();
            const { taken } = box.takeBeforeStart("r", () => s.fit);
            if (sealed) {
              expect(taken).toEqual([]);
              continue;
            }
            started = true;
            const n = Math.min(s.fit, queue.length);
            expect(taken.map((e) => e.text)).toEqual(queue.slice(0, n).map((q) => q.text));
            box.delivered(taken, 1);
            queue.slice(0, n).forEach((q) => (q.want = "delivered"));
            // A replacement too long to send must not reach agy as a later message.
            if (n === 0) for (const q of queue) if (q.mode === "replace") q.want = "dropped";
          } else if (s.op === "boundary") {
            if (!started) continue;
            const queue = pending();
            const batch = box.take("r");
            expect(batch.map((e) => e.text)).toEqual(queue.map((q) => q.text));
            if (batch.length === 0) {
              sealed = true;
              continue;
            }
            box.sending(batch);
            turn++;
            if (s.end === "delivered") box.delivered(batch, turn);
            else box.drop(batch, "turn failed", s.end === "failed");
            const want =
              s.end === "delivered" ? "delivered" : s.end === "failed" ? "uncertain" : "dropped";
            for (const q of queue) q.want = want;
          } else {
            box.seal("r", "the run ended");
            sealed = true;
            for (const q of pending()) q.want = "dropped";
          }
          expect((box.log("r") ?? []).map((l) => [l.text, l.status])).toEqual(
            accepted.map((a) => [a.text, a.want]),
          );
        }
        const log = box.close("r", "closed") ?? [];
        for (const q of pending()) q.want = "dropped";
        expect(log.map((l) => [l.text, l.status])).toEqual(accepted.map((a) => [a.text, a.want]));
        for (const l of log)
          if (l.status !== "delivered") expect(l.reason, "a lost steer says why").toBeTruthy();
        expect(box.submit("r", "after close").accepted).toBe(false);
      }),
      { seed: 20261221, numRuns: RUNS },
    );
  }, 30_000);
});
