import type { EngineInterface } from "claude-code";

export const TIMED_OUT = Symbol("timed-out");

/** Races `promise` against a `$.clock.after` deadline, as the poll loop does. */
export async function withDeadline<T>(
  $: EngineInterface,
  promise: Promise<T>,
  ms: number,
): Promise<T | typeof TIMED_OUT> {
  let resolveDeadline: (value: typeof TIMED_OUT) => void = () => {};
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    resolveDeadline = resolve;
  });
  const handle = $.clock.after(ms, () => resolveDeadline(TIMED_OUT));
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    handle.cancel();
  }
}
