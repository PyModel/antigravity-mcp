import { homedir, tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { isStrictlyInside } from "../src/confine.js";
import { cacheDir } from "../src/cooldown-store.js";
import { configDir } from "../src/preferences.js";

describe("the suite keeps out of the developer's own state", () => {
  it.each([
    ["cache", cacheDir()],
    ["config", configDir()],
  ])("the default %s directory is a temporary one", (_name, dir) => {
    expect(isStrictlyInside(dir, tmpdir())).toBe(true);
    expect(dir.startsWith(`${homedir()}/.`)).toBe(false);
  });
});
