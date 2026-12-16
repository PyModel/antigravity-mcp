#!/usr/bin/env node
/**
 * Replays every launcher regression case (test/launcher-regressions.test.ts) against the
 * revision before its fix and against this checkout. A case must fail before its fix and
 * pass here; the script prints the evidence as a Markdown table and exits 1 otherwise.
 *
 * Needs the full git history, including the pre-squash branch commits named below
 * (a shallow CI clone lacks them), and runs on macOS or Linux.
 *
 * Usage: node scripts/replay-launcher-regressions.mjs [--only <regex>]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HERE = "this change";

/** Every launcher bug fix, the revision just before it, and its regression case. */
export const CASES = [
  {
    id: "R01",
    fix: "1cf42e7",
    before: "b3b7d9b",
    bug: "With no version in package.json, any global antigravity-mcp ran (a stale one included).",
  },
  {
    id: "R02",
    fix: "1cf42e7",
    before: "b3b7d9b",
    bug: "The global --version probe waited forever on a binary that ignores SIGTERM.",
  },
  {
    id: "R03",
    fix: "1cf42e7",
    before: "b3b7d9b",
    bug: "After one forwarded signal, later signals (SIGTERM after SIGINT) never reached the server.",
  },
  {
    id: "R04",
    fix: "61cefbd",
    before: "1cf42e7",
    bug: "SIGHUP was not forwarded; the launcher died and orphaned the server.",
  },
  {
    id: "R05",
    fix: "a8d5b67",
    before: "4d5c379",
    bug: "Spawning npx.cmd/antigravity-mcp.cmd threw EINVAL on Windows with Node 20.12+/24.",
  },
  {
    id: "R06",
    fix: "a8d5b67",
    before: "4d5c379",
    bug: "Re-raising the server's signal threw ENOSYS on Windows (SIGHUP) and crashed the launcher.",
  },
  {
    id: "R07",
    fix: "624b06d",
    before: "a8d5b67",
    bug: "On Windows, stopping the .cmd wrapper left the node server running (no tree kill).",
  },
  {
    id: "R08",
    fix: "c0d4f9a",
    before: "7d5ac80",
    bug: "A failed server exit left no actionable message and no fault record (AG-01).",
  },
  {
    id: "R09",
    fix: "cd2ac29",
    before: "c00b8e8",
    bug: "A plugin pinned to a version npm did not serve yet could not start (installed from main before publish).",
  },
  {
    id: "R10",
    fix: "d3439d4",
    before: "6e8e462",
    bug: "The fallback ran npx with npm_config_prefer_offline forced to true (2.10.0 ETARGET).",
  },
  {
    id: "R11",
    fix: "d3439d4",
    before: "6e8e462",
    bug: "From a checkout of this package, npx ran the stale global binary instead of the pinned release.",
  },
  {
    id: "R12",
    fix: "10dfed7",
    before: "d3439d4",
    bug: "An inherited prefer-offline (env or .npmrc) outranked --prefer-online on the managed install.",
  },
  {
    id: "R13",
    fix: HERE,
    before: "927a102",
    bug: "An inherited offline=true (env or .npmrc) failed the first managed install (ENOTCACHED).",
  },
  {
    id: "R14",
    fix: "dfb43ae",
    before: "44d2ee2",
    bug: "The plugin server lived in the root .mcp.json, where ${CLAUDE_PLUGIN_ROOT} stays literal (MODULE_NOT_FOUND).",
  },
  {
    id: "R15",
    fix: "10dfed7",
    before: "d3439d4",
    bug: "A partly deleted runtime directory blocked every later start (rename onto it failed).",
  },
  {
    id: "R16",
    fix: HERE,
    before: "927a102",
    bug: "After replacing a broken runtime, Node's per-process package cache made the new install's import fail on that start.",
  },
  {
    id: "R17",
    fix: HERE,
    before: "927a102",
    bug: "Prebuilt bundle (new): a bundle whose sha256 does not match must never run and must leave a fault.",
  },
  {
    id: "R18",
    fix: HERE,
    before: "895979d",
    bug: "With core.autocrlf=true or core.eol=crlf (Windows default), Git checked out plugin-runtime/ as CRLF and PREBUILT_SHA rejected it (#161).",
  },
];

function runCase(id, subjectRoot, outFile) {
  const env = { ...process.env, CI: "1" };
  if (subjectRoot) env.AGY_LAUNCHER_SUBJECT_ROOT = subjectRoot;
  else delete env.AGY_LAUNCHER_SUBJECT_ROOT;
  spawnSync(
    process.execPath,
    [
      path.join(ROOT, "node_modules", "vitest", "vitest.mjs"),
      "run",
      "test/launcher-regressions.test.ts",
      "-t",
      `${id} `,
      "--reporter=json",
      `--outputFile=${outFile}`,
    ],
    { cwd: ROOT, env, stdio: "ignore", timeout: 300_000 },
  );
  const tests = JSON.parse(readFileSync(outFile, "utf8")).testResults.flatMap(
    (f) => f.assertionResults,
  );
  const mine = tests.filter((t) => t.title.startsWith(`${id} `));
  const failed = mine.filter((t) => t.status === "failed");
  const passed = mine.filter((t) => t.status === "passed");
  return {
    ran: passed.length + failed.length,
    passed: passed.length,
    failed: failed.length,
    // A thrown setup error (missing fixture, bad import) is not the regression failing.
    setupErrors: failed.filter((t) => !/^AssertionError\b/.test(t.failureMessages?.[0] ?? ""))
      .length,
    why: failed[0]?.failureMessages?.[0]?.split("\n")[0]?.slice(0, 110) ?? "",
  };
}

const cell = (r) =>
  r.ran === 0
    ? "did not run"
    : r.failed
      ? `${r.setupErrors ? "SETUP ERROR" : "FAIL"} ${r.failed}/${r.ran}: ${r.why.replaceAll("|", "\\|")}`
      : `PASS ${r.passed}/${r.ran}`;

function main() {
  const at = process.argv.indexOf("--only");
  const only = at === -1 ? undefined : new RegExp(process.argv[at + 1]);
  const selected = CASES.filter((x) => !only || only.test(x.id));
  if (!selected.length) {
    console.error(`--only ${process.argv[at + 1]} matches no regression case`);
    return 1;
  }
  const temp = mkdtempSync(path.join(tmpdir(), "agy-replay-"));
  const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: ROOT,
    encoding: "utf8",
  }).trim();
  const rows = [];
  let ok = true;
  try {
    const trees = new Map();
    for (const c of selected) {
      if (!trees.has(c.before)) {
        const dir = path.join(temp, c.before);
        mkdirSync(dir);
        const archive = execFileSync("git", ["archive", c.before], {
          cwd: ROOT,
          maxBuffer: 512 << 20,
        });
        execFileSync("tar", ["-x", "-C", dir], { input: archive });
        trees.set(c.before, dir);
      }
      const before = runCase(c.id, trees.get(c.before), path.join(temp, `${c.id}-before.json`));
      const after = runCase(c.id, undefined, path.join(temp, `${c.id}-head.json`));
      const good =
        before.failed > 0 && before.setupErrors === 0 && after.ran > 0 && after.failed === 0;
      ok &&= good;
      rows.push(
        `| ${c.id} | ${c.fix} | ${c.before} | ${c.bug} | ${cell(before)} | ${cell(after)} | ${good ? "yes" : "NO"} |`,
      );
      console.error(`${c.id}: before ${cell(before)}; HEAD ${cell(after)}`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  console.log(
    `Replayed against HEAD ${head} (working tree) with node ${process.version} on ${process.platform}.\n`,
  );
  console.log("| Case | Fix | Pre-fix revision | Bug | Pre-fix result | HEAD result | Proven |");
  console.log("| --- | --- | --- | --- | --- | --- | --- |");
  for (const row of rows) console.log(row);
  return ok ? 0 : 1;
}

process.exit(main());
