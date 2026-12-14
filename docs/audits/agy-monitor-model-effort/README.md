# Proposal: show model and effort in the AGY monitor mod

Status: draft, 2026-12-14. Scope: `hooks/` (Claude Code mod) and one bridge-side check. No new bridge tool.

## Problem

The monitor shows a run's name, state and time. It does not show which model runs it or at what
effort. Today that fact lives only in the Details tab (`hooks/ui/run-facts.tsx:168-172`). A
supervisor watching `Issue #148 · investigate/…` cannot see that three legs run on
`gemini-4-neon-xhigh` without opening Details.

### Defect found while reading (fix first)

The bridge already sends per-leg models on a live fan-out run (`src/live-runs.ts:135-147`,
`fanout.legs[].model`). The mod drops them: `fromActiveRun` in `hooks/store.js:171-179` keeps only
`completed` and `total`. A running `delegate_many` therefore has no leg list and no leg models in
the mod. Finished runs keep legs (`completionMetadata`, `hooks/store.js:186-210`) but drop the
leg `model` field there too.

## Design

### 1. One source of truth: `modelBadge(task)` in `hooks/ui/look.js`

A pure function returns what every view prints. No view formats a model on its own.

```ts
type ModelBadge = {
  short: string; // "Neon XHigh"        (lists, band, header)
  full: string; // "Gemini 4 Neon (XHigh)" (Details, screen readers)
  effort?: string; // "XHigh"
  basis: "actual" | "planned" | "requested";
  failover?: string; // "Neon High → Flash" when requested ≠ actual
  legs?: { mixed: boolean; count: number }; // fan-out summary
};
```

Rules, in order:

1. **Which model.** `actualModel` (set only after a turn executed, `actualModelOf`) beats `model`
   (planned), which beats `requestedModel`. `basis` records which one won. A planned model
   prints dim; an actual model prints normal. Do not claim a model ran before evidence says so.
2. **Label.** Prefer the display name from the last full `agy_status` model inventory, if the
   snapshot carries it. Else derive from the ID: drop the vendor and version
   (`gemini-4-neon-xhigh` → `Neon`), and title-case the family. Unknown shapes print the
   sanitized ID, clipped. Never spawn a subprocess for a label: live polling stays zero-spawn.
3. **Effort.** Explicit `task.effort` wins. Else read the ID's effort suffix with the same
   vocabulary as `src/models.ts:12` (`low medium high xhigh max`). Print `Low Medium High XHigh
Max`. If the explicit effort and the ID suffix disagree, print the ID's suffix (that is what
   ran) and add the conflict to Details.
4. **Failover.** Only attempt evidence marks a failover: the record's `attempts` list or
   its `failover:` header line. A requested selector or label that resolves to a
   different ID (`gemini-neon@latest` → `gemini-4-neon-xhigh`) is normal resolution, not
   a failover. With evidence, `failover` is `"<requested short> → <actual short>"`, or
   `"→ <actual short>"` when no model was requested. Lists show only the actual short label plus a `↪`
   mark; the header and Details show the full arrow.
5. **Fan-out.** A parent with legs: all legs on one model → `3× Neon XHigh`. Mixed → `3 models`.
   No leg models yet → omit.
6. **Absent data.** Missing or unrecognized → no badge. Never print "unknown" in a list row.
7. **Safety.** Every string goes through `sanitizeText(…, 80)` and `clipCols`. Model IDs come
   from `agy` output: treat them as untrusted text, like titles.

### 2. Placement

Width budgets use the existing `displayWidth` logic. The badge is the first thing to go after the
run ID, and before the state word.

| Where                                            | Wide (≥ 60 cols)                                                                               | Narrow                                                  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Runs list row (`runs-list.tsx` `runRow`)         | `▌ Issue #148 · inv…  Neon XHigh  running  1m19s` — new 11-col model column, right of the name | Column hidden below 60 cols; name keeps the space       |
| Detail state line (`run-detail.tsx` `runHeader`) | `running · step 60 · 0/3 legs · Neon XHigh ×3 · 1m19s · 995f…`                                 | Drop order: run ID → activity age → badge → state stays |
| Fan-out legs (Activity tab, new block under NOW) | `1 Neon XHigh   running  step 23` per leg, leg state colored                                   | Leg label + state only                                  |
| Above-prompt band (`above-prompt.tsx`)           | `AGY · Issue #148 · Neon XHigh · running 1m19s`                                                | Badge dropped first                                     |
| Details tab (`run-facts.tsx`)                    | Keep requested / actual / planned / effort rows; add `Leg models` and an effort-conflict row   | unchanged                                               |

Mockup, pane at the screenshot's width:

```
AGY · antigravity-mcp  ● connected · last sync 1s ago
a: Active 1   t: Attention 0   c: Completed 0
──────────────────────────────────────────────────
▌ Issue #148 · investigate/…   3× Neon XHigh   running   1m19s
──────────────────────────────────────────────────
⠿ Issue #148 · investigate/robustness/optimise
running · step 60 · 0/3 legs · Neon XHigh ×3 · 1m19s · 995f
1: Activity  2: Output  3: Files  d: Details
NOW    Step 60 · task 2: tool
LEGS   1 Neon XHigh  running  step 21
       2 Neon XHigh  running  step 60
       3 Neon XHigh  running  step 18
```

Accessibility: screen readers get `badge.full` ("model Gemini 4 Neon, effort XHigh, actual"),
never glyphs like `×` or `↪`. Planned vs actual is said in words, not only by dim color.

### 3. Data changes

- `hooks/store.js` `fromActiveRun`: map `run.fanout.legs` to
  `{ label, status: state, model?, stepIndex?, tokens? }`, sanitized, capped at 8 legs (the
  `delegate_many` limit).
- `hooks/store.js` `completionMetadata`: keep `leg.model`.
- `hooks/store.d.ts`: add `model?`, `stepIndex?` to the leg type.
- Bridge (check, not assumed): confirm `liveRuns.update` patches leg `model` when routing picks a
  model after `begin`, and on failover. If not, set it there. Older bridges without leg models
  degrade to the parent badge, per the mod's capability rule.

### 4. Robustness checks

| Risk                               | Guard                                                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Model shown before it ran          | `basis` from `actualModelOf`; planned prints dim and is labeled in Details                                                  |
| Failover hides the requested model | `failover` arrow in header and Details; `↪` in list                                                                         |
| Stale model on a resumed session   | Badge recomputed every frame from the snapshot; no cached badge per run ID                                                  |
| Hostile or huge model string       | `sanitizeText` + `clipCols`; tested with ANSI, bidi and wide graphemes                                                      |
| Older bridge without fields        | Omit the badge; no "unknown" noise                                                                                          |
| Live polling cost                  | Label derivation is pure; inventory names only from the last full status                                                    |
| Width regressions                  | Badge drops before state and time; covered by the row-budget and scrolling host stubs                                       |
| Line limit                         | `monitor.tsx` is at 880 lines: put the badge in `look.js` and the legs block in `run-detail.tsx` or a new `fanout-legs.tsx` |

### 5. Tests (`npm run -s test:mod`)

- `modelBadge` table: actual / planned / requested; ID-derived label; inventory label; effort
  from field, from suffix, and in conflict; failover; fan-out same and mixed; absent; hostile text.
- `fromActiveRun` keeps live leg models (red-prove: revert the store change, test fails).
- `runRow` at 40, 59, 60 and 100 cols: column appears only at ≥ 60; state and time never cut
  before the badge.
- `runHeader` drop order at narrow widths; screen-reader text uses `full`.
- Band text with and without a badge; row-budget host (no `session.version`) and scrolling host.
- Bridge: `test/` case that a live fan-out snapshot carries each leg's model after routing and
  after a failover.

## Out of scope

Changing the model from the pane (that stays `set_model`), new status probes, and cost per model.
