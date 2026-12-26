import { parseEnvelope, type AgyUsage, type DeniedAction } from "./envelope.js";
import { OutputLimitError } from "./failure.js";
import type { LogTail } from "./logtail.js";
import { detectQuota, type QuotaError, type QuotaResetTimes } from "./quota.js";
import { appendTail } from "./runner-args.js";
import type { SessionProcess } from "./warm.js";

export function appendWarmLog(log: string, chunk: string): string {
  return appendTail(log, chunk, 256 * 1024).text;
}

export function observeWarmStderr(proc: SessionProcess, times: QuotaResetTimes): string {
  const text = proc.stderr?.() ?? "";
  times.observeStderr(text, proc.stderrDropped?.());
  return text;
}

/** The turn ran out of time. The session is gone; `text` is what it streamed. */
export class WarmTimeout extends Error {
  readonly finishedReason = "print_timeout";
  conversationId?: string;
  numTurns?: number;
  deniedActions?: DeniedAction[];
  constructor(
    readonly text: string,
    readonly usage?: AgyUsage,
    readonly stderr?: string,
    readonly log?: string,
    readonly steps?: number,
  ) {
    super("resident agy session exceeded the turn timeout");
    this.name = "WarmTimeout";
  }
}

/** Native wait() settles after both pipes drain. Synchronous adapters omit it. */
export async function waitForResident(proc: SessionProcess, timeoutMs: number): Promise<boolean> {
  if (!proc.wait) return true;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      proc.wait().then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Drain only for reset evidence. A stopped turn cannot resolve or be replayed. */
export class WarmQuotaDrain {
  private terminalError?: string;
  private fragmentAt: number;

  constructor(
    private stdout: string,
    private remainingBytes: number,
    private readonly times: QuotaResetTimes,
  ) {
    this.fragmentAt = times.now();
  }

  private readResult(text: string, at: number): void {
    const envelope = parseEnvelope(text);
    if (!envelope) return;
    this.terminalError = envelope.error;
    this.times.observeTerminal(at);
  }

  append(chunk: string): void {
    this.remainingBytes -= Buffer.byteLength(chunk);
    if (this.remainingBytes < 0) return;
    const at = this.times.now();
    const end = chunk.lastIndexOf("\n");
    if (end < 0) {
      this.stdout += chunk;
    } else {
      this.readResult(this.stdout + chunk.slice(0, end), at);
      this.stdout = chunk.slice(end + 1);
    }
    this.fragmentAt = at;
  }

  async finish(
    failure: QuotaError,
    session: { proc: SessionProcess; logTail?: LogTail },
    log: string,
    timeoutMs: number,
  ): Promise<QuotaError> {
    if (!(await waitForResident(session.proc, timeoutMs))) {
      Object.assign(failure, { treeKillUnconfirmed: true });
    }
    const stderr = observeWarmStderr(session.proc, this.times);
    try {
      if (session.logTail) {
        const appended = await session.logTail.flush();
        this.times.observeLog(appended);
        log = appendWarmLog(log, appended);
      }
    } catch (error) {
      // A capped log can still have a valid reset on stderr or in the result.
      if (!(error instanceof OutputLimitError)) throw error;
    }
    this.readResult(this.stdout, this.fragmentAt);
    return failure.withReset(detectQuota(log, stderr, this.terminalError, this.times));
  }
}
