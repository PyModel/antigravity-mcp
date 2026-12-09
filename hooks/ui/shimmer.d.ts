// Types for the mod's pure spinner/shimmer helper (hooks/ui/shimmer.js), for Vitest suites.

export declare const ANIM_STEP_MS: number;
export declare const ANIM_REDRAW_MS: number;
export declare const ORBIT_FRAMES: readonly string[];
export declare const BRAILLE_FRAMES: readonly string[];
export declare const BASE_RGB: readonly [number, number, number];
export declare const PEAK_RGB: readonly [number, number, number];
export declare const DOT_RGB: readonly [number, number, number];
export declare const SHIMMER_BASE_COLOR: string;
export declare const SHIMMER_PEAK_COLOR: string;
export declare const SPINNER_COLOR: string;
export declare const SHIMMER_RADIUS: number;
export declare const SHIMMER_GAMMA: number;
export declare const SHIMMER_SPEED: number;
export declare const SHIMMER_LEAD_IN: number;
export declare const SHIMMER_SPAN_PAD: number;
export declare const SPINNER_WIDTH: number;

export interface ShimmerRun {
  text: string;
  color: string;
}

export interface ShimmerRunOptions {
  offsetCols?: number;
  spanCols?: number;
  radius?: number;
  bold?: boolean;
}

export declare function animStep(now: number): number;
export declare function brailleFrame(now: number): string;
export declare function shimmerCenter(now: number, spanCols: number): number;
export declare function shimmerColorAt(col: number, center: number, radius?: number): string;
export declare function shimmerRuns(
  text: string,
  now: number,
  opts?: ShimmerRunOptions,
): ShimmerRun[];
export declare function spinnerNode<T>(
  Text: (props: { color: string; children: string[] }) => T,
  now: number,
  suffix?: string,
): T;
export declare function shimmerNodes<T>(
  Text: (props: { color: string; bold?: boolean; children: string[] }) => T,
  text: string,
  now: number,
  opts?: ShimmerRunOptions,
): T[];
export declare function shimmerLineNodes<T>(
  Text: (props: Record<string, unknown>) => T,
  items: Array<Record<string, unknown> & { text: string; shimmer?: boolean }>,
  now: number,
  opts?: { spanCols?: number; radius?: number; spinner?: boolean | string },
): T[];
