import { describe, expect, it, vi } from "vitest";
import {
  decideStarvedRerun,
  retryStarvedRun,
  type WorkflowJobLike,
} from "../scripts/retry-starved-runs.mjs";

const STARVED = "The job was not acquired by Runner of type hosted even after multiple attempts";
const run = { id: 7, conclusion: "failure", run_attempt: 1, head_sha: "abc" };
const ok = (id: number, name: string): WorkflowJobLike => ({
  id,
  name,
  status: "completed",
  conclusion: "success",
});
const cancelled = (id: number, name: string): WorkflowJobLike => ({
  id,
  name,
  status: "completed",
  conclusion: "cancelled",
});
const gate: WorkflowJobLike = { id: 9, name: "test", status: "completed", conclusion: "failure" };

describe("decideStarvedRerun", () => {
  it("reruns when the only failures are a starved job and the aggregate gate", () => {
    const decision = decideStarvedRerun({
      run,
      jobs: [ok(1, "test (ubuntu-latest)"), cancelled(2, "test (macos-latest)"), gate],
      annotations: new Map([[2, [STARVED]]]),
      aggregateJobs: ["test"],
    });
    expect(decision).toMatchObject({ rerun: true, starved: ["test (macos-latest)"] });
  });

  it("leaves a real failure red even beside a starved job", () => {
    const decision = decideStarvedRerun({
      run,
      jobs: [
        { id: 1, name: "test (ubuntu-latest)", status: "completed", conclusion: "failure" },
        cancelled(2, "test (macos-latest)"),
        gate,
      ],
      annotations: new Map([[2, [STARVED]]]),
      aggregateJobs: ["test"],
    });
    expect(decision.rerun).toBe(false);
    expect(decision.reason).toContain("test (ubuntu-latest)");
  });

  it("does not treat a cancel without the runner annotation as starvation", () => {
    const decision = decideStarvedRerun({
      run,
      jobs: [cancelled(2, "test (macos-latest)"), gate],
      annotations: new Map([[2, ["The operation was canceled."]]]),
      aggregateJobs: ["test"],
    });
    expect(decision.rerun).toBe(false);
  });

  it("does not rerun an aggregate gate failure alone", () => {
    const decision = decideStarvedRerun({
      run,
      jobs: [ok(1, "test (macos-latest)"), gate],
      annotations: new Map(),
      aggregateJobs: ["test"],
    });
    expect(decision).toMatchObject({
      rerun: false,
      reason: "no job failed from runner starvation",
    });
  });

  it("stops at the attempt cap, on a superseded head and on a cancelled run", () => {
    const jobs = [cancelled(2, "stable gate (macos-latest, Node 24 then 20)")];
    const annotations = new Map([[2, [STARVED]]]);
    expect(decideStarvedRerun({ run: { ...run, run_attempt: 3 }, jobs, annotations }).rerun).toBe(
      false,
    );
    expect(decideStarvedRerun({ run, jobs, annotations, currentHeadSha: "newer" }).rerun).toBe(
      false,
    );
    expect(
      decideStarvedRerun({ run: { ...run, conclusion: "cancelled" }, jobs, annotations }).rerun,
    ).toBe(false);
    expect(decideStarvedRerun({ run, jobs, annotations, currentHeadSha: "abc" }).rerun).toBe(true);
  });
});

describe("retryStarvedRun", () => {
  it("reads jobs, annotations and the PR head, then posts one rerun", async () => {
    const calls: string[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push(`${init?.method ?? "GET"} ${path}`);
      const json = (body: unknown, status = 200) =>
        new Response(status === 201 ? null : JSON.stringify(body), { status });
      if (path.endsWith("/attempts/1/jobs")) {
        return json({ total_count: 2, jobs: [cancelled(2, "test (macos-latest)"), gate] });
      }
      if (path.endsWith("/check-runs/2/annotations")) return json([{ message: STARVED }]);
      if (path.endsWith("/pulls/5")) return json({ head: { sha: "abc" } });
      if (path.endsWith("/rerun-failed-jobs")) return json(null, 201);
      return json({ message: "unexpected" }, 404);
    });
    const lines: string[] = [];
    const decision = await retryStarvedRun({
      repo: "o/r",
      run: { ...run, pull_requests: [{ number: 5 }] },
      aggregateJobs: ["test"],
      maxAttempts: 3,
      client: { token: "t", fetchFn: fetchFn as unknown as typeof fetch, retryDelayMs: 0 },
      log: (line) => lines.push(line),
    });
    expect(decision.rerun).toBe(true);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([
      "POST /repos/o/r/actions/runs/7/rerun-failed-jobs",
    ]);
    expect(lines.join("\n")).toContain("runner never acquired");
  });
});
