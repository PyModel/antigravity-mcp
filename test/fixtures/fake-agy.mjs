#!/usr/bin/env node
// A stand-in agy executable for the stdio end-to-end suite. It speaks only the
// surface the bridge uses: --version, --help, `models`, and print mode with a
// JSON envelope. Behaviour is chosen by a marker in the prompt so one binary
// serves every case.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const valueOf = (flag) => {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
};

if (argv[0] === "--version") {
  console.log("1.2.2");
  process.exit(0);
}
if (argv[0] === "--help") {
  console.log(
    [
      "--output-format --json-schema --mode --effort --disable-slash-commands --add-dir",
      "--agent --conversation --project --remote-agent --settings",
      "--print --print-timeout --log-file --sandbox --dangerously-skip-permissions",
      "--model -p",
    ].join("\n"),
  );
  process.exit(0);
}
if (argv[0] === "models") {
  console.log(
    [
      "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
      "gemini-3.1-pro-high\tGemini 3.1 Pro (High)",
    ].join("\n"),
  );
  process.exit(0);
}
if (argv[0] === "agents") {
  console.log("Available agents:\nresearch-agent\nreview-agent");
  process.exit(0);
}

// Simulate a real CLI flag parser: `-p --version` or `--print --version` parses
// the leading-dash token as a flag rather than a prompt value. Only `--print=<prompt>`
// passes leading-dash prompts safely.
for (const flag of ["-p", "--print"]) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && argv[idx + 1]?.startsWith("-")) {
    if (argv[idx + 1] === "--version") {
      console.log("1.2.2");
      process.exit(0);
    }
    console.error(`flag needs an argument: ${flag} (got flag ${argv[idx + 1]})`);
    process.exit(2);
  }
}

const printEq = argv.find((a) => a.startsWith("--print="));
const prompt = printEq !== undefined ? printEq.slice("--print=".length) : (valueOf("-p") ?? "");
const requested = valueOf("--conversation");
const envelope = (response, conversationId) =>
  JSON.stringify({
    conversation_id: conversationId,
    status: "SUCCESS",
    response,
    duration_seconds: 0.1,
    num_turns: 1,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 2,
    },
  });

if (prompt.includes("@@SLEEP")) {
  // Record the pid so the suite can prove this process was reaped, then ignore
  // SIGTERM the way a busy agy mid-tool-call can, so only SIGKILL stops it.
  if (process.env.FAKE_AGY_PIDS) {
    writeFileSync(path.join(process.env.FAKE_AGY_PIDS, String(process.pid)), "");
  }
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  setTimeout(() => process.exit(1), 60_000);
} else if (prompt.includes("@@HOLD")) {
  // Runs until the test releases it. A fixed time can end before a slow machine gets there.
  const release = path.join(process.env.FAKE_AGY_PIDS, "release");
  writeFileSync(path.join(process.env.FAKE_AGY_PIDS, String(process.pid)), "");
  setTimeout(() => process.exit(1), 60_000).unref();
  const poll = setInterval(() => {
    if (!existsSync(release)) return;
    clearInterval(poll);
    console.log(envelope(`held: ${prompt.slice(-60)}`, requested ?? "conv-hold-1"));
  }, 20);
} else if (prompt.includes("@@ENV:")) {
  const names = /@@ENV:([\w,]+)/.exec(prompt)[1].split(",");
  const values = Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]));
  console.log(envelope("env:" + JSON.stringify(values), requested ?? "conv-env-1"));
} else if (prompt.includes("@@TOUCH:")) {
  writeFileSync(path.resolve(/@@TOUCH:(\S+)/.exec(prompt)[1]), "touched");
  console.log(envelope("touched", requested ?? "conv-touch-1"));
} else if (prompt.includes("@@CWD")) {
  console.log(envelope(`cwd:${process.cwd()}`, requested ?? "conv-cwd-1"));
} else if (prompt.includes("@@FORK")) {
  console.log(envelope("answered from a new conversation", "forked-new"));
} else {
  console.log(envelope(`echo: ${prompt.slice(-60)}`, requested ?? "conv-e2e-1"));
}
