import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { PiCleanupError, type CleanupIssue } from "./errors.js";

const marker = /^pi-shutdown-[0-9a-f-]{36}(?:\.directory)?$/;
const local = new Map<string, CleanupIssue[]>();

// One private byte means a concurrent client has reserved the file. Zero
// means a shutdown needs inspection. A healthy client only removes its own file.
export function checkShutdown(home: string): void {
  const failed = local.get(home);
  if (failed) throw new PiCleanupError(failed);
  const issues = new Set<CleanupIssue>();
  try {
    const info = lstatSync(home, { throwIfNoEntry: false });
    if (!info) return; // First startup, before the dedicated login is created.
    if (!info.isDirectory()) throw new Error();
    for (const name of readdirSync(home)) {
      if (!marker.test(name)) continue;
      // A peer can annotate a shutdown between listing and inspection.
      const file = join(home, name);
      let directory = name.endsWith(".directory");
      let current = lstatSync(file, { throwIfNoEntry: false });
      if (!current && !directory) {
        directory = true;
        current = lstatSync(file + ".directory", { throwIfNoEntry: false });
      }
      if (!current) continue; // A healthy peer finished during the scan.
      if (!current.isFile() || current.size > 1) throw new Error();
      if (current.size === 1) continue;
      issues.add("shutdown");
      if (directory) issues.add("directory");
    }
  } catch {
    issues.add("inspection");
  }
  if (issues.size) throw new PiCleanupError([...issues]);
}

// Reserve before spawn. Publishing a shutdown warning then requires no file
// creation, free space or directory write permission at settlement.
export function shutdownGuard(home: string) {
  const profile = lstatSync(home);
  const file = join(home, "pi-shutdown-" + randomUUID());
  const temp = file + ".tmp";
  let reserved: Stats;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, "1");
    reserved = fstatSync(fd);
    renameSync(temp, file);
  } catch {
    if (fd !== undefined) {
      closeSync(fd);
      unlinkSync(temp);
    }
    throw new PiCleanupError(["reservation"]);
  }

  let failure: PiCleanupError | undefined;
  let incident = file;
  const ownsFile = () => {
    const current = lstatSync(file, { throwIfNoEntry: false });
    return current && current.dev === reserved.dev && current.ino === reserved.ino;
  };
  return {
    unconfirmed(): PiCleanupError {
      if (failure) return failure;
      const issues: CleanupIssue[] = ["shutdown"];
      try {
        if (fd === undefined) throw new Error();
        ftruncateSync(fd, 0);
        // Truncating an unlinked descriptor also succeeds.
        if (!ownsFile()) throw new Error();
      } catch {
        // Independent path for a failed descriptor. Keep the block locally
        // even when the entire filesystem has become unavailable.
        try {
          const dir = lstatSync(home);
          if (!dir.isDirectory() || dir.dev !== profile.dev || dir.ino !== profile.ino)
            throw new Error();
          const backup = join(home, "pi-shutdown-" + randomUUID());
          writeFileSync(backup, "", { flag: "wx", mode: 0o600 });
          incident = backup;
        } catch {
          issues.push("unsaved");
          local.set(home, issues);
        }
      }
      failure = new PiCleanupError(issues);
      return failure;
    },
    release(directoryFailed: boolean): CleanupIssue[] {
      if (fd === undefined) return [];
      const handle = fd;
      fd = undefined;
      try {
        closeSync(handle);
        if ((!failure || incident !== file) && ownsFile()) unlinkSync(file);
        if (failure && directoryFailed && (incident !== file || ownsFile()))
          renameSync(incident, incident + ".directory");
      } catch {
        if (!failure) return ["reservation"];
        // If annotation failed the empty marker still blocks the login.
      }
      return [];
    },
  };
}
