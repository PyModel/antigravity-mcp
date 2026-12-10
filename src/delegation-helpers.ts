import { BRIDGE_VERSION } from "./bridge-identity.js";
import type { DelegationDeps } from "./delegation-types.js";
import { redact } from "./egress.js";
import { writeScrubbedOutputFile, type FrozenFileScope } from "./file-io.js";
import type { SeatbeltDenial } from "./run-store.js";
import { querySeatbeltDenials } from "./sandbox-denials.js";

export interface OutputFileMeta {
  outputPath?: string;
  outputBytes?: number;
  outputError?: string;
}

/**
 * Writes the scrubbed answer to `output_path`. A run that ended early
 * says so in the file's first line, so a partial report is never
 * mistaken for a finished one (`AG-23`).
 */
export function writeDelegationOutputFile(
  outputTarget: string | undefined,
  outputScope: FrozenFileScope | undefined,
  redactOutput: boolean,
  text: string,
  endedEarly?: string,
): OutputFileMeta {
  if (!outputTarget || !outputScope) return {};
  const banner = endedEarly
    ? `[antigravity-mcp] partial output: the run ended early (${endedEarly}); the text below may be incomplete.\n\n`
    : "";
  try {
    const written = writeScrubbedOutputFile(outputTarget, {
      scope: outputScope,
      text: `${banner}${text}`,
      redact: redactOutput,
    });
    return { outputPath: written.path, outputBytes: written.bytes };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return { outputError: redactOutput ? redact(rawMsg).text : rawMsg };
  }
}

/** Joins turn outputs with the standard steering boundary separator. */
export function joinSteerTurns(turns: readonly string[]): string {
  return turns
    .map((t, i) =>
      i === 0 ? t : `--- turn ${i + 1}, after the orchestrator's steering ---\n\n${t}`,
    )
    .join("\n\n");
}

/** Queries macOS Seatbelt denials for a confined run and records a privacy-safe fault entry (`AG-16`). */
export async function collectRunSeatbeltDenials(
  deps: Pick<DelegationDeps, "querySeatbeltDenials" | "spawn" | "faultLog">,
  denialTag: string | undefined,
  startedAtMs: number,
): Promise<SeatbeltDenial[] | undefined> {
  if (!denialTag) return undefined;
  const query = deps.querySeatbeltDenials ?? (deps.spawn ? undefined : querySeatbeltDenials);
  if (!query) return undefined;
  const denials = await query(denialTag, startedAtMs).catch(() => []);
  if (!denials.length) return undefined;
  const procs = [...new Set(denials.map((d) => d.process))].slice(0, 4).join(",");
  const ops = [...new Set(denials.map((d) => d.operation))].slice(0, 4).join(",");
  deps.faultLog?.record({
    category: "sandbox_denied",
    component: "confine",
    version: BRIDGE_VERSION,
    code: "seatbelt_denied",
    summary: `macOS Seatbelt denied ${denials.length} path(s) (proc=${procs}; op=${ops})`,
  });
  return denials;
}
