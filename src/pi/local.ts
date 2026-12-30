import { declaration, projectGraph } from "./graph.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  openSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import fsPromises, { readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { redact } from "../egress.js";
import {
  SAFE_DIFF,
  NO_SUBMODULE_GIT,
  safeContentGit,
  safeGitEnv,
  withGitEnv,
} from "../git-safe.js";
import { configDir } from "../preferences.js";

interface Context {
  cwd: string;
  hasUI: boolean;
  ui: {
    confirm(title: string, message: string, options: { signal?: AbortSignal }): Promise<boolean>;
  };
}
interface Request {
  action: string;
  query?: string;
  file?: string;
  key?: string;
  text?: string;
  phase?: string;
  files?: string[];
}

type Task = (params: Request, ctx: Context, signal?: AbortSignal) => Promise<string>;
interface Tool {
  name: string;
  label: string;
  description: string;
  parameters: object;
  execute(
    id: string,
    params: Request,
    signal: AbortSignal | undefined,
    update: unknown,
    ctx: Context,
  ): Promise<{ content: { type: "text"; text: string }[]; details: object }>;
}

const run = promisify(execFile);
async function git(cwd: string, args: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const env = safeGitEnv();
  for (const key of Object.keys(env)) {
    if (
      /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|SHALLOW_FILE|GRAFT_FILE|REPLACE_REF_BASE|QUARANTINE_PATH|CONFIG|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i.test(
        key,
      )
    )
      delete env[key];
  }
  const flags = await withGitEnv(env, () => safeContentGit(cwd));
  if (!flags) throw new Error("Cannot inspect repository configuration.");
  const { stdout } = await run("git", [...flags, ...args], {
    cwd,
    signal,
    encoding: "utf8",
    env,
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

const historyCommands = new Map([
  ["branch", ["branch", "--show-current"]],
  ["status", ["status", "--porcelain=v1", "--branch", NO_SUBMODULE_GIT, "--", "."]],
  ["log", ["log", "-20", "--no-show-signature", "--format=%h %s", "--", "."]],
  ["diff", ["diff", ...SAFE_DIFF, "--", "."]],
  ["staged", ["diff", "--cached", ...SAFE_DIFF, "--", "."]],
  ["changes", ["diff", ...SAFE_DIFF, "--unified=0", "--", "."]],
  ["staged_changes", ["diff", "--cached", ...SAFE_DIFF, "--unified=0", "--", "."]],
]);

async function history({ action }: Request, { cwd }: Context, signal?: AbortSignal) {
  const args = historyCommands.get(action);
  if (!args) throw new Error("Unknown history action.");
  const out = await git(cwd, args, signal);
  // Even with zero context, Git appends a nearby source line to hunk headers.
  if (action === "changes" || action === "staged_changes")
    return (
      out.replace(/^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@).*$/gm, "$1").trimEnd() || "No changes."
    );
  return out.trimEnd() || (action === "branch" ? "Detached HEAD" : "No changes.");
}

function digest(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

// Only workspace-relative regular files. Never follow a link in a parent directory.
async function workspaceFile(root: string, file: string) {
  if (
    !file ||
    path.isAbsolute(file) ||
    file
      .split(/[\\/]/)
      .some((part) => !part || part === ".." || part === "." || part.toLowerCase() === ".git")
  )
    return;
  const full = path.join(root, file);
  if ((await realpath(full).catch(() => undefined)) !== full) return;
  // Darwin's O_NOFOLLOW_ANY rejects symlinks in every component at open.
  // Linux exposes the actual open file through procfs, even if a parent moved.
  const noLinks = process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW;
  const handle = await fsPromises
    .open(full, constants.O_RDONLY | constants.O_NONBLOCK | noLinks)
    .catch(() => undefined);
  if (!handle) return;
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > 512 * 1024 || st.nlink !== 1) return;
    if (process.platform === "linux") {
      if ((await readlink("/proc/self/fd/" + handle.fd).catch(() => undefined)) !== full) return;
    } else if (process.platform !== "darwin") {
      const final = await realpath(full).catch(() => undefined);
      if (final !== full) return;
      const info = lstatSync(final, { throwIfNoEntry: false });
      if (!info || info.ino !== st.ino || info.dev !== st.dev) return;
    }
    const buffer = Buffer.alloc(st.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === st.size) return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const phases = ["idea", "draft", "review", "accepted", "resolved"];
interface Note {
  key: string;
  text: string;
  phase: string;
  updated: string;
  files: Record<string, string>;
}

function readNotes(store: string): Note[] {
  const info = lstatSync(store, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isFile() || info.size > 2 * 1024 * 1024 || info.nlink !== 1)
    throw new Error("Invalid notes file.");
  const rows = JSON.parse(readFileSync(store, "utf8"));
  if (
    !Array.isArray(rows) ||
    rows.length > 128 ||
    !rows.every(
      (row) =>
        row &&
        typeof row.key === "string" &&
        typeof row.text === "string" &&
        phases.includes(row.phase) &&
        typeof row.updated === "string" &&
        row.files &&
        typeof row.files === "object" &&
        Object.keys(row.files).length <= 20,
    )
  )
    throw new Error("Invalid notes file.");
  return rows;
}

function persist(store: string, expected: Note[], rows: Note[]) {
  const content = JSON.stringify(rows);
  if (rows.length > 128 || Buffer.byteLength(content) > 2 * 1024 * 1024)
    throw new Error("Notes limit exceeded.");
  mkdirSync(path.dirname(store), { recursive: true, mode: 0o700 });
  // The exclusive lock is also the replacement file. Never remove a lock
  // held by another writer, even if it looks stale during a slow write.
  const lock = store + ".lock";
  let fd;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        "Notes busy. Retry after the current write. If a writer crashed, verify all writers stopped before removing the workspace .json.lock file in pi-notes.",
      );
    throw error;
  }
  try {
    try {
      if (JSON.stringify(expected) !== JSON.stringify(readNotes(store)))
        throw new Error("Notes changed. Retry.");
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(lock, store);
  } catch (error) {
    unlinkSync(lock);
    throw error;
  }
}

async function notes(
  { action, key, text, phase, files, query }: Request,
  ctx: Context,
  signal?: AbortSignal,
) {
  const root = realpathSync(ctx.cwd);
  const base = configDir();
  if (!path.isAbsolute(base)) throw new Error("Use an absolute configuration directory.");
  const folder = path.join(base, "pi-notes");
  if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error("Invalid notes folder.");
  const store = path.join(folder, digest(root) + ".json");
  const rows = readNotes(store);
  if (action === "health") return `${rows.length}/128 notes for this workspace. Local storage.`;
  const matches = rows.filter(
    (row) =>
      (!key || row.key === key) &&
      (!phase || phase === row.phase) &&
      (!query ||
        [row.key, row.text, ...Object.keys(row.files)].some((v) =>
          v.toLowerCase().includes(query.toLowerCase()),
        )),
  );
  if (action === "search")
    return JSON.stringify(
      matches.map(({ files, ...row }) => ({ ...row, files: Object.keys(files) })),
      null,
      2,
    );
  if (action === "drift") {
    const report = [];
    for (const row of matches) {
      const changes = [];
      for (const [file, hash] of Object.entries(row.files)) {
        signal?.throwIfAborted();
        const data = await workspaceFile(root, file);
        if (!data) changes.push({ file, state: "missing or unreadable" });
        else if (digest(data) !== hash) changes.push({ file, state: "changed" });
      }
      report.push({ key: row.key, checked: Object.keys(row.files).length, changes });
    }
    return JSON.stringify(report, null, 2);
  }
  if (
    !ctx.hasUI ||
    !key?.trim() ||
    key.length > 100 ||
    /[\x00-\x1f\x7f]/.test(key) ||
    redact(key).count
  )
    throw new Error("Use a non-secret key and an interactive session.");
  const old = rows.find((row) => row.key === key);
  const next = rows.filter((row) => row !== old);
  if (action === "save") {
    if (
      !text?.trim() ||
      text.length > 8192 ||
      redact(text).count ||
      !phases.includes(phase ?? "idea")
    )
      throw new Error("Use non-secret text and a valid phase.");
    const tracked: Record<string, string> = Object.create(null);
    if (files && (!Array.isArray(files) || files.length > 20))
      throw new Error("Invalid file list.");
    for (const file of files ?? []) {
      const data = await workspaceFile(root, file);
      if (!data || redact(file).count)
        throw new Error("Expected a regular workspace file up to 512 KiB.");
      tracked[file] = digest(data);
    }
    next.unshift({
      key,
      text,
      phase: phase ?? "idea",
      updated: new Date().toISOString(),
      files: tracked,
    });
  } else if (action !== "remove" || !old) throw new Error("No matching action or note.");
  // Exclude the generated timestamp from the approval. A modern MCP client
  // repeats this request with the answer, so the same edit must have a stable preview.
  const preview = action === "remove" ? old : { ...next[0], updated: undefined };
  if (
    !(await ctx.ui.confirm(
      `${action === "remove" ? "Delete" : old ? "Replace" : "Save"} project note?`,
      redact(
        JSON.stringify({
          workspace: root,
          note: preview,
          previous: action === "save" ? old : undefined,
        }),
      ).text,
      { signal },
    ))
  )
    return "Cancelled.";
  signal?.throwIfAborted();
  persist(store, rows, next);
  return action === "remove" ? "Removed." : "Saved.";
}

// A bounded lexical scan. Treat locations as candidates, including calls in comments.
const sourceFile =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|c|cc|cpp|h|hpp|rb|swift|kt|cs|php|vue|svelte)$/i;
async function symbols(
  { action, query = "", file = "" }: Request,
  { cwd }: Context,
  signal?: AbortSignal,
) {
  const root = realpathSync(cwd);
  const listing = await git(
    root,
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."],
    signal,
  );
  const listed = listing.split("\0").filter(Boolean);
  if (["dependencies", "dependents", "affected", "outline"].includes(action)) {
    return projectGraph(
      action,
      file,
      listed.filter((name) => sourceFile.test(name)),
      (name) => workspaceFile(root, name),
      signal,
    );
  }
  const files = listed.filter((name) => name.startsWith(file));
  if (action === "files")
    return files.filter((name) => name.includes(query)).join("\n") || "No files.";
  const sources = files.filter((name) => sourceFile.test(name));
  if (action === "status")
    return `${files.length} files, ${sources.length} source candidates. Live scan, no persistent index.`;
  if (!query.trim() || query.length > 128) throw new Error("Specify a symbol.");
  const matches: string[] = [];
  let scanned = 0,
    bytes = 0,
    skipped = 0;
  for (const name of sources) {
    signal?.throwIfAborted();
    if (scanned + skipped >= 1000 || bytes >= 8 * 1024 * 1024 || matches.length >= 100) break;
    const data = await workspaceFile(root, name);
    if (!data || data.includes(0)) {
      skipped++;
      continue;
    }
    scanned++;
    bytes += data.length;
    const lines = data.toString().split("\n");
    let enclosing = "";
    let start = -1;
    for (const [i, line] of lines.entries()) {
      const symbol = declaration.exec(line)?.[1];
      if (symbol) {
        enclosing = symbol;
        start = i;
      }
      const at = `${name}:${i + 1}`;
      if (action === "search" && symbol?.toLowerCase().includes(query.toLowerCase()))
        matches.push(`${at} ${line}`);
      if (action === "source" && symbol === query)
        matches.push(`${at}\n${lines.slice(i, i + 30).join("\n")}`);
      if (action === "impact" && line.includes(query)) matches.push(`${at} ${line}`);
      if (
        action === "callers" ||
        (action === "callees" && enclosing === query && i - start <= 100)
      ) {
        for (const match of line.matchAll(/(?<![\w$])([\w$]+)\s*\(/g)) {
          const called = match[1]!;
          if (
            called === symbol ||
            ["if", "while", "for", "switch", "catch", "return"].includes(called)
          )
            continue;
          if (action === "callers" && called !== query) continue;
          matches.push(`${at} ${enclosing || "(module)"} -> ${called}`);
          if (matches.length >= 100) break;
        }
      }
      if (matches.length >= 100) break;
    }
  }
  const partial = scanned + skipped < sources.length || matches.length >= 100;
  return [
    `Lexical candidates. Scanned ${scanned}/${sources.length} source files. Skipped ${skipped}.`,
    ...matches,
    partial ? "Partial results. Narrow with file." : "",
  ].join("\n");
}

export function registerLocal(pi: { registerTool(tool: Tool): void }) {
  function add(
    name: string,
    label: string,
    description: string,
    actions: string[],
    properties: object,
    task: Task,
  ) {
    pi.registerTool({
      name,
      label,
      description,
      parameters: {
        type: "object",
        properties: { action: { type: "string", enum: actions }, ...properties },
        required: ["action"],
        additionalProperties: false,
      },
      async execute(_id, params, signal, _update, ctx) {
        signal?.throwIfAborted();
        if (!actions.includes(params.action)) throw new Error("Invalid project action.");
        let result;
        try {
          result = await task(params, ctx, signal);
        } catch (error) {
          signal?.throwIfAborted();
          if (!(error instanceof Error)) throw error;
          if (error.constructor === Error && !("code" in error)) throw error;
          throw new Error("Project tool failed. Check workspace, Git and local storage.");
        }
        signal?.throwIfAborted();
        const clean = redact(result).text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
        const text = clean.length > 24000 ? clean.slice(0, 24000) + "\n[truncated]" : clean;
        return { content: [{ type: "text", text }], details: {} };
      },
    });
  }
  const query = { type: "string", maxLength: 128 };
  add(
    "project_notes",
    "Project notes",
    "Search or check local notes. Save replaces a key and snapshots optional files for drift. Save and remove require user confirmation.",
    ["search", "health", "save", "remove", "drift"],
    {
      key: { type: "string", maxLength: 100 },
      text: { type: "string", maxLength: 8192 },
      phase: { type: "string", enum: phases },
      files: { type: "array", items: { type: "string" }, maxItems: 20 },
      query,
    },
    notes,
  );
  add(
    "project_history",
    "Project history",
    "Read Git branch, status, recent log, unstaged diff or staged diff. Use changes or staged_changes for zero-context patches with file names and line numbers.",
    [...historyCommands.keys()],
    {},
    history,
  );
  add(
    "project_symbols",
    "Project symbols",
    "Use exact file for outline, dependencies, dependents or affected (transitive reverse imports). Live lexical JS, TS and Python imports. For symbol search, source, callers, callees and text impact supply query and optional file prefix.",
    [
      "search",
      "source",
      "callers",
      "callees",
      "impact",
      "files",
      "status",
      "dependencies",
      "dependents",
      "affected",
      "outline",
    ],
    { query, file: { type: "string", maxLength: 1024 } },
    symbols,
  );
}
