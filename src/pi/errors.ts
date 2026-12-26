/** Only fixed, provider-authored diagnostics may reach the host. */
export class PiError extends Error {}

/** The error code that the Agent Client Protocol reserves for a missing sign-in. */
export const AUTH_REQUIRED = -32000;
export const SIGN_IN =
  "Antigravity is not signed in for Pi. In Pi CLI, run /login antigravity. On a Pi Roam host, run `npx -y @pymodel/antigravity-mcp pi-login`.";

const recovery = {
  shutdown:
    "Could not confirm Antigravity shutdown. Inspect running processes. After confirming exit, remove the matching empty pi-shutdown- file in AGY_PI_HOME before retrying.",
  reservation:
    "Cannot manage the private Antigravity session marker. Verify AGY_PI_HOME and its permissions.",
  abandoned:
    "Cannot confirm the previous Pi session is still supervised. Inspect running processes. After confirming exit, remove the abandoned pi-shutdown- file in AGY_PI_HOME before retrying.",
  inspection:
    "Cannot check for unresolved Antigravity shutdowns. Verify AGY_PI_HOME and its permissions.",
  unsaved:
    "Could not save the shutdown warning. Check all clients of this login and restart them only after verifying exit.",
  directory: "Cannot remove the private agy session directory.",
};
export type CleanupIssue = keyof typeof recovery;

export function recoveryMessage(issues: readonly CleanupIssue[]): string {
  return (["shutdown", "abandoned", "directory", "inspection", "unsaved", "reservation"] as const)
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
