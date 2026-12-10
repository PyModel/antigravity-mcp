/**
 * Which scroll moves this mod asked for.
 *
 * `$.ui.scroll` raises `ui.scroll` under the plugin's own origin, exactly as
 * a person's wheel or keys raise it under theirs. The monitor needs to tell
 * the two apart: its own move follows or restores a reading position, while
 * any other move means someone is reading and following must pause.
 */
let ownScroll = false;

export function markOwnScroll(): void {
  ownScroll = true;
}

/** True once per scroll this mod asked for; false for every other move. */
export function takeOwnScroll(): boolean {
  const mine = ownScroll;
  ownScroll = false;
  return mine;
}
