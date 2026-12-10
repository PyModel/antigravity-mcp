/**
 * Which scroll moves this mod asked for.
 *
 * `$.ui.scroll` raises `ui.scroll` under the plugin's own origin, exactly as
 * a person's wheel or keys raise it under theirs. The monitor needs to tell
 * the two apart: its own move follows or restores a reading position, while
 * any other move means someone is reading and following must pause.
 */
let ownScroll = 0;
let issued = 0;

/** Marks the next `ui.scroll` as this mod's own and returns its token. */
export function markOwnScroll(): number {
  issued += 1;
  ownScroll = issued;
  return issued;
}

/** Drops a marker that never reached the engine, unless a newer one replaced it. */
export function clearOwnScroll(token: number): void {
  if (ownScroll === token) ownScroll = 0;
}

/** True once per scroll this mod asked for; false for every other move. */
export function takeOwnScroll(): boolean {
  const mine = ownScroll !== 0;
  ownScroll = 0;
  return mine;
}
