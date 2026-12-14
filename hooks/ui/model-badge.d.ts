// Types for hooks/ui/model-badge.js, for the mod's views and the repo's Vitest suites.

export interface LegSummary {
  mixed: boolean;
  count: number;
  text: string;
}

export interface ModelBadge {
  /** `Neon XHigh`: lists, band and header. */
  short: string;
  /** The listed display name or sanitized ID: Details and screen readers. */
  full: string;
  effort: string;
  /** `actual`: a turn ran on it. `planned` or `requested`: nothing ran yet. */
  basis: "actual" | "planned" | "requested";
  /** `Neon High → Flash` when the run failed over to another model. */
  failover?: string;
  /** `requested High, ran XHigh` when the stated effort and the model differ. */
  conflict?: string;
  legs?: LegSummary;
}

export declare function parseModelId(id: unknown): { family: string; effort: string };
export declare function modelBadge(task: unknown, inventory?: unknown): ModelBadge | null;
export declare function legSummary(task: unknown): LegSummary | null;
export declare function legModel(leg: unknown): string;
export declare function spokenBadge(badge: ModelBadge | null): string;
