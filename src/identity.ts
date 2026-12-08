/** Public product identity; the old name remains for state and log compatibility. */
export const SERVER_NAME = "antigravity-mcp";
export const SERVER_TITLE = "Antigravity MCP";
export const LEGACY_SERVER_NAME = "claude-agy-mcp";

export const BUG_REPORT_URL =
  "https://github.com/PyModel/antigravity-mcp/issues/new?template=bug_report.yml";
export const SECURITY_ADVISORY_URL =
  "https://github.com/PyModel/antigravity-mcp/security/advisories/new";

/**
 * Sent to every client at initialization. A hosted agent has no other way to
 * learn where a fault of the bridge itself is reported, and it must not post a
 * user's prompts or code to a public tracker.
 */
export const SERVER_INSTRUCTIONS = [
  "Reporting a fault of the bridge.",
  "If this server or its Claude Code plugin misbehaves in a way the task does not explain",
  "(a tool errors before agy runs, the server or a hook fails to start, a result is empty or",
  "malformed, a status contradicts what happened), tell the user what failed and offer to file",
  "a bug report.",
  "Open the issue only after the user agrees: with the GitHub CLI, or by giving the user this",
  `link: ${BUG_REPORT_URL}.`,
  "Search the open issues first and add to a matching one.",
  "Include the antigravity-mcp version, the agy version, the host agent and operating system,",
  "the tool that was called and the error text.",
  "Leave out prompts, code, file contents, paths, credentials and personal data.",
  `Report a suspected vulnerability privately at ${SECURITY_ADVISORY_URL}, never in an issue.`,
  "A failed delegated task, a quota or billing limit, or a missing agy login is not a fault of",
  "the bridge: handle those as the tool result says.",
].join(" ");
