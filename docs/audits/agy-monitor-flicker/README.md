# Root cause: Claude Code screen flickers and jumps while an AGY run is active

Status: analysis + fix design, 2026-12-14. Code read at `main` `db6ebc9`. Not yet reproduced with a
frame recorder; see "Proof plan".

## Done in `fix/mod-flicker` (step 1)

- Transcript rows (`hooks/ui/tool-rows.js`) no longer animate. Before, a running call row with the
  pane closed asked for 10 plugin-wide `ui.render` redraws a second (measured in
  `test-mod/transcript-stability.test.ts`: 10 per second on `main`, 0 after).
- Every footer is one truncating line, so growing time or step text cannot change a row's height.
- A dispatched row that has scrolled away shows no step, time or tokens. It changes only when its
  run changes state or a fan-out leg settles.

Still open, waiting on the owner's A/B result (`motion: false` vs on): moving the band and pane
animation into a `Client`, and keeping the band row in place between runs.

## Symptom

While any AGY run is active, the whole terminal (transcript, spinner line, status line, side pane)
flickers and content jumps. It stops when no run is active.

## Root cause (primary): a global 10 Hz `ui.render` invalidation

`scheduleAnimFrame` (`hooks/poller.js:306-321`) calls `$.ui.invalidate("ui.render")` every
`ANIM_REDRAW_MS` = 100 ms (`hooks/ui/shimmer.js:24`) while anything animates. Three surfaces
schedule it: the pane (`hooks/ui/monitor.tsx:741`), the above-prompt band
(`hooks/ui/above-prompt.tsx:146`), and running AGY tool rows (`hooks/ui/tool-rows.js`).

The host contract (`.claude-plugin/types/claude-code/index.d.ts`, `ui.invalidate`) says the call
"draws the instances this plugin may draw again". It is not scoped to the animated element. This
mod hooks four components (`hooks/register.js:419-437`):

| Hook                           | What a 10 Hz re-run does                                                                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Spinner`                      | Rewrites Claude Code's own spinner props (`suffix: " · agy 1 running"`). The spinner line belongs to the host, not the mod.                                                                          |
| `ToolUse` (every AGY tool row) | Re-runs for **every** AGY tool row in the transcript, finished ones in scrollback included. Each re-run awaits `next(e)` and `loadTasks($)`. Running rows change text each frame (shimmer, elapsed). |
| `AbovePrompt`                  | Redraws the band between transcript and prompt.                                                                                                                                                      |
| `Pane`                         | Redraws the side pane.                                                                                                                                                                               |

So ten times a second the host must re-lay out transcript rows, the spinner line and the band, not
only the pane. On the main-screen renderer, a change to a row that has scrolled above the live
region forces a clear and full repaint: that is the flicker. A change of row height in the live
region moves everything below it: that is the jump.

## Contributing causes (make each repaint visible as a jump)

1. **Width-changing text in host rows.** The spinner suffix and the ToolUse footer carry elapsed
   time (`59s` → `1m0s` → `1m19s`). A wider string can wrap to one more row at the next frame.
2. **Rows that appear and disappear.** The band returns `next(e)` (no band) when nothing is active
   (`above-prompt.tsx:98`) and a row when a run starts. Attention and refused-call states add or
   drop text. Each change shifts the prompt and the status line by one row.
3. **Multiple animation owners, one global switch.** Pane, band and tool rows each decide on their
   own to animate. Any one of them keeps the whole-plugin invalidation running. The ToolUse row
   pauses when the pane is open (`tool-rows.js:198-201`), but the band does not.
4. **Animation ignores window focus.** The host exposes `isWindowFocused` and `isMotionReduced` to
   `Client` surfaces. The current path cannot read them, so it animates while nobody looks.
5. **Poll writes (confirmed).** `writeSnapshot` (`hooks/state.js:85-87`) replaces the snapshot atom
   on every 2 s poll (`poller.js:53`) with no equality check. `patchFreshness` also writes
   `lastSuccessAt`, which differs every poll. `Spinner` and `ToolUse` read both atoms, so the host
   re-runs all four hooks every 2 s even when no run changed.

## Fix design

Principle: the mod may redraw only what changed, and only its own region, at the lowest rate that
shows progress. Host-owned rows (spinner, transcript tool rows) never animate.

1. **Remove the global animation invalidation.** Delete the `scheduleAnimFrame` →
   `$.ui.invalidate("ui.render")` path.
2. **Animate inside a `Client`.** Put the spinner and shimmer in a small surface module
   (`<Client key="agy-anim" module="./ui/anim-client.tsx" />`) used only by the pane header and the
   band. It runs `surface.every(100, …)` and `setState`, which redraws that instance alone. It holds
   still when `!surface.isWindowFocused` or `surface.isMotionReduced`. Fallback where `Client` is
   absent (older host, non-terminal surface): a static glyph, no timer.
3. **Host rows go static.** The `Spinner` suffix and the `ToolUse` footer show state and a coarse
   time only: no shimmer. Update their text on data change, not per frame.
4. **Stable geometry.**
   - Elapsed text in fixed-width columns (`padStartTo`, as `runs-list.tsx` already does): `0m59s`,
     `1m00s`.
   - The band reserves its row while the session has had any AGY run, and clears its text instead
     of removing the row. It is removed only after the run list is idle for a grace period
     (for example 30 s).
   - ToolUse footers are one row, `truncate-end`, never wrapping.
5. **Invalidate on change only.** In the poller, compare the new snapshot (stable fields: state,
   step, tokens, legs) with the stored one. Skip the `$.state` write when equal. Re-render through
   the state read, not through `invalidate`.
6. **One animation owner.** A single `animationWanted()` decision in one module: at most one
   animated surface at a time (the pane if shown, else the band). Tool rows never animate.

## Proof plan

| Check                                                                                                   | Red-proof                                                                           |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| No `$.ui.invalidate("ui.render")` while a run is active and nothing changed                             | Stub host counts invalidations over 5 s of fake clock; current code ≈ 50, fixed = 0 |
| `Spinner` and `ToolUse` hooks re-run only on data change                                                | Count hook calls across 20 frames with an unchanged snapshot                        |
| Row count of band, footer and pane header is identical across frames and across the 59 s → 1 m boundary | Render at `now` = 59 s and 60 s; assert equal rows and widths                       |
| Poll with an equal snapshot writes no state                                                             | Spy on state write                                                                  |
| Animation holds still when the window is unfocused or motion is reduced                                 | `Client` stub with those flags                                                      |
| Manual: record the terminal (asciinema) with one 3-minute run, before and after                         | Count full-screen clears (`\e[2J` / `\e[3J`) in the cast                            |

Run `npm run -s test:mod` and `npm run check:lines` after each step. `hooks/ui/monitor.tsx` is at
880 lines: put the `Client` module in its own file.

## Open questions

- Does this host version support `Client` inside `AbovePrompt` and `Pane`? Check
  `$.session.version()` / feature detection, per the mod's capability rule, and keep the static
  fallback.
- Freshness: keep `lastSuccessAt` in a separate atom that only the pane header reads, so host-row
  hooks stop re-running on every poll.
