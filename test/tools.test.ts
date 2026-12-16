import { describe, it, expect } from "vitest";
import { TOOLS, modeFor, resolveFiles } from "../src/tools.js";

describe("TOOLS", () => {
  it("defines the thirteen tools", () => {
    expect(TOOLS.map((t) => t.name).sort()).toEqual([
      "adversarial_review",
      "agy_status",
      "analyze_files",
      "cancel_run",
      "deep_search",
      "delegate",
      "delegate_many",
      "follow_up",
      "get_run",
      "list_runs",
      "set_model",
      "steer_run",
      "web_lookup",
    ]);
  });

  it("keeps every read-only tool in plan mode, whatever the caller asks for", () => {
    const readOnly = TOOLS.filter((t) => t.privilege === "read-only");
    expect(readOnly.length).toBeGreaterThan(0);
    for (const t of readOnly) {
      expect(modeFor(t, true)).toBe("plan");
      expect(modeFor(t, undefined)).toBe("plan");
    }
  });

  it("only delegate and follow_up let the caller ask for write access", () => {
    const callerChooses = TOOLS.filter((t) => t.privilege === "caller-chooses")
      .map((t) => t.name)
      .sort();
    expect(callerChooses).toEqual(["delegate", "follow_up"]);
    for (const name of callerChooses) {
      const tool = TOOLS.find((t) => t.name === name)!;
      expect(modeFor(tool, true)).toBe("accept-edits");
      expect(modeFor(tool, undefined)).toBe("plan");
    }
  });

  it("declares a model chain for every tool that picks its own model", () => {
    for (const t of TOOLS) {
      // follow_up reuses the model of the session it continues; control/status
      // tools never reach agy at all, so none of them declares a chain.
      if (
        [
          "follow_up",
          "agy_status",
          "set_model",
          "get_run",
          "list_runs",
          "cancel_run",
          "steer_run",
        ].includes(t.name)
      )
        expect(t.chain).toBeUndefined();
      else expect(t.chain?.length).toBeGreaterThan(0);
    }
  });
});

describe("resolveFiles", () => {
  it("resolves relative paths against cwd, keeps absolute", () => {
    expect(resolveFiles(["a.ts", "/abs/b.ts"], "/repo")).toEqual(["/repo/a.ts", "/abs/b.ts"]);
  });
});

describe("prompt templates", () => {
  const get = (name: string) => TOOLS.find((t) => t.name === name)!;

  it("analyze_files lists absolute paths and the question", () => {
    const p = get("analyze_files").buildPrompt(
      { files: ["x.log"], question: "find errors" },
      "/repo",
    );
    expect(p).toContain("/repo/x.log");
    expect(p).toContain("find errors");
    expect(p).toMatch(/file:line/);
  });

  it("adversarial_review accepts inline content", () => {
    const p = get("adversarial_review").buildPrompt(
      { content: "plan text", focus: "security" },
      "/repo",
    );
    expect(p).toContain("plan text");
    expect(p).toContain("security");
    expect(p).toMatch(/severity/i);
  });

  it("adversarial_review states the content-or-files rule in its schema", () => {
    const t = get("adversarial_review");
    expect(t.schema.safeParse({}).success).toBe(false);
    expect(t.schema.safeParse({ content: "plan" }).success).toBe(true);
    expect(t.schema.safeParse({ files: ["a.ts"] }).success).toBe(true);
    expect(() => t.buildPrompt({}, "/repo")).toThrow(/content.*files/i);
  });

  it("follow_up passes the question through verbatim", () => {
    const args = { session_id: "sess-1", question: "and then?" };
    expect(get("follow_up").buildPrompt(args, "/repo")).toBe("and then?");
  });

  it("rejects unsupported recovery options before dispatch", () => {
    const schema = get("follow_up").schema;
    const single = { resume_run_id: "run_one" };
    const list = { resume_run_ids: ["run_one"] };
    const state = { resume_state: "paused" };
    for (const mode of [single, list, state]) {
      for (const option of [
        { after: ["run_previous"] },
        { idempotency_key: "once" },
        { dirs: ["src"] },
      ]) {
        expect(() => schema.parse({ ...mode, ...option })).toThrow(Object.keys(option)[0]);
      }
    }
    expect(() => schema.parse({ ...single, limit: 1 })).toThrow("limit");
    expect(() => schema.parse({ ...list, cwd: "." })).toThrow("cwd");
    expect(() => schema.parse({ ...state, output_path: "out" })).toThrow("output_path");
    expect(() => schema.parse({ ...list, background: false })).toThrow("background");
    expect(schema.safeParse({ ...single, background: true, title: "Resume" }).success).toBe(true);
    expect(schema.safeParse({ ...state, cwd: ".", dry_run: true, limit: 1 }).success).toBe(true);
    expect(
      schema.safeParse({ session_id: "s", question: "Next?", after: ["run_one"] }).success,
    ).toBe(true);
  });

  it("delegate passes the prompt through verbatim", () => {
    expect(get("delegate").buildPrompt({ prompt: "do x" }, "/repo")).toBe("do x");
  });
});
