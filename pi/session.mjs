import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir } from "node:fs/promises";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const fields = ["input", "output", "cacheRead", "cacheWrite"];
const clean = (s) =>
  String(s)
    .replace(/[\p{C}]/gu, "")
    .slice(0, 80);
const count = (n) => (Number.isFinite(n) && n > 0 ? n : 0);

function record(message) {
  const { usage, provider, model } = message;
  return {
    model: provider && model ? clean(provider) + "/" + clean(model) : "Other",
    ...Object.fromEntries(fields.map((k) => [k, count(usage[k])])),
    reasoning: count(usage.reasoning),
    tokens: count(usage.totalTokens) || fields.reduce((sum, k) => sum + count(usage[k]), 0),
    usd: count(usage.cost?.total),
  };
}

// Never persist the message, tool arguments, session path or a provider response ID.
async function usageDirectory() {
  let dir = homedir();
  for (const part of [".pi", "agy-usage"]) {
    dir = join(dir, part);
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const info = await lstat(dir);
    if (!info.isDirectory() || info.uid !== userInfo().uid || info.mode & 0o022)
      throw new Error("Unsafe accounting directory");
  }
  return dir;
}

function day(date) {
  return date.toISOString().slice(0, 10);
}

async function usageFile(dir, date, reading) {
  const flags = reading
    ? constants.O_RDONLY
    : constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT;
  const file = await open(
    join(dir, date + ".jsonl"),
    flags | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== userInfo().uid || info.mode & 0o077)
      throw new Error("Unsafe accounting file");
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function saveUsage(data) {
  const file = await usageFile(await usageDirectory(), day(new Date()), false);
  try {
    await file.appendFile(data.map((row) => JSON.stringify(row) + "\n").join(""));
  } finally {
    await file.close();
  }
}

async function* historicalUsage(since) {
  const dir = await usageDirectory();
  for (const name of (await readdir(dir)).sort()) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
    const date = name.slice(0, 10);
    if (date < since || date > day(new Date())) continue;
    const file = await usageFile(dir, date, true);
    try {
      const lines = createInterface({
        input: file.createReadStream({ autoClose: false }),
        crlfDelay: Infinity,
      });
      for await (const line of lines) {
        const row = JSON.parse(line);
        if (typeof row.model !== "string" || !Number.isFinite(row.tokens))
          throw new Error("Invalid accounting entry");
        yield { ...row, date };
      }
    } finally {
      await file.close();
    }
  }
}

function* sessionUsage(manager, since) {
  for (const entry of manager.getEntries()) {
    const message = entry.type === "message" ? entry.message : entry;
    if (!message.usage) continue;
    const date = entry.timestamp.slice(0, 10);
    if (date >= since) yield { ...record(message), date };
  }
}

function rates() {
  const values = process.env.PI_AGY_RATES?.split(",") ?? [];
  if (values.length !== 4 || !values.every((v) => /^\d+(\.\d+)?$/.test(v) && Number.isFinite(+v)))
    return;
  return values.map(Number);
}

async function report(ctx, range, model, ledger) {
  const date = new Date();
  const periods = { today: 1, week: 7, month: 30, all: Infinity };
  if (!Object.hasOwn(periods, range)) return "Choose today, week, month or all.";
  if (range !== "all") date.setUTCDate(date.getUTCDate() - periods[range] + 1);
  const since = range === "all" ? "" : day(date);
  const totals = new Map();
  const prices = rates();
  const rows = ledger ? historicalUsage(since) : sessionUsage(ctx.sessionManager, since);
  for await (const row of rows) {
    if (model && !row.model.includes(model)) continue;
    for (const key of ["Total", clean(row.model), row.date]) {
      const group = totals.get(key) ?? {
        calls: 0,
        tokens: 0,
        usd: 0,
        equivalent: 0,
        reasoning: 0,
        cached: 0,
      };
      group.calls++;
      group.tokens += count(row.tokens);
      group.usd += count(row.usd);
      group.reasoning += count(row.reasoning);
      group.cached += count(row.cacheRead);
      if (prices)
        group.equivalent += fields.reduce((sum, k, i) => sum + count(row[k]) * prices[i], 0) / 1e6;
      totals.set(key, group);
    }
  }
  const lines = [`${ledger ? "Recorded turns" : "Current session"} · ${range} (UTC) · catalog USD`];
  for (const [key, t] of totals) {
    const ratio = t.tokens / (totals.get("Total").tokens || 1);
    const bar = "▰".repeat(Math.ceil(10 * ratio));
    lines.push(
      `${key} · ${t.calls} calls · ${t.tokens} tokens (${t.cached} cached, ${t.reasoning} reasoning) · $${t.usd.toFixed(4)}` +
        (prices ? ` · $${t.equivalent.toFixed(4)} equivalent` : "") +
        " " +
        bar,
    );
  }
  const total = totals.get("Total");
  if (total && prices) {
    const peak = Math.max(total.usd, total.equivalent);
    const chart = (amount) => {
      const width = peak ? Math.round(16 * (amount / peak)) : 0;
      return "▰".repeat(width) + "▱".repeat(16 - width) + " $" + amount.toFixed(4);
    };
    lines.splice(1, 0, "Catalog  " + chart(total.usd), "Estimate " + chart(total.equivalent));
  }
  if (!totals.size) lines.push("No matching usage.");
  if (process.env.PI_AGY_RATES && !prices)
    lines.push("Expected four non-negative comma-separated rates.");
  return lines.join("\n");
}

// Fold only model-bound history. The original transcript remains available for inspection.
function fold(text) {
  const lines = text.split("\n");
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let end = i + 1;
    while (end < lines.length && lines[end] === line) end++;
    if (end - i >= 4) {
      kept.push(line, `[… ${end - i - 1} identical lines omitted …]`);
      i = end - 1;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

function project(messages, settings, textOnly) {
  const seen = new Map();
  let sawImage = false;
  let changed = false;
  const projected = messages.slice();
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (
      msg.role !== "toolResult" ||
      msg.isError ||
      msg.toolName === "read" ||
      !Array.isArray(msg.content)
    )
      continue;
    let updated = false;
    const content = msg.content.map((block) => {
      if (settings.images && block.type === "image" && (sawImage || textOnly)) {
        updated = true;
        return {
          type: "text",
          text: "[Tool image hidden in this request. Use /agy-session images to restore.]",
        };
      }
      if (
        !settings.compact ||
        block.type !== "text" ||
        typeof block.text !== "string" ||
        block.text.length < 1024
      )
        return block;
      let text = block.text;
      if (["bash", "grep", "find", "ls"].includes(msg.toolName)) {
        const previous = seen.get(text);
        if (previous > i) text = `[Identical output appears ${previous - i} messages later.]`;
        else {
          seen.set(text, i);
          text = fold(text);
        }
      }
      if (text === block.text) return block;
      updated = true;
      return { ...block, text };
    });
    if (msg.content.some((b) => b.type === "image")) sawImage = true;
    if (updated) {
      projected[i] = { ...msg, content };
      changed = true;
    }
  }
  if (changed) return { messages: projected };
}

function compactRows(pi, settings) {
  const originals = new WeakMap();
  pi.registerToolRenderer((_, next) => {
    const renderer = next();
    if (!renderer?.renderResult) return renderer;
    return {
      ...renderer,
      renderResult(result, options, theme, ctx) {
        const old = originals.get(ctx.lastComponent);
        const original = renderer.renderResult(
          result,
          options,
          theme,
          old ? { ...ctx, lastComponent: old } : ctx,
        );
        if (
          !original ||
          !settings.cards ||
          options.expanded ||
          ctx.isPartial ||
          ctx.isError ||
          result.content.some((b) => b.type === "image")
        )
          return original;
        const view = {
          invalidate: () => original.invalidate(),
          render(width) {
            const rows = original.render(width);
            if (rows.length <= 4 || width < 13) return rows;
            const hint = theme.fg("dim", `… ${rows.length - 3} more`.slice(0, width));
            return [rows[0], rows[1], hint, rows.at(-1)];
          },
        };
        originals.set(view, original);
        return view;
      },
    };
  });
}

function loopTracker(pi, settings) {
  let previous;
  let repeats = 0;
  function reset() {
    previous = undefined;
    repeats = 0;
  }
  pi.on("session_start", reset);
  pi.on("message_start", ({ message }) => {
    if (message.role === "user") reset();
  });
  pi.on("tool_result", (event) => {
    if (!settings.loops) return reset();
    if (event.parentToolCallId) return;
    const key = JSON.stringify([event.toolName, event.input], (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    );
    const signature = createHash("sha256").update(key).digest("hex");
    repeats = previous === signature ? repeats + 1 : 1;
    previous = signature;
    if (![3, 5, 8].includes(repeats) && repeats % 10 !== 0) return;
    const reminder = `You used this action ${repeats} times in succession. Check for progress before repeating it. Try another approach if the result is unchanged.`;
    return {
      content: [...event.content, { type: "text", text: reminder }],
      structuredContent: event.structuredContent,
    };
  });
}

function userText(content) {
  if (typeof content === "string") return content;
  if (
    !Array.isArray(content) ||
    !content.every((part) => part?.type === "text" && typeof part.text === "string")
  )
    return;
  return content.map((part) => part.text).join("");
}

// Restrict wire changes to compatible, explicitly selected chat models. Pi still owns
// credential lookup, routing and effort clamping for every normal request.
function reasoningHooks(pi, settings) {
  pi.on("before_agent_start", ({ systemPrompt }, ctx) => {
    if (settings.budget && ctx.model?.reasoning) {
      return {
        systemPrompt:
          systemPrompt +
          "\n\nKeep analysis proportional to the task. Prefer a targeted check when a fact can settle the question. End the turn when you have enough evidence.",
      };
    }
  });
  pi.on("before_provider_request", ({ payload }, ctx) => {
    const model = ctx.model;
    if (
      !model?.reasoning ||
      model.api !== "openai-completions" ||
      model.compat?.thinkingFormat !== "zai" ||
      model.id !== payload?.model ||
      !Array.isArray(payload.messages)
    )
      return;
    const last = payload.messages.at(-1);
    const text =
      settings.adaptive && last?.role === "user" ? userText(last.content)?.trim() : undefined;
    const light = Boolean(text && text.length < 80);

    if (light && /^glm-5\.2(?:-|$)/i.test(model.id)) {
      const request = { ...payload, thinking: { type: "disabled" } };
      delete request.reasoning_effort;
      return request;
    }
    if (payload.thinking?.type !== "enabled") return;
    // The provider can omit effort even when the model defines a low mapping.
    const lower =
      light &&
      model.compat.supportsReasoningEffort !== false &&
      model.thinkingLevelMap?.low === "low" &&
      ["medium", "high", "xhigh", "max"].includes(payload.reasoning_effort);
    if (!lower && !settings.clear) return;
    const request = { ...payload };
    if (lower) request.reasoning_effort = "low";
    if (settings.clear) request.thinking = { ...payload.thinking, clear_thinking: true };
    return request;
  });
}

async function chooseRoute(pi, ctx, provider) {
  const matches = ctx.modelRegistry
    .getAvailable()
    .filter((model) => model.id === ctx.model?.id && model.provider !== ctx.model.provider);
  if (!ctx.hasUI || !matches.length) {
    ctx.ui.notify(
      "Configure another provider for this model and select it interactively.",
      "warning",
    );
    return;
  }
  const selection =
    provider ||
    (await ctx.ui.select(
      "Available providers for this model",
      matches.map((m) => m.provider),
    ));
  if (!selection) return;
  const model = matches.find((m) => m.provider === selection);
  if (!model) return ctx.ui.notify("Unknown route for this model.", "warning");
  if (!URL.canParse(model.baseUrl)) return ctx.ui.notify("Provider URL unavailable.", "warning");
  const endpoint = new URL(model.baseUrl);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password)
    return ctx.ui.notify("Choose an HTTPS provider without embedded credentials.", "warning");
  const approved = await ctx.ui.confirm(
    "Switch provider?",
    `Send subsequent requests, including session context, to ${clean(model.provider)} at ${endpoint.origin}?`,
  );
  if (approved && !(await pi.setModel(model)))
    ctx.ui.notify("This model is unavailable.", "warning");
}

const presets = {
  balanced: { compact: true, images: false, cards: true },
  exact: { compact: false, images: false, cards: false },
  lean: { compact: true, images: true, cards: true },
};

export function registerSession(pi) {
  if (process.env.PI_AGY_SESSION !== "1") return;
  const settings = {
    ...presets.balanced,
    loops: true,
    adaptive: false,
    clear: false,
    budget: false,
  };
  const ledger = process.env.PI_AGY_LEDGER === "1";
  const machine = clean(hostname().split(".")[0]);
  let tokens = 0;
  let writeFailed = false;
  function status(ctx) {
    if (ctx.mode !== "tui") return;
    const percent = ctx.getContextUsage()?.percent;
    const context = percent == null ? "" : ` · ${Math.round(percent)}% context`;
    ctx.ui.setStatus("0-agy", `${machine} · ${tokens} tokens${context}`);
  }

  reasoningHooks(pi, settings);
  compactRows(pi, settings);
  loopTracker(pi, settings);
  pi.on("session_start", (_, ctx) => {
    tokens = 0;
    for (const row of sessionUsage(ctx.sessionManager, "")) tokens += row.tokens;
    status(ctx);
  });
  pi.on("turn_end", async ({ message, toolResults }, ctx) => {
    const rows = [message, ...toolResults].filter((item) => item.usage).map(record);
    if (!rows.length) return;
    for (const row of rows) tokens += row.tokens;
    status(ctx);
    if (ledger && !writeFailed) {
      try {
        await saveUsage(rows);
      } catch {
        writeFailed = true;
        ctx.ui.notify("Cannot save usage history. Check ~/.pi/agy-usage permissions.", "warning");
      }
    }
  });
  pi.on("context", ({ messages }, ctx) =>
    project(messages, settings, ctx.model?.input?.includes("image") === false),
  );
  pi.registerCommand("agy-session", {
    description: "Show usage, set thinking effort or tune tool results",
    async handler(args, ctx) {
      let action = args.trim();
      const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
      if (!action && ctx.hasUI) {
        const choices = ["report", "preset", "think", "route", "status", ...Object.keys(settings)];
        action = await ctx.ui.select("Session options", choices);
        if (!action) return;
        if (action === "report") {
          const period = await ctx.ui.select("Usage period (UTC)", [
            "today",
            "week",
            "month",
            "all",
          ]);
          if (!period) return;
          action += " " + period;
        } else if (action === "preset") {
          const preset = await ctx.ui.select("Result and context style", Object.keys(presets));
          if (!preset) return;
          action += " " + preset;
        } else if (action === "think") {
          const level = await ctx.ui.select("Thinking effort", levels);
          if (!level) return;
          action += " " + level;
        }
      }
      const [command = "report", value, model] = action.split(/\s+/);
      if (command === "preset" && Object.hasOwn(presets, value) && !model) {
        Object.assign(settings, presets[value]);
        ctx.ui.notify(`Tool results: ${value}`);
      } else if (command === "status") {
        const active = Object.entries(settings).map(
          ([name, enabled]) => name + " " + (enabled ? "on" : "off"),
        );
        ctx.ui.notify(
          [machine, clean(ctx.model?.id || "No model"), pi.getThinkingLevel(), ...active].join(
            " · ",
          ),
        );
      } else if (command === "route" && !model) {
        await chooseRoute(pi, ctx, value);
      } else if (command === "report" || !action) {
        try {
          ctx.ui.notify(await report(ctx, value || "today", model, ledger));
        } catch {
          ctx.ui.notify("Usage report unavailable. Check local usage history.", "warning");
        }
      } else if (command === "think" && levels.includes(value)) {
        pi.setThinkingLevel(value);
        ctx.ui.notify(`Thinking effort: ${pi.getThinkingLevel()}`);
      } else if (Object.hasOwn(settings, command) && !value) {
        settings[command] = !settings[command];
        ctx.ui.notify(`${command}: ${settings[command] ? "on" : "off"}`);
      } else {
        ctx.ui.notify(
          "Use report [today|week|month|all] [model], preset <balanced|exact|lean>, think <level>, status, route [provider], compact, images, cards, loops, adaptive, clear or budget.",
          "warning",
        );
      }
    },
  });
}
