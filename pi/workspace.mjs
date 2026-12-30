import { randomUUID } from "node:crypto";
import {
  assertWithinRoots,
  parseRoots,
  registerLocal,
  registerCommit,
  registerServices,
  registerForge,
  panel,
  question,
  objectives,
} from "../dist/pi-runtime.js";
import { registerDispatch } from "./dispatch.mjs";

function result(text) {
  return { content: [{ type: "text", text }], details: {} };
}

function models() {
  return [
    ...new Set(
      (process.env.PI_AGY_MODELS || "")
        .split(",")
        .map((id) => id.trim())
        .filter((id) => /^[\w.:-]+\/[\w./:@-]{1,180}$/.test(id)),
    ),
  ].slice(0, 4);
}

// A consultation can return 8,000 characters plus its excerpt marker.
// Reserve both replies and the section headings before asking for a draft.
const responsePrefix = (objective) => "\n\n" + objective + " response:\n";
const replySize = 8000 + "\n[excerpt]".length;
const reviewBudget = replySize + responsePrefix("challenge").length;
const briefBudget = 32000 - reviewBudget - replySize - responsePrefix("design").length;

async function fit(ctx, title, text, limit) {
  while (text && text.length > limit) {
    text = await ctx.ui.editor(`${title}: shorten to ${limit} characters or cancel`, text);
  }
  return text?.trim() ? text : undefined;
}

function advisors(pi, allowed, history, notes) {
  const jobs = new Map();
  const clear = () => {
    for (const job of jobs.values()) job.controller.abort();
    jobs.clear();
  };
  pi.on("session_shutdown", clear);
  pi.on("session_start", clear);
  const tool = {
    name: "agy_panel",
    label: "Consult models",
    description:
      "Consult configured models on explicit text only. Inspect choices with list, use ask with text and optional models (first synthesizes). Check or stop a background job by id. No project tools or automatic transcript sharing.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["list", "ask", "check", "stop"] },
        models: {
          type: "array",
          items: { type: "string", enum: allowed },
          minItems: 1,
          maxItems: 4,
          uniqueItems: true,
        },
        objective: { type: "string", enum: objectives },
        text: { type: "string", minLength: 1, maxLength: 32000 },
        background: { type: "boolean" },
        id: { type: "string", maxLength: 64 },
      },
    },
    async execute(_id, args, signal, update, ctx) {
      if (!ctx.isProjectTrusted()) throw new Error("Trust this project in Pi first.");
      if (args.action === "list")
        return result(
          JSON.stringify({
            models: allowed,
            jobs: Array.from(jobs, ([id, { state }]) => ({ id, state })),
          }),
        );
      if (args.action === "check" || args.action === "stop") {
        const job = jobs.get(args.id);
        if (!job) throw new Error("Unknown consultation in this session.");
        if (args.action === "stop" && job.state === "running") job.controller.abort();
        return result(job.controller.signal.aborted ? "Cancelled" : (job.text ?? job.state));
      }
      assertWithinRoots([ctx.cwd], parseRoots(process.env.AGY_ALLOWED_ROOTS));
      if (process.env.PI_OFFLINE === "1") throw new Error("Offline mode.");
      const selected = args.models ?? allowed;
      const prompt = question(args.objective ?? "consult", args.text);
      const registry = ctx.modelRegistry;
      const inventory = registry.getAvailable();
      const chosen = new Map(
        selected.map((name) => {
          const model = inventory.find((m) => m.provider + "/" + m.id === name);
          if (!allowed.includes(name) || !model)
            throw new Error("Choose an available configured model.");
          return [name, model];
        }),
      );
      if (!selected.length || selected.length > 4 || chosen.size !== selected.length)
        throw new Error("Invalid panel.");
      if (
        !ctx.hasUI ||
        !(await ctx.ui.confirm(
          "Send text to " + selected.join(", ") + "?",
          prompt +
            (selected.length > 1
              ? "\n\nThe first model will also receive the other replies."
              : "") +
            (args.background ? "\nRun in background." : ""),
          { signal },
        ))
      )
        throw new Error("Consultation requires approval.");
      signal?.throwIfAborted();
      const controller = new AbortController();
      const signals = [controller.signal, AbortSignal.timeout(300000)];
      if (signal && !args.background) signals.push(signal);
      const deadline = AbortSignal.any(signals);
      const consult = async (key, text, signal) => {
        signal.throwIfAborted();
        const stream = registry.streamSimple(
          chosen.get(key),
          { messages: [{ role: "user", content: text, timestamp: Date.now() }] },
          // Pi derives provider session headers from this ID. Keep each transcript isolated.
          { signal, maxTokens: 2048, sessionId: randomUUID() },
        );
        const message = await stream.result();
        if (!["stop", "length"].includes(message.stopReason))
          throw new Error("Consultation failed.");
        return message.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
      };
      if (!args.background)
        return result(
          await panel(selected, prompt, consult, deadline, (text) => update?.(result(text))),
        );
      if ([...jobs.values()].filter((job) => job.state === "running").length >= 3)
        throw new Error("Three consultations are already running.");
      if (jobs.size >= 12) {
        const oldest = [...jobs].find(([, job]) => job.state !== "running");
        jobs.delete(oldest[0]);
      }
      const id = randomUUID();
      const job = { controller, state: "running" };
      jobs.set(id, job);
      void panel(selected, prompt, consult, deadline)
        .then(
          (text) => {
            job.state = "completed";
            job.text = text;
          },
          () => {
            job.state = controller.signal.aborted ? "cancelled" : "failed";
          },
        )
        .finally(() => {
          if (jobs.has(id) && ctx.hasUI) ctx.ui.notify("Consultation " + id + " " + job.state);
        });
      return result(id);
    },
  };
  pi.registerTool(tool);
  pi.registerCommand("agy-design", {
    description: "Draft a specification, challenge it independently and resolve the findings",
    async handler(args, ctx) {
      if (!ctx.hasUI || !ctx.isProjectTrusted()) return;
      const brief = args.trim() || (await ctx.ui.editor("Requirements", ""));
      if (!brief) return;
      const [lead, reviewer = lead] = allowed;
      try {
        let material = await fit(ctx, "Requirements", brief, briefBudget);
        if (!material) return;
        for (const [objective, model] of [
          ["design", lead],
          ["challenge", reviewer],
          ["reconcile", lead],
        ]) {
          const response = await tool.execute(
            "",
            { action: "ask", models: [model], objective, text: material },
            ctx.signal,
            undefined,
            ctx,
          );
          const [reply] = JSON.parse(response.content[0].text);
          const draft = await ctx.ui.editor("Review " + objective + " response", reply.text);
          if (!draft?.trim()) return;
          if (objective === "reconcile") {
            pi.sendMessage({ customType: "agy-design", content: draft, display: true });
            const key = await ctx.ui.input("Save a local draft under which key? Cancel to skip.");
            if (key?.trim()) {
              const saved = await notes.execute(
                "",
                { action: "save", key, text: draft, phase: "draft" },
                ctx.signal,
                undefined,
                ctx,
              );
              ctx.ui.notify(saved.content[0].text, "info");
            }
          } else {
            const prefix = responsePrefix(objective);
            const reserve = objective === "design" ? reviewBudget : 0;
            const limit = 32000 - reserve - material.length - prefix.length;
            const edited = await fit(ctx, "Review " + objective + " response", draft, limit);
            if (!edited) return;
            material += prefix + edited;
          }
        }
      } catch (error) {
        ctx.ui.notify(error.message, "warning");
      }
    },
  });
  pi.registerCommand("agy-review", {
    description: "Preview and review the staged or unstaged patch with configured models",
    async handler(_, ctx) {
      if (!ctx.hasUI || !ctx.isProjectTrusted()) return;
      const action = await ctx.ui.select("Changes", [
        "staged",
        "diff",
        "staged_changes",
        "changes",
      ]);
      if (!action) return;
      try {
        const snapshot = await history.execute("", { action }, ctx.signal, undefined, ctx);
        const patch = snapshot.content[0].text;
        if (patch === "No changes.") return ctx.ui.notify(patch, "info");
        const review = await tool.execute(
          "",
          { action: "ask", objective: "critique", text: patch },
          ctx.signal,
          undefined,
          ctx,
        );
        pi.sendMessage({ customType: "agy-review", content: review.content, display: true });
      } catch (error) {
        ctx.ui.notify(error.message, "warning");
      }
    },
  });
  pi.registerCommand("agy-panel", {
    description: "Choose independent models and a review objective for supplied text",
    async handler(args, ctx) {
      if (!ctx.hasUI) return;
      const objective = await ctx.ui.select("Objective", objectives);
      if (!objective) return;
      const text = args.trim() || (await ctx.ui.editor("Material", ""));
      if (!text) return;
      const choice = await ctx.ui.select(
        "Model",
        allowed.length > 1 ? ["All configured models", ...allowed] : allowed,
      );
      if (!choice) return;
      try {
        const response = await tool.execute(
          "",
          { action: "ask", models: allowed.includes(choice) ? [choice] : allowed, objective, text },
          ctx.signal,
          undefined,
          ctx,
        );
        pi.sendMessage({ customType: "agy-opinion", content: response.content, display: true });
      } catch (error) {
        ctx.ui.notify(error.message, "warning");
      }
    },
  });
}

export function registerWorkspace(pi) {
  const roots = parseRoots(process.env.AGY_ALLOWED_ROOTS);
  let history;
  let notes;
  const host = {
    registerTool(tool) {
      const scoped = {
        ...tool,
        async execute(id, args, signal, update, ctx) {
          if (!ctx.isProjectTrusted()) throw new Error("Trust this project in Pi first.");
          assertWithinRoots([ctx.cwd], roots);
          return tool.execute(id, args, signal, update, ctx);
        },
      };
      if (tool.name === "project_history") history = scoped;
      if (tool.name === "project_notes") notes = scoped;
      pi.registerTool(scoped);
    },
  };
  registerLocal(host);
  registerCommit(host);
  registerServices(host);
  registerForge(host);
  registerDispatch(pi);
  const allowed = models();
  if (allowed.length && process.env.PI_OFFLINE !== "1") advisors(pi, allowed, history, notes);
}
