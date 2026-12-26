/** Only fixed, provider-authored diagnostics may reach the host. */
export class PiError extends Error {}

/** Cleanup failures remain actionable even after cancellation. */
export class PiCleanupError extends PiError {}
