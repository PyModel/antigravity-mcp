const routes = {
  start: "delegate",
  continue: "follow_up",
  inspect: "get_run",
  recent: "list_runs",
  pause: "cancel_run",
  stop: "cancel_run",
  guide: "steer_run",
  resume: "follow_up",
  council: "delegate_many",
  review: "adversarial_review",
  lookup: "web_lookup",
};

export function dispatchArgs(args, cwd) {
  const { action, text, id, model, background } = args;
  if (!Object.hasOwn(routes, action)) throw new Error("Unknown operation.");
  if (["inspect", "pause", "stop", "guide", "resume", "continue"].includes(action) && !id)
    throw new Error("Specify a run ID, or a session ID for continue.");
  if (
    ["start", "continue", "guide", "council", "review", "lookup"].includes(action) &&
    !text?.trim()
  )
    throw new Error("Supply text.");
  const routing = { cwd, ...(model ? { model } : {}), ...(background ? { background } : {}) };
  switch (action) {
    case "start":
      return { ...routing, prompt: text };
    case "review":
      return { ...routing, content: text };
    case "lookup":
      return { ...routing, query: text };
    case "council":
      return { cwd, prompt: text, ...(args.models ? { models: args.models } : {}) };
    case "continue":
      return {
        session_id: id,
        question: text,
        ...(model ? { model } : {}),
        ...(background ? { background } : {}),
      };
    case "resume":
      return {
        resume_run_id: id,
        ...(text ? { question: text } : {}),
        ...(background ? { background } : {}),
      };
    case "recent":
      return { cwd };
    case "inspect":
      return { run_id: id, wait_sec: args.wait ?? 0 };
    case "guide":
      return { run_id: id, message: text };
    case "pause":
      return { run_id: id, pause: true };
    case "stop":
      return { run_id: id };
  }
}

export function registerDispatch(pi) {
  pi.registerTool({
    name: "agy_work",
    label: "Bridge task",
    description:
      "Use the configured Antigravity MCP connection. Start a read-only task, continue by session ID, inspect/pause/resume/guide/stop by run ID, list recent jobs, consult a council, review supplied content or look up a query. Use a regular tool-capable Pi model.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: Object.keys(routes) },
        text: { type: "string", minLength: 1, maxLength: 64000 },
        id: { type: "string", minLength: 1, maxLength: 512 },
        model: { type: "string", description: "For start, continue or review." },
        models: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 4,
          description: "For council.",
        },
        background: {
          type: "boolean",
          description: "For start, continue, resume, review or lookup.",
        },
        wait: {
          type: "integer",
          minimum: 0,
          maximum: 120,
          description: "Seconds to wait on inspect.",
        },
      },
    },
    reachesTools: () => ["mcp__antigravity"],
    async execute(_, args, signal, update, ctx) {
      if (process.env.PI_OFFLINE === "1" || !ctx.isProjectTrusted())
        throw new Error("Use a trusted online session.");
      const target = "mcp__antigravity__" + routes[args.action];
      const params = dispatchArgs(args, ctx.cwd);
      signal?.throwIfAborted();
      const { result, isError } = await ctx.executeTool(target, params, {
        signal,
        onUpdate: update,
      });
      if (isError)
        throw new Error(
          result.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n") || "Check the antigravity MCP connection.",
        );
      return result;
    },
  });
}
