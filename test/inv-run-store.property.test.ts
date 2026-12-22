import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  FileRunStore,
  isTerminalState,
  PROCESS_BOOT_ID,
  type RunRecord,
  type RunState,
} from "../src/run-store.js";
import { envInt } from "./property-env.js";

const RUNS = envInt("INV_RUNS", 120);

/**
 * The shared run directory against a reference model of what other processes may
 * still need: a live owner's record is never changed or deleted, a dead owner's
 * record is healed exactly once, and pruning only removes what the retention
 * rules allow.
 */

const HOUR = 3_600_000;
const RETENTION_HOURS = 100;
/** Above every platform's pid limit, so no process can ever own it. */
const DEAD_PID = 99_999_999;
const LIVE_PID = process.ppid;

type Owner = "self" | "self-old-boot" | "other-live" | "other-recycled" | "other-dead";
interface Spec {
  state: RunState;
  owner: Owner;
  resumed: boolean;
  ageHours: number;
  runHours: number;
  busyDetails: boolean;
}

const spec: fc.Arbitrary<Spec> = fc.record({
  state: fc.constantFrom<RunState>(
    "queued",
    "running",
    "running",
    "paused",
    "completed",
    "failed",
    "timed_out",
    "cancelled",
    "interrupted",
  ),
  owner: fc.constantFrom<Owner>(
    "self",
    "self-old-boot",
    "other-live",
    "other-recycled",
    "other-dead",
  ),
  resumed: fc.boolean(),
  ageHours: fc.integer({ min: 0, max: 300 }),
  runHours: fc.integer({ min: 0, max: 300 }),
  busyDetails: fc.boolean(),
});

const scratch = mkdtempSync(path.join(tmpdir(), "inv-store-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let dirs = 0;

function recordFor(s: Spec, i: number, now: number): RunRecord {
  const enqueuedAt = now - s.ageHours * HOUR - i;
  const identity =
    s.owner === "self"
      ? { pid: process.pid, bootId: PROCESS_BOOT_ID }
      : s.owner === "self-old-boot"
        ? { pid: process.pid, bootId: "0000000000000000" }
        : s.owner === "other-dead"
          ? { pid: DEAD_PID, bootId: "b" }
          : {
              pid: LIVE_PID,
              bootId: "b",
              pidStart: s.owner === "other-live" ? "boot-A" : "boot-B",
            };
  return {
    runId: `run_case${i}_${String(i).padStart(8, "0")}`,
    ...identity,
    state: s.state,
    tool: "delegate",
    lane: "write",
    priority: "normal",
    cwd: "/w",
    timeoutSec: 60,
    enqueuedAt,
    sessionId: `conv-${i}`,
    idempotencyKey: `key-${i}`,
    partialOutput: `partial ${i}`,
    ...(isTerminalState(s.state)
      ? { finishedAt: Math.min(now, enqueuedAt + s.runHours * HOUR) }
      : {}),
    ...(s.resumed && isTerminalState(s.state) ? { resumedByRunId: "run_next_00000000" } : {}),
    ...(s.busyDetails && !isTerminalState(s.state)
      ? {
          steering: [
            { at: 1, text: "a", status: "pending" as const },
            { at: 2, text: "b", status: "sending" as const },
          ],
          fanout: {
            total: 2,
            completed: 1,
            answered: 1,
            legs: [
              { label: "x", state: "completed" as const },
              { label: "y", state: "running" as const },
            ],
          },
        }
      : {}),
  };
}

const ownerGone = (s: Spec) =>
  s.owner === "self-old-boot" || s.owner === "other-dead" || s.owner === "other-recycled";

describe("the shared run directory", () => {
  it("heals only dead owners, once, and prunes only what retention allows", () => {
    fc.assert(
      fc.property(
        fc.array(spec, { minLength: 1, maxLength: 14 }),
        fc.integer({ min: 1, max: 6 }),
        (specs, maxRecords) => {
          const dir = path.join(scratch, `s${dirs++}`);
          mkdirSync(path.join(dir, "checkpoints"), { recursive: true });
          const now = Date.now();
          const records = specs.map((s, i) => recordFor(s, i, now));
          const file = (r: RunRecord) => path.join(dir, `${r.runId}.json`);
          const checkpoint = (r: RunRecord) => path.join(dir, "checkpoints", `${r.runId}.json`);
          for (const r of records) {
            writeFileSync(file(r), JSON.stringify(r));
            writeFileSync(checkpoint(r), "{}");
          }
          const open = () =>
            new FileRunStore(dir, {
              retentionHours: RETENTION_HOURS,
              maxRecords,
              readProcessStart: () => "boot-A",
            });

          // Healing.
          const listed = new Map(
            open()
              .list(100)
              .map((r) => [r.runId, r]),
          );
          const afterHeal = new Map(records.map((r) => [r.runId, readFileSync(file(r), "utf8")]));
          records.forEach((r, i) => {
            const s = specs[i]!;
            const seen = listed.get(r.runId)!;
            const disk = afterHeal.get(r.runId)!;
            if (isTerminalState(s.state) || !ownerGone(s)) {
              expect(disk, `${s.owner}/${s.state} was rewritten`).toBe(JSON.stringify(r));
              expect(seen.state).toBe(s.state);
              return;
            }
            const healed = JSON.parse(disk) as RunRecord;
            expect(healed.state).toBe("interrupted");
            expect(seen.state).toBe("interrupted");
            expect(healed.finishedAt).toBeGreaterThanOrEqual(r.enqueuedAt);
            expect([healed.sessionId, healed.idempotencyKey, healed.partialOutput]).toEqual([
              r.sessionId,
              r.idempotencyKey,
              r.partialOutput,
            ]);
            expect(healed.steering?.map((x) => x.status) ?? []).toEqual(
              r.steering ? ["dropped", "uncertain"] : [],
            );
            expect(healed.fanout?.legs.map((l) => l.state) ?? []).toEqual(
              r.fanout ? ["completed", "failed"] : [],
            );
          });
          // A second reader, as another process would be, changes nothing.
          const second = open();
          second.list(100);
          for (const r of records) second.get(r.runId);
          for (const r of records)
            expect(readFileSync(file(r), "utf8")).toBe(afterHeal.get(r.runId));

          // Pruning.
          open().prune(now);
          const cutoff = now - RETENTION_HOURS * HOUR;
          let rank = 0;
          let keptCapped = 0;
          for (const { r, s } of records
            .map((r, i) => ({ r, s: specs[i]! }))
            .sort((a, b) => b.r.enqueuedAt - a.r.enqueuedAt)) {
            const kept = existsSync(file(r));
            expect(existsSync(checkpoint(r)), "a checkpoint lives as long as its record").toBe(
              kept,
            );
            const live = !isTerminalState(s.state) && !ownerGone(s);
            if (live) {
              expect(kept, `pruned a live ${s.owner}/${s.state} run`).toBe(true);
              continue;
            }
            const stamp = isTerminalState(s.state) ? r.finishedAt! : now;
            const resumable = s.state === "paused" && !s.resumed;
            if (!resumable) rank++;
            if (stamp < cutoff) expect(kept, "kept past retention").toBe(false);
            else if (resumable) expect(kept, "pruned a resumable run").toBe(true);
            else {
              expect(kept).toBe(rank <= maxRecords);
              if (kept) keptCapped++;
            }
          }
          expect(keptCapped).toBeLessThanOrEqual(maxRecords);
          rmSync(dir, { recursive: true, force: true });
        },
      ),
      { seed: 20261221, numRuns: RUNS },
    );
  }, 30_000);
});
