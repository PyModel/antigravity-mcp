// Types for the mod's pure parser (hooks/parser.js), for the repo's Vitest suites.

export declare const PLUGIN_NAME: string;
export declare const PANE_ID: string;
export declare const MOD_SCHEMA_VERSION: number;
export declare const TASK_TOOLS: Set<string>;
export declare const AGY_TOOL_NAMES: string[];
export declare const AGY_TOOL_RE: RegExp;

export interface ParsedChangedFile {
  code: string;
  path: string;
  gitignored?: boolean;
}

export interface ParsedHeader {
  resumed?: boolean;
  requestedSession?: string;
  requestedModel?: string;
  effort?: string;
  next?: string;
  retry?: string;
  resumable?: string;
  route?: string;
  steering?: string;
  deadline?: number;
  lastStep?: number;
  numTurns?: number;
  warning?: string;
  nonce: string;
  warm: boolean;
  usageIncomplete: boolean;
  deniedActions: number;
  deniedNames: string[];
  redactions: number;
  timedOut: boolean;
  model?: string;
  runId?: string;
  runState?: string;
  runTool?: string;
  title?: string;
  cwd?: string;
  readOnly?: { enforced: boolean; reason?: string };
  sessionId?: string;
  tokens?: number;
  truncatedFrom?: number;
  failover?: string;
  note?: string;
  finishedReason?: string;
  writeScope?: string;
  queuePosition?: number;
  deduplicated?: boolean;
  fanout?: { answered: number; total: number };
  wroteInReadOnlyMode?: boolean;
  scopeViolation?: boolean;
  error?: string;
  files?: { total: number; truncated: boolean; reason?: string; list: ParsedChangedFile[] };
}

export declare function redactSecrets(text: string): string;
export declare function parseAgyToolName(fullName: string): { tool: string; server: string } | null;
export declare function sanitizeText(value: unknown, maxLen?: number): string;
export declare function truncateCols(text: unknown, maxCols: number): string;
export declare function clipCols(text: unknown, maxCols: number): string;
export declare function clipStart(text: unknown, maxCols: number): string;
export declare function graphemesOf(text: string): string[];
export declare function cellWidth(grapheme: string): number;
export declare function displayWidth(text: string): number;
export declare function splitCellChunk(text: string, maxCols: number): [string, string];
export declare function fitCols(text: string, width: number): string;
export declare function neutralizeOutput(
  raw: string,
  opts?: { maxChars?: number; maxLines?: number; maxLineCols?: number },
): { lines: string[]; cutLines: number; cutChars: number; clippedRows?: number };
export declare function formatTokens(count: number): string;
export declare function formatTokensOrUnknown(count: number | undefined, known?: boolean): string;
export declare function formatElapsed(ms: number): string;
export declare function formatClock(epochMs: number): string;
export declare function extractTextFromResult(raw: unknown): string;
export declare function runRecordOf(raw: unknown): { text: string; header: ParsedHeader | null };
export declare function structuredCandidates(raw: unknown): Record<string, unknown>[];
export declare function extractStructuredContent(raw: unknown): Record<string, unknown> | null;
export declare function describeUnrecognizedStatus(raw: unknown): string;
export declare function taskLabelFromInput(tool: string, input: Record<string, unknown>): string;
export declare function taskTitleFromInput(input: Record<string, unknown>): string | null;
export declare function taskPromptFromInput(input: Record<string, unknown>): {
  prompt: string;
  promptTruncated: boolean;
};
export declare function parseNonceHeader(rawText: string): ParsedHeader | null;
export declare function extractFencedOutput(
  rawText: string,
  nonce: string | undefined,
): { partial: boolean; text: string } | null;
