#!/usr/bin/env node
/**
 * Reruns the failed jobs of a workflow run when its only failures are hosted
 * runners that never picked the job up ("not acquired by Runner"), which
 * happens on plans with few macOS runners when releases and bot PRs queue many
 * jobs at once. Any other failure, a cancelled run, a superseded head or the
 * attempt cap leaves the run red for a person to read.
 *
 * Usage (from the ci-retry workflow): node scripts/retry-starved-runs.mjs
 *   env: GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_EVENT_PATH,
 *        AGGREGATE_JOBS (comma list of jobs that only report other jobs' results),
 *        MAX_ATTEMPTS (default 3: the first run plus two reruns)
 */
import { readFileSync } from "node:fs";
import { isMain } from "./is-main.mjs";
import { githubRequest } from "./release-contributors-github.mjs";

/** GitHub's annotation on a hosted job that no runner accepted. */
export const STARVED_PATTERN = /not acquired by Runner/i;

const PASSING = new Set(["success", "skipped", "neutral"]);

/**
 * Decides whether a completed run failed only from runner starvation.
 * Pure: every GitHub read is done by the caller.
 */
export function decideStarvedRerun({
  run,
  jobs,
  annotations,
  aggregateJobs = [],
  maxAttempts = 3,
  currentHeadSha,
}) {
  if (run?.conclusion !== "failure") {
    return { rerun: false, reason: `run concluded ${run?.conclusion ?? "unknown"}` };
  }
  const attempt = Number(run.run_attempt) || 1;
  if (attempt >= maxAttempts) {
    return { rerun: false, reason: `attempt ${attempt} reached the cap of ${maxAttempts}` };
  }
  if (currentHeadSha && currentHeadSha !== run.head_sha) {
    return { rerun: false, reason: "a newer commit superseded this run" };
  }
  const aggregates = new Set(aggregateJobs);
  const starved = [];
  for (const job of jobs) {
    if (job.status !== "completed") {
      return { rerun: false, reason: `job "${job.name}" is still ${job.status}` };
    }
    if (PASSING.has(job.conclusion)) continue;
    if (aggregates.has(job.name)) continue;
    const messages = annotations.get(job.id) ?? [];
    if (job.conclusion === "cancelled" && messages.some((m) => STARVED_PATTERN.test(m))) {
      starved.push(job.name);
      continue;
    }
    return { rerun: false, reason: `job "${job.name}" ${job.conclusion} for another reason` };
  }
  if (starved.length === 0) {
    return { rerun: false, reason: "no job failed from runner starvation" };
  }
  return { rerun: true, reason: `runner never acquired: ${starved.join(", ")}`, starved };
}

async function listJobs(repo, run, client) {
  const jobs = [];
  for (let page = 1; page <= 10; page++) {
    const res = await githubRequest(
      client,
      "GET",
      `/repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
    );
    jobs.push(...(res?.jobs ?? []));
    if (jobs.length >= (res?.total_count ?? 0) || (res?.jobs ?? []).length === 0) return jobs;
  }
  throw new Error(`run ${run.id} lists more jobs than this script reads`);
}

async function currentHead(repo, run, client) {
  const pr = run.pull_requests?.[0];
  if (pr?.number) {
    const live = await githubRequest(client, "GET", `/repos/${repo}/pulls/${pr.number}`);
    return live?.head?.sha;
  }
  if (run.event === "push" && run.head_repository?.full_name === repo) {
    const branch = await githubRequest(
      client,
      "GET",
      `/repos/${repo}/branches/${encodeURIComponent(run.head_branch)}`,
    );
    return branch?.commit?.sha;
  }
  return undefined;
}

export async function retryStarvedRun({ repo, run, aggregateJobs, maxAttempts, client, log }) {
  const jobs = await listJobs(repo, run, client);
  const annotations = new Map();
  for (const job of jobs) {
    if (job.conclusion !== "cancelled" || aggregateJobs.includes(job.name)) continue;
    const notes = await githubRequest(
      client,
      "GET",
      `/repos/${repo}/check-runs/${job.id}/annotations`,
    );
    annotations.set(
      job.id,
      (notes ?? []).map((n) => String(n?.message ?? "")),
    );
  }
  const currentHeadSha = await currentHead(repo, run, client);
  const decision = decideStarvedRerun({
    run,
    jobs,
    annotations,
    aggregateJobs,
    maxAttempts,
    currentHeadSha,
  });
  log(`run ${run.id} attempt ${run.run_attempt}: ${decision.reason}`);
  if (decision.rerun) {
    await githubRequest(
      client,
      "POST",
      `/repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`,
      {},
    );
    log(`run ${run.id}: requested a rerun of its failed jobs`);
  }
  return decision;
}

if (isMain(import.meta.url)) {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!repo || !token || !eventPath) {
    console.error("GITHUB_REPOSITORY, GITHUB_TOKEN and GITHUB_EVENT_PATH are required");
    process.exit(2);
  }
  const run = JSON.parse(readFileSync(eventPath, "utf8")).workflow_run;
  const aggregateJobs = (process.env.AGGREGATE_JOBS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const maxAttempts = Number(process.env.MAX_ATTEMPTS) || 3;
  retryStarvedRun({
    repo,
    run,
    aggregateJobs,
    maxAttempts,
    client: { token },
    log: (line) => console.log(line),
  }).catch((err) => {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
