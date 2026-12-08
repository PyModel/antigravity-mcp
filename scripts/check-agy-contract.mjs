#!/usr/bin/env node
/**
 * Read-only live contract probe against the locally installed `agy` CLI.
 * Invokes only metadata commands (`--version`, `--help`, `models`, `usage --json`)
 * concurrently and NEVER dispatches a model turn or spends quota.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AGY = process.env.AGY_PATH || "agy";
const WANTED_FLAGS = [
  "--output-format",
  "--input-format",
  "--json-schema",
  "--mode",
  "--effort",
  "--disable-slash-commands",
  "--add-dir",
  "--agent",
  "--conversation",
  "--project",
  "--remote-agent",
  "--settings",
  "--print",
  "--print-timeout",
  "--log-file",
  "--sandbox",
  "--dangerously-skip-permissions",
];

/** Extracts numeric [major, minor, patch] even from prerelease versions (e.g. 1.5.22-rc.1). */
export function parseSemverCore(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function runAgy(args) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      AGY,
      args,
      {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err && err.code === "ENOENT") {
          reject(err);
          return;
        }
        const status = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ status, stdout: String(stdout || ""), stderr: String(stderr || "") });
      },
    );
    child.stdin?.end();
  });
}

export function verifyContract({ versionRes, helpRes, modelsRes, usageRes }) {
  const version = (versionRes.stdout || versionRes.stderr).trim().split(/\r?\n/)[0]?.trim() || "";
  const semver = parseSemverCore(version);
  assert.ok(semver, `unexpected agy --version output: "${version}"`);

  const help = helpRes.stdout || helpRes.stderr;
  const flags = new Set([...help.matchAll(/(^|\s)(--[a-z0-9-]+)/gi)].map((m) => m[2]));
  const missing = WANTED_FLAGS.filter((f) => !flags.has(f));
  assert.equal(
    missing.length,
    0,
    `agy ${version} is missing bridge-expected flags: ${missing.join(", ")}`,
  );

  assert.equal(
    modelsRes.status,
    0,
    `agy models failed (exit ${modelsRes.status}): ${modelsRes.stderr}`,
  );
  const models = modelsRes.stdout
    .split(/\r?\n/)
    .map((line) => line.split("\t").map((s) => s.trim()))
    .filter((parts) => parts.length >= 2 && parts[0] && parts[1]);
  assert.ok(models.length > 0, `agy models returned 0 tab-separated rows`);

  let usageNote = "skipped (< 1.5.22)";
  const [maj, min, pat] = semver;
  if (maj > 1 || (maj === 1 && (min > 5 || (min === 5 && pat >= 22)))) {
    let parsed;
    let parseErr;
    try {
      parsed = JSON.parse(usageRes.stdout.trim());
    } catch (err) {
      parseErr = err;
    }
    if (parseErr) {
      usageNote = `unavailable (${parseErr.message.split("\n")[0]})`;
    } else if (parsed && parsed.status === "SUCCESS") {
      const groups = parsed.command?.data?.groups;
      assert.ok(Array.isArray(groups), "agy usage --json missing command.data.groups array");
      usageNote = `${groups.length} group(s)`;
    } else {
      usageNote = `non-SUCCESS envelope (${parsed?.error || parsed?.status})`;
    }
  }

  return `Live agy contract passed: agy ${version}, ${flags.size} flags (${WANTED_FLAGS.length}/${WANTED_FLAGS.length} wanted), ${models.length} models, usage=${usageNote}`;
}

function isSameEntry(argvPath, moduleUrl) {
  const modulePath = fileURLToPath(moduleUrl);
  try {
    return realpathSync(argvPath) === realpathSync(modulePath);
  } catch {
    return path.resolve(argvPath) === path.resolve(modulePath);
  }
}

if (process.argv[1] && isSameEntry(process.argv[1], import.meta.url)) {
  let versionRes, helpRes, modelsRes, usageRes;
  try {
    [versionRes, helpRes, modelsRes, usageRes] = await Promise.all([
      runAgy(["--version"]),
      runAgy(["--help"]),
      runAgy(["models"]),
      runAgy(["usage", "--json"]),
    ]);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      console.error(`agy contract check failed: "${AGY}" not found on PATH.`);
      process.exit(1);
    }
    throw err;
  }
  console.log(verifyContract({ versionRes, helpRes, modelsRes, usageRes }));
}
