import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

export const MAX_STDERR_BYTES = 1024 * 1024;
export const MAX_STDERR_TAIL_CHARS = 256 * 1024;
export const STDERR_FLUSH_TIMEOUT_MS = 5_000;

export const ALLOWED_LANE_DIALS = new Set([
  "model",
  "effort",
  "project",
  "newProject",
  "agent",
  "remoteAgent",
  "sandbox",
  "slashCommands",
  "readOnly",
  "dangerouslySkipPermissions",
  "printTimeout",
  "timeout",
]);

/** Apply fleet-lane dials from an explicit allowlist without overriding CLI flags. */
export function applyLaneDials(opts, dials, flagged) {
  if (!dials || typeof dials !== "object") return;
  for (const [field, value] of Object.entries(dials)) {
    if (!ALLOWED_LANE_DIALS.has(field)) continue;
    if (flagged.has(field)) continue;
    if (field === "agent" && flagged.has("readOnly")) continue;
    if (field === "sandbox" && flagged.has("readOnly")) continue;
    if (
      field === "project" &&
      (flagged.has("newProject") || flagged.has("resumeLast") || flagged.has("conversation"))
    ) {
      continue;
    }
    if (
      field === "newProject" &&
      (flagged.has("project") || flagged.has("resumeLast") || flagged.has("conversation"))
    ) {
      continue;
    }
    opts[field] = value;
  }
}

/**
 * Maximum brief size in bytes. Windows `CreateProcessW` caps the full command
 * line at 32,767 UTF-16 code units, so leave headroom under 32 KiB on win32.
 */
export function maxBriefBytesFor(platform = process.platform) {
  return platform === "win32" ? 30 * 1024 : 120 * 1024;
}

export function briefTooLargeMessage(bytes, maxBytes, platform = process.platform) {
  const capHint =
    platform === "win32"
      ? "~32KB on Windows (CreateProcess limit)"
      : "~128KB on Linux (MAX_ARG_STRLEN)";
  return (
    `brief is ${Math.ceil(bytes / 1024)}KB (limit ${Math.floor(maxBytes / 1024)}KB); ` +
    `agy passes the prompt as a CLI argument, which the OS caps (${capHint}). ` +
    "Trim it, or have agy read large context from the workspace instead of inlining it."
  );
}

/** Read a brief from `--brief <file>` or stdin without buffering past `maxBytes`. */
export async function readBriefBounded(
  opts,
  { maxBytes, platform = process.platform, stdin = process.stdin, fail },
) {
  if (opts.brief) {
    if (!existsSync(opts.brief)) fail(`brief file not found: ${opts.brief}`);
    const st = statSync(opts.brief);
    if (st.isFile() && st.size > maxBytes) {
      fail(briefTooLargeMessage(st.size, maxBytes, platform));
    }
    const fd = openSync(opts.brief, "r");
    const chunks = [];
    let total = 0;
    try {
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
      while (true) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n === 0) break;
        total += n;
        if (total > maxBytes) {
          fail(briefTooLargeMessage(total, maxBytes, platform));
        }
        chunks.push(Buffer.from(buf.subarray(0, n)));
      }
    } finally {
      closeSync(fd);
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }

  if (stdin.isTTY) {
    fail("no --brief given and stdin is a TTY; pass --brief <file> or pipe the brief on stdin");
  }
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of stdin) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        if (typeof stdin.destroy === "function") stdin.destroy();
        fail(briefTooLargeMessage(total, maxBytes, platform));
      }
      chunks.push(buf);
    }
  } catch {
    return "";
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export function parseVersionLine(out) {
  const firstLine =
    out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || "";
  const match = firstLine.match(/^(?:agy\s+)?v?(\d+\.\d+(?:\.\d+)*(?:-[^\s]+)?)$/i);
  return match ? match[1] : null;
}

export function parseChangelogVersion(out) {
  const firstLine =
    out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || "";
  const match = firstLine.match(/^([^:\s]+):/);
  return match ? match[1] : firstLine || null;
}

const PROJECT_ID_PATTERNS = [
  /project: created project "[^"]*" \(id=([0-9a-f-]+)\)/i,
  /Conversation using project ID: ([0-9a-f-]+)/i,
  /Backend project ID updated dynamically to: ([0-9a-f-]+)/i,
];

const CONVERSATION_ID_PATTERNS = [
  /Print mode: conversation=([0-9a-f-]+)/i,
  /Created conversation ([0-9a-f-]+)/i,
];

/** Scan log lines chronologically so later dynamic updates win over earlier IDs. */
export function parseIdsFromLogText(text) {
  let projectId = null;
  let conversationId = null;
  for (const line of text.split(/\r?\n/)) {
    for (const pattern of PROJECT_ID_PATTERNS) {
      const match = pattern.exec(line);
      if (match) projectId = match[1];
    }
    for (const pattern of CONVERSATION_ID_PATTERNS) {
      const match = pattern.exec(line);
      if (match) conversationId = match[1];
    }
  }
  return { projectId, conversationId };
}

function envelopeShape(value) {
  if (!value || typeof value !== "object") return null;
  const result = value.event === "result" ? value.result : value;
  return result && typeof result.status === "string" ? result : null;
}

/**
 * Parse a CLI result envelope from raw stdout: supports clean JSON, NDJSON
 * trailing lines, and pretty-printed JSON preceded or followed by diagnostics.
 */
export function parseTerminalEnvelope(stdout) {
  try {
    const value = envelopeShape(JSON.parse(stdout));
    if (value) return value;
  } catch {
    /* A CLI startup diagnostic may precede the envelope. */
  }
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const value = envelopeShape(JSON.parse(trimmed));
      if (value) return value;
    } catch {
      /* Skip non-JSON diagnostic lines. */
    }
  }
  // Multi-line pretty-printed JSON after leading (or before trailing) diagnostics.
  const openOffsets = [];
  const closeOffsets = [];
  let pos = 0;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{")) {
      openOffsets.push(pos + line.indexOf("{"));
    }
    if (trimmed.endsWith("}")) {
      closeOffsets.push(pos + line.lastIndexOf("}"));
    }
    pos += line.length + 1;
  }
  const recentCloses = closeOffsets.slice(-8).reverse();
  const recentOpens = openOffsets.slice(-32).reverse();
  for (const endIdx of recentCloses) {
    for (const startIdx of recentOpens) {
      if (startIdx >= endIdx) continue;
      try {
        const value = envelopeShape(JSON.parse(stdout.slice(startIdx, endIdx + 1)));
        if (value) return value;
      } catch {
        /* Try an earlier opening brace. */
      }
    }
  }
  return null;
}

const PRINT_TIMEOUT_TEXT_RE = /\bprint timeout after\b/i;

/** Every parseable `AGY_ERROR:` diagnostic on stderr. */
function agyErrors(stderr) {
  const found = [];
  for (const line of stderr.split(/\r?\n/)) {
    const diagnostic = line.trimStart();
    if (!diagnostic.startsWith("AGY_ERROR:")) continue;
    try {
      const value = JSON.parse(diagnostic.slice("AGY_ERROR:".length));
      if (value && typeof value === "object" && !Array.isArray(value)) found.push(value);
    } catch {
      /* Skip malformed diagnostic lines. */
    }
  }
  return found;
}

/** "own" for agy's own print deadline, "bare" for an unexplained deadline, else "other". */
function deadlineKind(diagnostic) {
  const reason = typeof diagnostic.reason === "string" ? diagnostic.reason.trim() : "";
  const shortError = diagnostic.short_error ?? diagnostic.shortError ?? "";
  if (reason.toLowerCase() === "print_timeout") return "own";
  const deadline = diagnostic.status === "DEADLINE_EXCEEDED" || Number(diagnostic.code) === 4;
  const generic = diagnostic.status === undefined && diagnostic.code === undefined;
  if ((deadline || generic) && PRINT_TIMEOUT_TEXT_RE.test(shortError)) return "own";
  return deadline && !reason && !shortError ? "bare" : "other";
}

/**
 * Why agy ended the turn. The envelope's own `finished_reason` is final. Without one,
 * its error text or stderr can show that `--print-timeout` fired, unless agy names another error:
 * that error is then the cause, and the run must be reported as failed.
 */
export function finishedReasonOf(envelope, stderr) {
  if (typeof envelope?.finished_reason === "string") return envelope.finished_reason;
  const envError = typeof envelope?.error === "string" ? envelope.error.trim() : "";
  if (envError && !PRINT_TIMEOUT_TEXT_RE.test(envError)) return null;
  const otherErrorLine = stderr
    .split(/\r?\n/)
    .some((line) => /^\s*error:/i.test(line) && !PRINT_TIMEOUT_TEXT_RE.test(line));
  const kinds = agyErrors(stderr).map(deadlineKind);
  if (otherErrorLine || kinds.includes("other")) return null;
  const reported =
    envError || kinds.includes("own") || /^\[agy\] print timeout after\b/im.test(stderr);
  return reported ? "print_timeout" : null;
}

/**
 * Byte-capped stderr file writer with backpressure pause/resume and reliable
 * flush so large stderr floods cannot exhaust disk/memory or truncate at exit.
 */
export function createStderrCapture(
  stream,
  {
    maxBytes = MAX_STDERR_BYTES,
    maxTailChars = MAX_STDERR_TAIL_CHARS,
    childStderr,
    mirrorStream,
  } = {},
) {
  const decoder = new StringDecoder("utf8");
  let bytesWritten = 0;
  let truncated = false;
  let streamBroken = false;
  let tailEnded = false;
  let tailBuf = "";

  stream.on("error", () => {
    streamBroken = true;
    childStderr?.resume();
  });

  const writeWithBackpressure = (data) => {
    const ok = stream.write(data);
    if (!ok && childStderr && !streamBroken) {
      childStderr.pause();
      stream.once("drain", () => {
        if (!streamBroken) childStderr.resume();
      });
    }
  };

  return {
    write(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      mirrorStream?.write(buf);
      tailBuf += decoder.write(buf);
      if (tailBuf.length > maxTailChars * 1.25) {
        tailBuf = tailBuf.slice(-maxTailChars);
      }
      if (streamBroken || truncated) return;
      const room = maxBytes - bytesWritten;
      if (buf.length <= room) {
        bytesWritten += buf.length;
        writeWithBackpressure(buf);
      } else {
        if (room > 0) {
          bytesWritten += room;
          writeWithBackpressure(buf.subarray(0, room));
        }
        truncated = true;
        writeWithBackpressure(`\n[relay: stderr truncated after ${maxBytes} bytes]\n`);
      }
    },
    tail() {
      if (!tailEnded) {
        tailEnded = true;
        tailBuf += decoder.end();
      }
      return tailBuf;
    },
    endAndFlush(timeoutMs = STDERR_FLUSH_TIMEOUT_MS) {
      return new Promise((resolve) => {
        if (stream.writableFinished || stream.destroyed || streamBroken) {
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        timer.unref();
        stream.once("finish", finish);
        stream.once("close", finish);
        stream.once("error", finish);
        if (!stream.writableEnded) stream.end();
      });
    },
  };
}
