/** Only fixed, provider-authored diagnostics may reach the host. */
export class PiError extends Error {}

const recovery = {
  shutdown: "Could not confirm Antigravity shutdown. Inspect running processes before retrying.",
  directory: "Cannot remove the private agy session directory.",
};
export type CleanupIssue = keyof typeof recovery;

export function recoveryMessage(issues: readonly CleanupIssue[]): string {
  return (["shutdown", "directory"] as const)
    .filter((key) => issues.includes(key))
    .map((key) => recovery[key])
    .join(" ");
}

/** Cleanup failures remain actionable even after cancellation. */
export class PiCleanupError extends PiError {
  constructor(readonly issues: readonly CleanupIssue[]) {
    super(recoveryMessage(issues));
  }
}
