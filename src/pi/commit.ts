import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, parse } from "node:path";
import { promisify } from "node:util";
import { redact } from "../egress.js";
import { SAFE_DIFF, safeContentGit, safeGitEnv } from "../git-safe.js";

interface Draft {
  subject: string;
  body?: string;
}
interface Context {
  cwd: string;
  hasUI: boolean;
  isProjectTrusted(): boolean;
  ui: {
    editor(title: string, prefill?: string): Promise<string | undefined>;
    confirm(title: string, message: string, options: { signal?: AbortSignal }): Promise<boolean>;
  };
}
interface Tool {
  name: string;
  label: string;
  description: string;
  parameters: object;
  execute(
    id: string,
    args: Draft,
    signal: AbortSignal | undefined,
    update: unknown,
    ctx: Context,
  ): Promise<{ content: { type: "text"; text: string }[]; details: object }>;
}

const run = promisify(execFile);
const inProgress = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-apply",
  "rebase-merge",
  "sequencer",
];
const redirected = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

function trustedRoot(ctx: Context) {
  if (
    !ctx.hasUI ||
    !ctx.isProjectTrusted() ||
    !isAbsolute(ctx.cwd) ||
    process.env.PI_AGY_COMMIT !== "1"
  ) {
    throw new Error("An interactive trusted project and PI_AGY_COMMIT=1 are required.");
  }
  if (redirected.some((key) => process.env[key] !== undefined))
    throw new Error("Remove Git workspace overrides before committing.");
  const root = realpathSync(ctx.cwd);
  if (root === parse(root).root) throw new Error("Select a repository root.");
  return root;
}

async function snapshot(root: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const flags = await safeContentGit(root);
  if (!flags) throw new Error("Cannot inspect repository configuration.");
  async function read(...args: string[]) {
    signal?.throwIfAborted();
    try {
      const { stdout } = await run("git", [...flags!, "-c", "core.quotePath=true", ...args], {
        cwd: root,
        encoding: "utf8",
        signal,
        env: safeGitEnv(),
        timeout: 10_000,
        maxBuffer: 256 * 1024,
      });
      return stdout.replace(/\r?\n$/, "");
    } catch {
      signal?.throwIfAborted();
      throw new Error(
        "Cannot inspect Git state. Check the repository, branch, index and staged size.",
      );
    }
  }
  const top = await read("rev-parse", "--show-toplevel");
  if (realpathSync(top) !== root)
    throw new Error("Open the repository root in Pi before committing.");
  const gitDir = await read("rev-parse", "--absolute-git-dir");
  if (inProgress.some((name) => existsSync(join(gitDir, name))))
    throw new Error("Finish the active Git operation first.");
  const branch = await read("symbolic-ref", "HEAD");
  if (!branch.startsWith("refs/heads/")) throw new Error("Select a local branch.");
  const head = await read("rev-parse", "--verify", "HEAD");
  const tree = await read("write-tree");
  if (tree === (await read("rev-parse", "HEAD^{tree}"))) throw new Error("No staged changes.");
  const summary = await read(
    "diff",
    "--cached",
    ...SAFE_DIFF,
    "--no-renames",
    "--name-status",
    "--",
  );
  if (!summary || summary.length > 6000) throw new Error("Cannot preview staged changes in full.");
  return { root, gitDir, branch, head, tree, summary };
}

function previewable(text: string) {
  if (
    !text.trim() ||
    text.length > 8192 ||
    redact(text).count ||
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text)
  )
    throw new Error("Cannot preview safely. Check size, control characters and secrets.");
}

function result(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

export function registerCommit(pi: { registerTool(tool: Tool): void }) {
  if (process.env.PI_AGY_COMMIT !== "1") return;
  pi.registerTool({
    name: "project_commit",
    label: "Commit staged changes",
    description:
      "Draft an editable local commit for the staged tree on an existing branch. Requires explicit interactive approval. Git hooks and signing run as configured.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["subject"],
      properties: {
        subject: { type: "string", minLength: 1, maxLength: 200 },
        body: { type: "string", maxLength: 7600 },
      },
    },
    async execute(_id, { subject, body }, signal, _update, ctx) {
      signal?.throwIfAborted();
      const root = trustedRoot(ctx);
      if (!subject.trim() || /[\r\n]/.test(subject)) throw new Error("Supply one subject line.");
      const draft = subject + (body ? "\n\n" + body : "");
      previewable(draft);
      const before = await snapshot(root, signal);
      const summary = [
        "Repository: " + root,
        "Branch: " + before.branch,
        "HEAD: " + before.head,
        "Staged tree: " + before.tree,
        "Git will use configured hooks and signing. Hooks can change the message or staged files.",
        before.summary,
      ].join("\n");
      previewable(summary);
      signal?.throwIfAborted();
      const message = await ctx.ui.editor("Edit commit message", draft);
      if (!message?.trim()) return result("Cancelled.");
      previewable(message);
      signal?.throwIfAborted();
      if (
        !(await ctx.ui.confirm("Commit staged changes?", summary + "\n\nMessage:\n" + message, {
          signal,
        }))
      )
        return result("Cancelled.");
      if (
        trustedRoot(ctx) !== root ||
        JSON.stringify(await snapshot(root, signal)) !== JSON.stringify(before)
      )
        throw new Error("Repository changed. Review the staged changes again.");
      signal?.throwIfAborted();
      // Once the commit begins, wait for its outcome. Cancelling a hook or
      // signing process mid-flight would leave the user uncertain about HEAD.
      try {
        await run("git", ["commit", "--cleanup=verbatim", "-m", message], {
          cwd: root,
          timeout: 120_000,
          maxBuffer: 1024 * 1024,
        });
      } catch {
        throw new Error(
          "Git commit failed or timed out. Check HEAD, hooks and signing before retrying.",
        );
      }
      return result("Git committed the staged changes locally.");
    },
  });
}
