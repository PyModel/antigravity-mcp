import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, readlink, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isEqualOrInside, isStrictlyInside, type WriteConfinementSpec } from "./confine.js";
import { canonical } from "./egress.js";
import { repositoryOf } from "./git-repository.js";
import {
  askGit,
  gitEnv,
  isRepositoryScope,
  listGitConfig,
  parseConfigEntry,
  submodulesIn,
  type GitAnswer,
  type GitConfigEntry,
} from "./git-safe.js";

/**
 * Git's own files that decide which code the user's next git command runs: the
 * hooks, the configuration (aliases, filters, `core.hooksPath`), and the pointers
 * that say where those two are. The rest of `.git` stays out of the change
 * trackers, but a run that touches one of these must never look clean.
 */

const MAX_FILES_PER_DIR = 1_000;
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;
const MAX_MODULES = 2_000;
const MAX_MODULE_DEPTH = 12;
/**
 * Each lock is an argument of the sandbox command, and its command line is limited.
 * Past this many submodules one lock covers the whole folder of their repositories.
 */
const MAX_MODULE_LOCKS = 100;
/** Checked-out submodules whose own `.git` is locked: one lock each, or a handful. */
const MAX_CHECKOUT_LOCKS = 700;
const CONCURRENCY = 16;
const UNREADABLE = "a git hook or configuration could not be read";

export interface ControlTarget {
  path: string;
  /**
   * `config` is compared by its entries, `dir` stands for the files in it, and a
   * `pointer` is routine as long as it leads to `expected`.
   */
  kind: "file" | "config" | "dir" | "pointer";
  expected?: string;
  /** A `config` that git copies from one of these is routine as long as it says the same. */
  copyOf?: string[];
  /** Reported, but not denied to a confined write run. */
  unlocked?: true;
  /** The folder around `path` that is locked in its place. */
  lockedBy?: string;
}

export interface ControlScan {
  targets: ControlTarget[];
  /** The top folder of the repository that the workspace is in. */
  top?: string;
  /** Why `targets` may miss a path. */
  unknown?: string;
  /** The user's own configuration names a hooks folder that every repository has for itself. */
  relativeHooks?: true;
}

/** Records why a scan can miss a change. The first reason is the one reported. */
class Doubt {
  reason?: string;
  readonly note = (why: string): void => {
    this.reason ??= why;
  };
  /** An answer of git, or undefined after noting that git was late. */
  answered<T>(answer: GitAnswer<T>): T | undefined {
    if (answer === "timeout") {
      this.note("git did not answer in time about its hooks and configuration");
    }
    return answer === "timeout" || answer === "error" ? undefined : (answer as T);
  }
}

/** What an open or a listing says about a path that holds no file or folder for git either. */
const NOTHING_THERE = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENXIO", "EOPNOTSUPP", "EISDIR"]);
const nothingThere = (err: unknown): boolean =>
  NOTHING_THERE.has((err as NodeJS.ErrnoException)?.code ?? "");

/** Reads a regular file. Never blocks: a FIFO in its place must not hang the bridge. */
async function readRegular(file: string) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(file, flags);
    const st = await handle.stat();
    if (!st.isFile()) return undefined;
    return { st, content: st.size > MAX_CONTENT_BYTES ? undefined : await handle.readFile() };
  } catch (err) {
    return nothingThere(err) ? undefined : ("unreadable" as const);
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readText(file: string, doubt?: Doubt): Promise<string | undefined> {
  const read = await readRegular(file);
  if (read !== "unreadable") return read?.content?.toString("utf8");
  doubt?.note(UNREADABLE);
  return undefined;
}

async function inBatches<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    results.push(...(await Promise.all(items.slice(i, i + CONCURRENCY).map(work))));
  }
  return results;
}

async function entriesIn(dir: string, doubt: Doubt) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (!nothingThere(err)) doubt.note("a folder of git hooks or submodules could not be read");
    return [];
  }
}

/** The git directories of checked-out submodules, also of nested ones. */
async function moduleGitDirs(
  dir: string,
  doubt: Doubt,
  out: string[] = [],
  depth = 0,
): Promise<string[]> {
  if (depth > MAX_MODULE_DEPTH) {
    doubt.note("git submodules are nested too deep");
    return out;
  }
  const entries = await entriesIn(dir, doubt);
  const isGitDir = depth > 0 && entries.some((e) => e.name === "HEAD");
  if (isGitDir) out.push(dir);
  for (const entry of entries) {
    if (!entry.isDirectory() || (isGitDir && entry.name !== "modules")) continue;
    if (out.length >= MAX_MODULES) {
      doubt.note("too many git submodules");
      break;
    }
    await moduleGitDirs(path.join(dir, entry.name), doubt, out, depth + 1);
  }
  return out;
}

/** What one git directory and its common directory hold. */
const ownTargets = (gitDir: string, commonDir: string): ControlTarget[] => [
  { path: path.join(gitDir, "commondir"), kind: "file" },
  { path: path.join(gitDir, "config.worktree"), kind: "config" },
  { path: path.join(commonDir, "config"), kind: "config" },
  { path: path.join(commonDir, "config.worktree"), kind: "config" },
  { path: path.join(commonDir, "hooks"), kind: "dir" },
  // The old way to configure a remote: each file names a URL to talk to.
  { path: path.join(commonDir, "remotes"), kind: "dir" },
  { path: path.join(commonDir, "branches"), kind: "dir" },
];

/** True when a configuration file among `targets` can lead to hooks or files elsewhere. */
async function leadsElsewhere(targets: readonly ControlTarget[]): Promise<boolean> {
  for (const target of targets) {
    if (target.kind !== "config") continue;
    if (/hookspath|\[\s*include/i.test((await readText(target.path)) ?? "")) return true;
  }
  return false;
}

/** Where a repository is looked at from. */
interface View {
  /** The workspace of the run. */
  root: string;
  relativeHooks: boolean;
  doubt: Doubt;
}

/** The files of a submodule, and what its own configuration adds to them. */
async function moduleTargets(module: string, view: View): Promise<ControlTarget[]> {
  const own = ownTargets(module, module);
  if (!view.relativeHooks && !(await leadsElsewhere(own))) return own;
  const entries = view.doubt.answered(await listGitConfig(module, ["--git-dir=."]));
  if (!entries) return own;
  const worktree = entries.filter((entry) => entry.key === "core.worktree").at(-1)?.value;
  const top = worktree ? path.resolve(module, worktree) : module;
  return [...own, ...(await configuredTargets(entries, module, top, view))];
}

/** The targets behind one `.git`: a directory, or the file of a linked worktree or submodule. */
async function dotGitTargets(dotGit: string, view: View): Promise<ControlTarget[]> {
  const link = await lstat(dotGit).catch(() => undefined);
  if (!link) return [];
  const targets: ControlTarget[] = link.isDirectory() ? [] : [{ path: dotGit, kind: "file" }];
  const st = await stat(dotGit).catch(() => undefined);
  let gitDir = dotGit;
  if (!st?.isDirectory()) {
    const pointer = /^gitdir:\s*(.+)$/m.exec((await readText(dotGit, view.doubt)) ?? "")?.[1];
    if (!pointer) return targets;
    gitDir = path.resolve(path.dirname(dotGit), pointer.trim());
  }
  const common = (await readText(path.join(gitDir, "commondir"), view.doubt))?.trim();
  const commonDir = common ? path.resolve(gitDir, common) : gitDir;
  targets.push(...ownTargets(gitDir, commonDir));

  const addModules = async (folder: string, unlocked: boolean) => {
    const modules = await moduleGitDirs(folder, view.doubt);
    const many = modules.length > MAX_MODULE_LOCKS;
    const found = await inBatches(modules, (module) => moduleTargets(module, view));
    for (const target of found.flat()) {
      if (unlocked) targets.push({ ...target, unlocked: true });
      else if (many && isEqualOrInside(target.path, folder)) {
        targets.push({ ...target, lockedBy: folder });
      } else targets.push(target);
    }
  };
  // A linked worktree has its own copies of the submodules.
  for (const dir of new Set([commonDir, gitDir]))
    await addModules(path.join(dir, "modules"), false);

  // Another worktree's files are not locked: `git worktree remove` has to delete them.
  const worktrees = path.join(commonDir, "worktrees");
  for (const { name } of await entriesIn(worktrees, view.doubt)) {
    const admin = path.join(worktrees, name);
    const pointer = path.join(admin, "commondir");
    targets.push(
      { path: pointer, kind: "pointer", expected: commonDir, unlocked: true },
      {
        path: path.join(admin, "config.worktree"),
        kind: "config",
        // Never from one that is compared here too: two planted files could vouch for each other.
        copyOf: [...new Set([commonDir, gitDir])]
          .filter((dir) => dir !== admin)
          .map((dir) => path.join(dir, "config.worktree")),
        unlocked: true,
      },
    );
    if (admin !== gitDir) await addModules(path.join(admin, "modules"), true);
  }
  return targets;
}

const expandHome = (value: string): string =>
  value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value;

/** The files git reads the user's own configuration from, also when they do not exist yet. */
function userConfigFiles(): string[] {
  const env = gitEnv();
  if (env.GIT_CONFIG_GLOBAL) return [env.GIT_CONFIG_GLOBAL];
  const xdg = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return [path.join(os.homedir(), ".gitconfig"), path.join(xdg, "git", "config")];
}

/** The configuration file that holds an entry. Git names it relative to `base`, where it ran. */
const originFile = (entry: GitConfigEntry, base: string): string | undefined =>
  entry.origin.startsWith("file:")
    ? path.resolve(base, entry.origin.slice("file:".length))
    : undefined;

/** The file that an `include.path` entry in `origin` names. */
const includedFile = (value: string, origin: string): string =>
  path.resolve(path.dirname(origin), expandHome(value));

/** Every configuration file that takes part, and every one that an include names. */
function configTargets(entries: readonly GitConfigEntry[], base: string): ControlTarget[] {
  const targets: ControlTarget[] = userConfigFiles().map((file) => ({
    path: path.resolve(base, file),
    kind: "file",
    unlocked: true,
  }));
  for (const entry of entries) {
    const origin = originFile(entry, base);
    if (!origin) continue;
    const scope = isRepositoryScope(entry) ? {} : { unlocked: true as const };
    targets.push({ path: origin, kind: "file", ...scope });
    if (entry.value && /^include(?:if\..+)?\.path$/s.test(entry.key)) {
      targets.push({ path: includedFile(entry.value, origin), kind: "file", ...scope });
    }
  }
  return targets;
}

const HOOK_NAMES = (
  "applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg " +
  "commit-msg post-commit pre-rebase post-checkout post-merge pre-push pre-receive update " +
  "proc-receive post-receive post-update reference-transaction push-to-checkout pre-auto-gc " +
  "post-rewrite sendemail-validate fsmonitor-watchman post-index-change"
).split(" ");

/**
 * The hooks directory git really uses. `core.hooksPath` can be `/dev/null`, a common
 * way to turn hooks off, or a directory around a workspace, where only the files with
 * the name of a hook count.
 */
async function hooksTargets(hooks: string, workspaces: string[]): Promise<ControlTarget[]> {
  const st = await stat(hooks).catch(() => undefined);
  if (st && !st.isDirectory()) return [];
  return workspaces.some((dir) => isEqualOrInside(path.resolve(dir), hooks))
    ? HOOK_NAMES.map((name) => ({ path: path.join(hooks, name), kind: "file" }))
    : [{ path: hooks, kind: "dir" }];
}

/** The first mention of a path wins: a repository's own files come before what git lists. */
function distinct(targets: readonly ControlTarget[]): ControlTarget[] {
  const byPath = new Map<string, ControlTarget>();
  for (const target of targets) {
    if (!byPath.has(target.path)) byPath.set(target.path, target);
  }
  return [...byPath.values()];
}

const lastHooksPath = (entries: readonly { key: string; value?: string }[]): string | undefined =>
  entries.filter((entry) => entry.key === "core.hookspath").at(-1)?.value;

/** Where a `core.hooksPath` leads. Git is asked only for the spellings that need it. */
async function hooksFolder(value: string, top: string, doubt: Doubt): Promise<string | undefined> {
  if (!/^(?:~[^/]|%\()/.test(value)) return path.resolve(top, expandHome(value));
  const args = ["-c", `core.hooksPath=${value}`, "rev-parse", "--git-path", "hooks"];
  const answer = doubt.answered(await askGit(top, args));
  return answer === undefined ? undefined : path.resolve(top, answer.replace(/\r?\n$/, ""));
}

/**
 * Every hooks folder that `entries` can lead to: the one in use, and the ones that
 * come into use when the run changes the branch.
 */
async function hooksFolders(
  entries: readonly GitConfigEntry[],
  base: string,
  top: string,
  doubt: Doubt,
): Promise<string[]> {
  const values = [lastHooksPath(entries)];
  for (const entry of entries) {
    const origin = originFile(entry, base);
    if (!origin || !entry.value || !/^includeif\.onbranch:.+\.path$/s.test(entry.key)) continue;
    const args = ["config", "-f", includedFile(entry.value, origin), "--includes", "--list", "-z"];
    const listed = doubt.answered(await askGit(base, args));
    values.push(lastHooksPath((listed ?? "").split("\0").map(parseConfigEntry)));
  }
  const folders: string[] = [];
  for (const value of new Set(values)) {
    const folder = value === undefined ? undefined : await hooksFolder(value, top, doubt);
    if (folder !== undefined) folders.push(folder);
  }
  return folders;
}

/** What a configuration adds to the files of its repository, whose working tree is `top`. */
async function configuredTargets(
  entries: readonly GitConfigEntry[],
  base: string,
  top: string,
  view: View,
): Promise<ControlTarget[]> {
  const targets = configTargets(entries, base);
  for (const hooks of await hooksFolders(entries, base, top, view.doubt)) {
    targets.push(...(await hooksTargets(hooks, [view.root, top])));
  }
  return targets;
}

/** True when the user's own `core.hooksPath` is a different folder in every repository. */
export function hasRelativeHooks(listing: GitAnswer<GitConfigEntry[]>): boolean {
  if (!Array.isArray(listing)) return false;
  const value = lastHooksPath(listing.filter((entry) => !isRepositoryScope(entry)));
  return value !== undefined && !path.isAbsolute(value) && !/^(?:~|%\()/.test(value);
}

/** The control targets of the repository that holds `workspace`, whose configuration is `listing`. */
export async function repoControl(
  workspace: string,
  listing?: Promise<GitAnswer<GitConfigEntry[]>>,
): Promise<ControlScan> {
  const { found, root } = await repositoryOf(workspace);
  const top = found?.top ?? root;
  const config = await (listing ?? listGitConfig(top));
  const relativeHooks = hasRelativeHooks(config);
  const shared = relativeHooks ? { relativeHooks } : {};
  if (!found) return { targets: [], ...shared };
  const doubt = new Doubt();
  const view = { root, relativeHooks, doubt };
  const targets = await dotGitTargets(found.dotGit, view);
  targets.push(...(await configuredTargets(doubt.answered(config) ?? [], top, top, view)));
  return {
    targets: distinct(targets),
    top,
    ...(doubt.reason ? { unknown: doubt.reason } : {}),
    ...shared,
  };
}

/** Like {@link repoControl} for a nested `.git`, but asks git only when its answer can differ. */
export async function nestedControl(dotGit: string, relativeHooks = false): Promise<ControlScan> {
  const root = path.dirname(dotGit);
  if (relativeHooks) return repoControl(root);
  const doubt = new Doubt();
  const targets = await dotGitTargets(dotGit, { root, relativeHooks, doubt });
  if (await leadsElsewhere(targets)) return repoControl(root);
  return { targets, ...(doubt.reason ? { unknown: doubt.reason } : {}) };
}

export function mergeControl(scans: readonly ControlScan[]): ControlScan {
  const unknown = scans.find((s) => s.unknown)?.unknown;
  return {
    targets: distinct(scans.flatMap((s) => s.targets)),
    ...(unknown ? { unknown } : {}),
  };
}

/** True when a scan of `targets` reads `file` if it exists. */
export const isControlled = (targets: readonly ControlTarget[], file: string): boolean =>
  targets.some(
    (target) =>
      target.path === file || (target.kind === "dir" && isEqualOrInside(file, target.path)),
  );

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/**
 * Drops what ordinary branch work and editors write to a git configuration and git
 * never runs: `branch.*` entries, unless they hold merge options, a push target or a
 * remote that this file does not configure, and tool notes such as
 * `remote.origin.gh-resolved`.
 */
function lastingEntries(raw: string): string[] {
  const fields = raw.split("\0").filter(Boolean);
  const remotes = new Set(["."]);
  for (const field of fields) {
    const name = /^remote\.(.+)\.url$/s.exec(parseConfigEntry(field).key)?.[1];
    if (name !== undefined) remotes.add(name);
  }
  return fields.filter((field) => {
    const { key, value } = parseConfigEntry(field);
    const [, section, variable] = /^(branch|remote)\..+\.([^.]+)$/s.exec(key) ?? [];
    if (section === "remote") return !variable!.includes("-");
    if (section !== "branch") return true;
    if (variable === "remote") return !remotes.has(value ?? "");
    return variable === "pushremote" || variable === "mergeoptions";
  });
}

/** `git worktree add` leaves these out of the `config.worktree` that it copies. */
const isLeftOut = (entry: string): boolean =>
  ["core.bare", "core.worktree"].includes(parseConfigEntry(entry).key);

const configStates = new Map<string, string>();
const MAX_CONFIG_STATES = 200;

/**
 * What a git configuration says, without the entries that {@link lastingEntries}
 * drops. Git itself parses it, so nothing that only looks like a branch entry gets
 * through. `asCopied` gives the state of the copy that a new worktree gets. Undefined
 * when git did not answer.
 */
export async function gitConfigState(
  content: Buffer,
  asCopied = false,
): Promise<string | undefined> {
  const raw = sha256(content);
  const key = `${raw}:${asCopied}`;
  const known = configStates.get(key);
  if (known) return known;
  const args = ["config", "-f", "-", "--no-includes", "--list", "-z"];
  const listed = await askGit(os.tmpdir(), args, content);
  if (listed === "timeout") return undefined;
  // Not kept: the environment of one session can be the reason, and others share the map.
  if (listed === "error") return `raw:${raw}`;
  const entries = lastingEntries(listed).filter((entry) => !(asCopied && isLeftOut(entry)));
  const state = sha256(entries.join("\0"));
  if (configStates.size >= MAX_CONFIG_STATES) configStates.clear();
  configStates.set(key, state);
  return state;
}

/** The state of a pointer that leads where git itself makes it lead. */
export const ROUTINE = "routine";

export interface ControlFile {
  path: string;
  mode: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  sha256: string;
  /** Equal for two versions that mean the same to git. */
  state: string;
  /** Says what git copies into a new worktree. In a worktree that was there, it is a change. */
  copied?: true;
  /** Why `state` can hide a change, or show one that means nothing. */
  doubt?: string;
}

/** True when `state` is that of a copy which git makes from one of `sources`. */
async function isCopy(state: string, sources: readonly string[]): Promise<boolean> {
  for (const source of sources) {
    const read = await readRegular(source);
    if (read === "unreadable" || !read?.content) continue;
    if (state === (await gitConfigState(read.content))) return true;
    if (state === (await gitConfigState(read.content, true))) return true;
  }
  return false;
}

export async function readControlFile(target: ControlTarget): Promise<ControlFile | undefined> {
  const link = await lstat(target.path).catch(() => undefined);
  if (!link) return undefined;
  // Follow a link: git runs, or reads, what it points to.
  const read = await readRegular(target.path);
  const file = read === "unreadable" ? undefined : read;
  const st = file?.st ?? link;
  let digest = `unreadable:${st.mode}`;
  let state: string | undefined;
  let copied: true | undefined;
  let doubt = read === "unreadable" ? UNREADABLE : undefined;
  if (file?.content) {
    digest = sha256(file.content);
    if (target.kind === "config") {
      state = await gitConfigState(file.content);
      if (state === undefined) doubt = "git did not answer in time about a configuration file";
      else if (target.copyOf && (await isCopy(state, target.copyOf))) copied = true;
    } else if (target.kind === "pointer") {
      const leadsTo = path.resolve(path.dirname(target.path), file.content.toString().trim());
      if (leadsTo === target.expected) state = ROUTINE;
    }
  } else if (file) {
    digest = `meta:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  }
  state ??= digest;
  if (link.isSymbolicLink()) {
    const leadsTo = await readlink(target.path).catch(() => "");
    digest = `symlink:${sha256(`${leadsTo}\0${digest}`)}`;
    state = `${leadsTo}\0${state}`;
  }
  const { mode, size, mtimeMs, ctimeMs, ino } = st;
  return {
    path: target.path,
    mode,
    size,
    mtimeMs,
    ctimeMs,
    ino,
    sha256: digest,
    state,
    ...(copied ? { copied } : {}),
    ...(doubt ? { doubt } : {}),
  };
}

/**
 * The files in a hooks directory, nearest first, so that the limit never cuts off a
 * hook itself. Git never runs a `*.sample`.
 */
async function filesIn(dir: string, doubt: Doubt): Promise<string[]> {
  const files: string[] = [];
  const queue = [dir];
  const full = () => {
    doubt.note("too many files in a git hooks directory");
    return files;
  };
  for (let visited = 0; queue.length > 0; visited++) {
    if (visited >= MAX_FILES_PER_DIR) return full();
    const current = queue.shift()!;
    const entries = await entriesIn(current, doubt);
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.endsWith(".sample")) continue;
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) queue.push(entryPath);
      else if (files.length >= MAX_FILES_PER_DIR) return full();
      else files.push(entryPath);
    }
  }
  return files;
}

const isLink = async (file: string): Promise<boolean> =>
  (await lstat(file).catch(() => undefined))?.isSymbolicLink() ?? false;

export interface ControlState {
  files: ControlFile[];
  /** Why a change could be missing from `files`, or a file in it be unchanged. */
  unknown?: string;
}

/** Reads every file behind the targets of a scan. */
export async function readControl(scan: ControlScan): Promise<ControlState> {
  const doubt = new Doubt();
  if (scan.unknown) doubt.note(scan.unknown);
  const single: ControlTarget[] = [];
  for (const target of scan.targets) {
    if (target.kind !== "dir") {
      single.push(target);
      continue;
    }
    if (await isLink(target.path)) single.push({ path: target.path, kind: "file" });
    const found = await filesIn(target.path, doubt);
    single.push(...found.map((file) => ({ path: file, kind: "file" as const })));
  }
  const read = await inBatches(distinct(single), readControlFile);
  const files = read.filter((file) => file !== undefined);
  for (const file of files) if (file.doubt) doubt.note(file.doubt);
  return { files, ...(doubt.reason ? { unknown: doubt.reason } : {}) };
}

export interface ControlDigest {
  digest: string;
  unknown?: string;
  /** Every other worktree, with the state of the configuration that git copied into it. */
  worktrees: Readonly<Record<string, string>>;
}

/** One digest over the mode and meaning of every file behind a scan. */
export async function controlDigest(scan: ControlScan): Promise<ControlDigest> {
  const { files, unknown } = await readControl(scan);
  const worktrees: Record<string, string> = {};
  const hash = createHash("sha256");
  for (const file of files.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const worktree = path.dirname(file.path);
    if (file.copied) worktrees[worktree] = file.state;
    else if (file.state === ROUTINE) worktrees[worktree] ??= "";
    else hash.update(`${file.path}\0${file.mode}\0${file.state}\0`);
  }
  return { digest: hash.digest("hex"), ...(unknown ? { unknown } : {}), worktrees };
}

export interface ControlLock {
  /** What a confined write run must not write. */
  paths: string[];
  /** What the caller named in `write_paths` inside one of `paths`. */
  exceptions: string[];
  /** Why `paths` can miss a hook or a configuration file. */
  unknown?: string;
}

/**
 * The control targets behind the `.git` of every checked-out submodule: the file that points
 * into the repository around it, or a git directory of its own that was never moved there.
 * `known` holds the paths that the scan of that repository found.
 */
async function checkoutControl(
  workspace: string,
  known: ReadonlySet<string>,
): Promise<ControlScan> {
  const doubt = new Doubt();
  // By real path: links in a hostile index can lead back to the same checkout without end.
  const visited = new Set<string>();
  const visit = async (top: string, relative: boolean, depth: number): Promise<ControlTarget[]> => {
    const real = await realpath(top).catch(() => top);
    if (visited.has(real)) return [];
    if (visited.size > MAX_CHECKOUT_LOCKS) {
      doubt.note("too many git submodules");
      return [];
    }
    visited.add(real);
    if (!(await lstat(path.join(top, ".gitmodules")).catch(() => undefined))) return [];
    const modules = await submodulesIn(top);
    if (!modules) doubt.note("git did not list the submodules");
    if (depth > MAX_MODULE_DEPTH) doubt.note("git submodules are nested too deep");
    if (!modules || depth > MAX_MODULE_DEPTH) return [];
    if (modules.length > MAX_CHECKOUT_LOCKS) doubt.note("too many git submodules");
    const found = await inBatches(modules.slice(0, MAX_CHECKOUT_LOCKS), async (module) => {
      const own = path.join(top, module);
      const dotGit = path.join(own, ".git");
      if (!(await lstat(dotGit).catch(() => undefined))) return [];
      const scan = await nestedControl(dotGit, relative);
      if (scan.unknown) doubt.note(scan.unknown);
      const added = scan.targets.filter((target) => !known.has(target.path));
      return [...added, ...(await visit(own, relative, depth + 1))];
    });
    return found.flat();
  };
  const { found } = await repositoryOf(workspace);
  // A bare repository has no working tree, so no submodule in it either.
  if (!found || found.dotGit === found.top) return { targets: [] };
  const targets = await visit(found.top, hasRelativeHooks(await listGitConfig(found.top)), 0);
  if (targets.length > MAX_CHECKOUT_LOCKS) doubt.note("too many git submodules");
  return {
    targets: targets.slice(0, MAX_CHECKOUT_LOCKS),
    ...(doubt.reason ? { unknown: doubt.reason } : {}),
  };
}

/**
 * The control paths of `roots`, with the files that links among them lead to. One
 * that the caller named in `write_paths` is meant to be written, so it stays open,
 * but nothing beside it does.
 */
export async function controlLock(
  roots: readonly string[],
  writePaths: readonly string[] = [],
): Promise<ControlLock> {
  const repos = await Promise.all(roots.map((root) => repoControl(root)));
  const known = new Set(repos.flatMap((repo) => repo.targets.map((target) => target.path)));
  const checkouts = await Promise.all(roots.map((root) => checkoutControl(root, known)));
  const scan = mergeControl([...repos, ...checkouts]);
  const doubt = new Doubt();
  if (scan.unknown) doubt.note(scan.unknown);
  const locked = new Set<string>();
  const links: string[] = [];
  for (const target of scan.targets) {
    if (target.unlocked) continue;
    locked.add(target.lockedBy ?? target.path);
    links.push(target.path);
    if (target.kind === "dir") links.push(...(await filesIn(target.path, doubt)));
  }
  for (const link of links) {
    if (!(await isLink(link))) continue;
    const real = await realpath(link).catch(() => undefined);
    if (real) locked.add(real);
  }
  const named = writePaths.map((target) => canonical(target));
  const paths = [...locked].filter((file) => !named.includes(canonical(file)));
  const around = paths.map((file) => canonical(file));
  const control = scan.targets.map((target) => canonical(target.path));
  return {
    paths,
    // A named folder around hooks or a configuration opens neither of them.
    exceptions: named.filter(
      (target) =>
        around.some((dir) => isStrictlyInside(target, dir)) &&
        !control.some((file) => isStrictlyInside(file, target)),
    ),
    ...(doubt.reason ? { unknown: doubt.reason } : {}),
  };
}

/** `spec` with git's hooks and configuration locked, for a run in `roots`. */
export async function lockGitControl(
  spec: WriteConfinementSpec,
  roots: readonly string[],
  writePaths?: readonly string[],
): Promise<{ spec: WriteConfinementSpec; unknown?: string }> {
  const { paths, exceptions, unknown } = await controlLock(roots, writePaths);
  // A folder that the caller passed for reading only stays so, whatever `write_paths` says.
  const readOnly = (spec.readonlyDirs ?? []).map((dir) => canonical(dir));
  const open = exceptions.filter((file) => !readOnly.some((dir) => isEqualOrInside(file, dir)));
  return {
    spec: {
      ...spec,
      ...(paths.length ? { readonlyDirs: [...(spec.readonlyDirs ?? []), ...paths] } : {}),
      ...(open.length ? { readonlyExceptions: open } : {}),
    },
    ...(unknown ? { unknown } : {}),
  };
}
