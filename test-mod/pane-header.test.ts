// The pane header must not change layout as the sync age gains a digit:
// a flip at 9s -> 10s re-wraps the first row and moves everything below it.
import { expect, test } from "claude-code/testing";
import { headerLayout } from "../hooks/ui/pane-header.tsx";

function layoutAt(cols: number, ageMs: number, word = "live") {
  return headerLayout({
    cols,
    project: "antigravity-mcp",
    connection: { status: "connected" } as Parameters<typeof headerLayout>[0]["connection"],
    freshLook: { word, age: ageMs } as Parameters<typeof headerLayout>[0]["freshLook"],
  });
}

/** The parts of a layout that decide where its text sits. */
function shape(l: ReturnType<typeof layoutAt>) {
  return "layout" in l && l.layout
    ? {
        split: l.layout.split,
        left: l.layout.left,
        freshForm: l.layout.fresh.replace(/\d+/g, "N"),
      }
    : l;
}

test("the pane header keeps one layout at every width as the sync age goes from 9s to 10s", () => {
  for (let cols = 12; cols <= 120; cols += 1) {
    for (const word of ["live", "stale"]) {
      expect(shape(layoutAt(cols, 9_000, word)), `cols ${cols} ${word}`).toEqual(
        shape(layoutAt(cols, 10_000, word)),
      );
    }
  }
});
