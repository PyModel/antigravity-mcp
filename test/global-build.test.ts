import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import type { TestProject } from "vitest/node";
import setup from "./global-build.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
const build = vi.mocked(execFileSync);

afterEach(() => {
  vi.unstubAllEnvs();
  build.mockReset();
});

type Rerun = Parameters<TestProject["onTestsRerun"]>[0];
function fakeProject() {
  const handlers: Rerun[] = [];
  const project = { onTestsRerun: (h: Rerun) => void handlers.push(h) } as unknown as TestProject;
  const rerun = (of: unknown) => Promise.all(handlers.map((h) => h([{ project: of }] as never)));
  return { project, rerun };
}

it("builds once at startup, and again only when an e2e file reruns", async () => {
  vi.stubEnv("AGY_E2E_SKIP_BUILD", "");
  const { project, rerun } = fakeProject();
  setup(project);
  expect(build).toHaveBeenCalledTimes(1);
  await rerun({ name: "unit" });
  expect(build).toHaveBeenCalledTimes(1);
  await rerun(project);
  expect(build).toHaveBeenCalledTimes(2);
});

it("can build on a rerun after the first build failed", async () => {
  vi.stubEnv("AGY_E2E_SKIP_BUILD", "");
  build.mockImplementationOnce(() => {
    throw new Error("syntax error");
  });
  const { project, rerun } = fakeProject();
  expect(() => setup(project)).toThrow("syntax error");
  await rerun(project);
  expect(build).toHaveBeenCalledTimes(2);
});
