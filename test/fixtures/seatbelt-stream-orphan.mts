// AG-27 fixture: starts a Seatbelt log stream, reports its tag and whether `log stream`
// is running, then dies by SIGKILL without stopping it. The test checks that
// `log stream` does not outlive this process.
import { spawnSync } from "node:child_process";

// Node runs this file with native type stripping, which needs the real `.ts` path;
// a computed specifier keeps that path out of the repo typecheck.
const source = new URL("../../src/sandbox-denials.ts", import.meta.url).href;
const { makeDenialTag, startSeatbeltLogStream } = (await import(
  source
)) as typeof import("../../src/sandbox-denials.js");

const tag = makeDenialTag("orphan");
const stream = startSeatbeltLogStream(tag, 600_000);
if (!stream) {
  process.stdout.write("unsupported\n");
  process.exit(0);
}
await stream.ready();
const alive = spawnSync("/usr/bin/pgrep", ["-f", `log stream.*${tag}`]).status === 0;
process.stdout.write(`${tag} alive=${alive}\n`, () => process.kill(process.pid, "SIGKILL"));
