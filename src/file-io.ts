import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { renameAtomicSync } from "./cooldown-store.js";
import { canonical, PathNotAllowedError, redact } from "./egress.js";
import { InvalidRequestError } from "./failure.js";
import { MAX_PROMPT_BYTES } from "./runner-args.js";

export interface LoadedPromptFile {
  path: string;
  sha256: string;
  text: string;
}

export interface WrittenOutputFile {
  path: string;
  bytes: number;
}

export interface FileScopeOptions {
  cwd: string;
  workspaceRoots: string[];
  allowedRoots: string[];
}

/**
 * Canonicalized roots captured BEFORE spawning `agy`. Re-checking against
 * frozen roots prevents a write run from swapping a workspace/scratch dir for
 * an escaping symlink and fooling a post-run re-canonicalization check.
 */
export interface FrozenFileScope {
  readonly cwd: string;
  readonly workspaceRoots: readonly string[];
  readonly allowedRoots: readonly string[];
}

export function assertSafePathArg(label: string, value: string): void {
  if (value.includes("\0")) throw new InvalidRequestError(`${label} must not contain NUL bytes.`);
  if (/^\s*-/.test(value)) {
    throw new InvalidRequestError(
      `${label} starts with '-', which agy's argument parser would read as a flag.`,
    );
  }
}

function assertNonEmptyFilePath(label: string, value: string): void {
  if (!value) throw new InvalidRequestError(`${label} must not be empty.`);
  assertSafePathArg(label, value);
  if (value.endsWith("/") || value.endsWith("\\")) {
    throw new InvalidRequestError(`${label} must be a file path, not a directory.`);
  }
}

function withinFrozen(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function freezeFileScope(opts: FileScopeOptions): FrozenFileScope {
  const cwd = canonical(opts.cwd);
  return {
    cwd,
    workspaceRoots: [...new Set(opts.workspaceRoots.map((r) => canonical(r, cwd)))],
    allowedRoots: [...new Set(opts.allowedRoots.map((r) => canonical(r)))],
  };
}

function assertWithinFrozen(
  target: string,
  roots: readonly string[],
  rawLabel: string,
  allowEmpty = false,
): void {
  if (roots.length === 0) {
    if (allowEmpty) return;
    throw new PathNotAllowedError(rawLabel, []);
  }
  if (!roots.some((r) => withinFrozen(target, r))) {
    throw new PathNotAllowedError(rawLabel, [...roots]);
  }
}

function assertNoGitSegment(target: string, displayLabel: string): void {
  const segments = target.split(/[\\/]+/);
  if (segments.some((s) => s.toLowerCase() === ".git")) {
    throw new InvalidRequestError(`${displayLabel} must not target .git metadata.`);
  }
}

/**
 * Walks every path component from the deepest matched frozen root down to
 * `target` using `lstatSync`, rejecting any symlink (including a swapped root
 * or pre-existing dangling intermediate symlink), non-directory parent, or
 * existing directory/special-file leaf.
 */
function assertNoSymlinkPath(
  target: string,
  frozenRoots: readonly string[],
  displayLabel: string,
): void {
  const matched = frozenRoots
    .filter((r) => withinFrozen(target, r))
    .sort((a, b) => b.length - a.length)[0];
  if (!matched) throw new PathNotAllowedError(displayLabel, [...frozenRoots]);

  // Verify the frozen root itself was not replaced by a symlink during the run.
  try {
    const rootStat = lstatSync(matched);
    if (rootStat.isSymbolicLink()) {
      throw new InvalidRequestError(`${displayLabel} root "${matched}" is a symlink.`);
    }
    if (matched === target) {
      if (rootStat.isDirectory()) {
        throw new InvalidRequestError(`${displayLabel} is a directory, not a file.`);
      }
      if (!rootStat.isFile()) {
        throw new InvalidRequestError(`${displayLabel} must be a regular file.`);
      }
      return;
    }
    if (!rootStat.isDirectory()) {
      throw new InvalidRequestError(`${displayLabel} parent "${matched}" is not a directory.`);
    }
  } catch (err) {
    if (err instanceof InvalidRequestError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new InvalidRequestError(`Cannot inspect ${displayLabel}: ${(err as Error).message}`);
    }
  }

  const rel = path.relative(matched, target);
  if (!rel) return;
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = matched;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    const isLeaf = i === parts.length - 1;
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new InvalidRequestError(`Cannot inspect ${displayLabel}: ${(err as Error).message}`);
    }
    if (st.isSymbolicLink()) {
      throw new InvalidRequestError(`${displayLabel} traverses a symlink (${cur}).`);
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new InvalidRequestError(`${displayLabel} parent "${cur}" is not a directory.`);
    }
    if (isLeaf) {
      if (st.isDirectory()) {
        throw new InvalidRequestError(`${displayLabel} is a directory, not a file.`);
      }
      if (!st.isFile()) {
        throw new InvalidRequestError(`${displayLabel} must be a regular file.`);
      }
    }
  }
}

/**
 * Loads a UTF-8 prompt brief from a workspace-confined file, bounded to
 * `MAX_PROMPT_BYTES`, and computes its SHA-256 hex digest.
 */
export function loadPromptFile(rawPath: string, scope: FrozenFileScope): LoadedPromptFile {
  assertNonEmptyFilePath("prompt_file", rawPath);
  // Resolve physically from rawPath without lexical path.resolve pre-collapse (`symlink/..`).
  const target = canonical(rawPath, scope.cwd);
  assertWithinFrozen(target, scope.allowedRoots, rawPath, true);
  assertWithinFrozen(target, scope.workspaceRoots, rawPath);

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(target, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new InvalidRequestError(
      `Cannot read prompt_file "${rawPath}" (${code ?? (err as Error).message}).`,
    );
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new InvalidRequestError(`prompt_file "${rawPath}" must be a regular file.`);
    }
    if (st.size > MAX_PROMPT_BYTES) {
      throw new InvalidRequestError(
        `prompt_file "${rawPath}" is ${st.size} bytes, exceeding the ${MAX_PROMPT_BYTES}-byte prompt limit.`,
      );
    }

    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(16 * 1024);
    let total = 0;
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_PROMPT_BYTES) {
        throw new InvalidRequestError(
          `prompt_file "${rawPath}" exceeds the ${MAX_PROMPT_BYTES}-byte prompt limit.`,
        );
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }

    const buf = Buffer.concat(chunks, total);
    if (buf.includes(0)) {
      throw new InvalidRequestError(`prompt_file "${rawPath}" contains NUL bytes (binary file?).`);
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      throw new InvalidRequestError(`prompt_file "${rawPath}" is not valid UTF-8 text.`);
    }
    if (!/\S/.test(text)) {
      throw new InvalidRequestError(`prompt_file "${rawPath}" is empty.`);
    }
    const sha256 = createHash("sha256").update(buf).digest("hex");
    return { path: target, sha256, text };
  } finally {
    closeSync(fd);
  }
}

/**
 * Validates `output_path` against frozen canonical roots so out-of-root paths,
 * `.git` metadata, directories, and symlinks (leaf or intermediate) fail closed.
 */
export function validateOutputPath(rawPath: string, scope: FrozenFileScope): string {
  assertNonEmptyFilePath("output_path", rawPath);
  const label = `output_path "${rawPath}"`;
  // Resolve physically first without lexical collapse so `outside_link/../file` cannot fool containment.
  const target = canonical(rawPath, scope.cwd);
  assertWithinFrozen(target, scope.allowedRoots, rawPath, true);
  assertWithinFrozen(target, scope.workspaceRoots, rawPath);
  assertNoGitSegment(target, label);
  assertNoSymlinkPath(target, scope.workspaceRoots, label);
  return target;
}

/**
 * Re-verifies containment against frozen pre-run roots (catching swapped dirs
 * or symlinks planted during a write run), scrubs credentials when `redact` is
 * enabled, and writes the full output atomically to `targetPath`.
 */
export function writeScrubbedOutputFile(
  targetPath: string,
  opts: { scope: FrozenFileScope; text: string; redact: boolean },
): WrittenOutputFile {
  const { scope } = opts;
  const label = `output_path "${targetPath}"`;
  const safePath = validateOutputPath(targetPath, scope);
  const dir = path.dirname(safePath);
  mkdirSync(dir, { recursive: true });
  // Re-verify physical path and symlink-free traversal after directory creation.
  const verifiedTarget = canonical(safePath, scope.cwd);
  assertWithinFrozen(verifiedTarget, scope.allowedRoots, targetPath, true);
  assertWithinFrozen(verifiedTarget, scope.workspaceRoots, targetPath);
  assertNoGitSegment(verifiedTarget, label);
  assertNoSymlinkPath(verifiedTarget, scope.workspaceRoots, label);

  const body = opts.redact ? redact(opts.text).text : opts.text;
  const buf = Buffer.from(body, "utf8");
  const tmp = `${verifiedTarget}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, buf, { flag: "wx" });
    assertNoSymlinkPath(verifiedTarget, scope.workspaceRoots, label);
    renameAtomicSync(tmp, verifiedTarget);
    return { path: verifiedTarget, bytes: buf.byteLength };
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of temporary file.
    }
    throw err;
  }
}
