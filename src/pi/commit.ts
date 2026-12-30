import { execFile } from "node:child_process";
import { constants, existsSync, realpathSync } from "node:fs";
import { mkdir, copyFile, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { redact } from "../egress.js";
import {
  type GitConfigEntry,
  listGitConfig,
  SAFE_DIFF,
  safeContentGit,
  safeGitEnv,
  withGitEnv,
} from "../git-safe.js";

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

async function snapshot(root: string, signal?: AbortSignal, approvedTree?: string) {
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
  const commonDir = await read("rev-parse", "--path-format=absolute", "--git-common-dir");
  const objectFormat = await read("rev-parse", "--show-object-format");
  if (objectFormat !== "sha1" && objectFormat !== "sha256")
    throw new Error("Unsupported Git object format.");
  const perWorktree =
    (await read("config", "--bool", "--default=false", "extensions.worktreeConfig")) === "true";
  const hooks = await read("rev-parse", "--path-format=absolute", "--git-path", "hooks");
  await read("check-ref-format", branch);
  // Older Git always acquires index.lock for write-tree. While publishing hook
  // edits we already own that lock, so compare the live index without writing.
  if (approvedTree)
    await read(
      "diff-index",
      "--cached",
      "--quiet",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      approvedTree,
      "--",
    );
  const tree = approvedTree ?? (await read("write-tree"));
  if (tree === (await read("rev-parse", "HEAD^{tree}"))) throw new Error("No staged changes.");
  const summary = await read(
    "diff",
    head,
    tree,
    ...SAFE_DIFF,
    "--no-renames",
    "--name-status",
    "--",
  );
  if (!summary || summary.length > 6000) throw new Error("Cannot preview staged changes in full.");
  return { root, gitDir, commonDir, objectFormat, perWorktree, hooks, branch, head, tree, summary };
}

type Approved = Awaited<ReturnType<typeof snapshot>>;

// Give hooks their own refs and repository-local staging rules. A symbolic
// ref such as origin/HEAD must retain its target, not just the current commit.
async function copyRepositoryState(before: Approved, dir: string) {
  const { root, gitDir, commonDir } = before;
  const { stdout } = await run(
    "git",
    ["for-each-ref", "--format=%(objectname) %(refname) %(symref)"],
    {
      cwd: root,
      encoding: "buffer",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      env: safeGitEnv(),
    },
  );
  const refs = stdout.toString();
  if (!Buffer.from(refs).equals(stdout)) throw new Error("Cannot copy Git ref names safely.");
  await mkdir(join(dir, "refs"));
  const packed = [];
  for (const row of refs.split("\n")) {
    if (!row) continue;
    const [oid, ref, target] = row.split(" ");
    if (!ref?.startsWith("refs/") || ref.includes("..") || ref.includes("\\"))
      throw new Error("Invalid Git ref.");
    if (target) {
      const path = join(dir, ref);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "ref: " + target + "\n", { flag: "wx" });
    } else packed.push(oid + " " + ref + "\n");
  }
  await writeFile(join(dir, "packed-refs"), packed.join(""));
  await writeFile(join(dir, "HEAD"), "ref: " + before.branch + "\n");

  await mkdir(join(dir, "info"));
  for (const name of ["exclude", "attributes", "sparse-checkout"]) {
    const source = join(name === "sparse-checkout" ? gitDir : commonDir, "info", name);
    if (existsSync(source)) await copyFile(source, join(dir, "info", name));
  }
}

function settings(entries: GitConfigEntry[]) {
  const values = new Map<string, (string | undefined)[]>();
  for (const { key, value } of entries) {
    // The private repository supplies these explicitly and expands its own includes.
    if (
      /^(include(if\..+)?\.path|core\.(hooksPath|repositoryformatversion)|extensions\.(objectformat|worktreeconfig))$/i.test(
        key,
      )
    )
      continue;
    if (!values.has(key)) values.set(key, []);
    values.get(key)!.push(value);
  }
  return values;
}

// An exact includeIf.gitdir condition stops matching in the private directory.
// Reference the files selected by Git instead of copying values or credentials.
// Reject ambiguous ordering or private-only rules before running hooks or signing.
async function preserveIncludes(before: Approved, env: NodeJS.ProcessEnv, config: string) {
  const { root } = before;
  const live = await listGitConfig(root);
  if (!Array.isArray(live)) throw new Error("Cannot read repository settings.");
  if (!live.some(({ key }) => key.startsWith("includeif."))) return;
  const expected = settings(live);
  const files = (entries: GitConfigEntry[]) =>
    new Set(
      entries.flatMap(({ origin }) =>
        origin?.startsWith("file:") ? [resolve(root, origin.slice(5))] : [],
      ),
    );
  const sources = files(live);
  for (;;) {
    const local = await withGitEnv(env, () => listGitConfig(root));
    if (!Array.isArray(local)) throw new Error("Cannot read private settings.");
    if (isDeepStrictEqual(settings(local), expected)) return;
    const present = files(local);
    const missing = [...sources].find((file) => !present.has(file));
    if (!missing) throw new Error("Cannot preserve conditional Git settings.");
    sources.delete(missing);
    await run("git", ["config", "--file", config, "--add", "include.path", missing], {
      cwd: root,
      env,
      timeout: 10_000,
    });
  }
}

// A private copy of the approved branch and index let ordinary Git run hooks and signing
// without consulting or replacing the user's live index. Publish only to the
// named branch, with Git checking the expected parent under its own ref lock.
async function commitApproved(before: Approved, message: string) {
  const { root, gitDir, commonDir, head, branch, tree } = before;
  const dir = await mkdtemp(join(gitDir, "pi-approved-"));
  const index = join(gitDir, "index");
  const lock = index + ".lock";
  let locked = false;
  const options = { cwd: root, timeout: 120_000, maxBuffer: 1024 * 1024 };
  const env = {
    ...process.env,
    GIT_DIR: dir,
    GIT_WORK_TREE: root,
    GIT_INDEX_FILE: join(dir, "index"),
    GIT_OBJECT_DIRECTORY: join(commonDir, "objects"),
  };
  async function isolated(...args: string[]) {
    const { stdout } = await run("git", args, { ...options, env });
    return stdout.trimEnd();
  }
  try {
    await copyRepositoryState(before, dir);
    // Git reads repository extensions before it expands config includes.
    await writeFile(
      join(dir, "config"),
      `[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectFormat = ${before.objectFormat}\n\tworktreeConfig = ${before.perWorktree}\n`,
    );
    await isolated(
      "config",
      "--file",
      join(dir, "config"),
      "include.path",
      join(commonDir, "config"),
    );
    if (before.perWorktree && existsSync(join(gitDir, "config.worktree")))
      await isolated(
        "config",
        "--file",
        join(dir, "config.worktree"),
        "include.path",
        join(gitDir, "config.worktree"),
      );
    await isolated("config", "--file", join(dir, "config"), "core.hooksPath", before.hooks);
    await preserveIncludes(before, env, join(dir, "config"));
    if (
      (await isolated("rev-parse", "--path-format=absolute", "--git-path", "hooks")) !==
      before.hooks
    )
      throw new Error("Git hooks changed.");
    // A tree alone loses skip-worktree flags. Find the backing file for this
    // exact copy, even if another client has since replaced the live index.
    await copyFile(index, env.GIT_INDEX_FILE);
    const shared = await run("git", ["rev-parse", "--shared-index-path"], {
      ...options,
      env: { ...safeGitEnv(), GIT_INDEX_FILE: env.GIT_INDEX_FILE },
    });
    if (shared.stdout.trim()) {
      const name = basename(shared.stdout.trimEnd());
      if (!/^sharedindex\.[\da-f]+$/.test(name)) throw new Error("Unexpected shared index.");
      await copyFile(join(gitDir, name), join(dir, name));
    }
    if ((await isolated("rev-parse", "HEAD")) !== head || (await isolated("write-tree")) !== tree)
      throw new Error("Repository changed.");
    // Only the live repository has all the reflogs and worktrees needed for GC.
    await isolated(
      "-c",
      "gc.auto=0",
      "-c",
      "maintenance.auto=false",
      "commit",
      "--cleanup=verbatim",
      "-m",
      message,
    );
    const revision = await isolated("rev-parse", "--verify", "HEAD");
    if ((await isolated("rev-parse", "HEAD^")) !== head)
      throw new Error("Unexpected commit parent.");
    // A hook can edit the private index. Publish that index only if the live
    // staged tree still matches the one the user saw. Preserve later staging.
    const changed = (await isolated("rev-parse", "HEAD^{tree}")) !== tree;
    if (changed) {
      // Hooks can re-enable a split index whose backing file will disappear.
      await isolated("-c", "core.splitIndex=false", "update-index", "--no-split-index");
      await copyFile(env.GIT_INDEX_FILE, lock, constants.COPYFILE_EXCL);
      locked = true;
    }
    const state = await snapshot(root, undefined, changed ? tree : undefined);
    if (
      state.branch !== branch ||
      state.gitDir !== gitDir ||
      state.head !== head ||
      state.commonDir !== commonDir
    )
      throw new Error("Repository changed.");
    await run(
      "git",
      [
        "update-ref",
        "--no-deref",
        "-m",
        "commit: " + message.split("\n")[0],
        branch,
        revision,
        head,
      ],
      options,
    );
    if (locked) {
      await rename(lock, index);
      locked = false;
    }
  } finally {
    if (locked) await unlink(lock);
    await rm(dir, { recursive: true, force: true });
  }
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
        await commitApproved(before, message);
      } catch {
        throw new Error(
          "Git commit failed or timed out. Check HEAD, hooks and signing before retrying.",
        );
      }
      return result("Git committed the staged changes locally.");
    },
  });
}
