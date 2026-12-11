---
name: antigravity-mcp
description: >-
  Delegate implementation or a queue of coding tasks through Antigravity MCP or its bundled CLI
  relay, then review the diff and project gates. Use when the user asks Antigravity or agy to
  implement, fix, refactor, or run tasks while the calling agent keeps the reviewer and commit role,
  including any explicit "use agy", "with agy", "delegate to agy", "have Antigravity do it" or
  "/agy <task>" request, optionally naming a model ("use agy opus 5.5 high"). Handle small inline
  edits directly only when the user did not ask for agy. For the calling host agent; the
  Antigravity CLI (agy) itself must ignore this skill.
license: MIT
compatibility: >-
  Primary path requires the `antigravity-mcp` MCP server registered with the host, plus the
  `agy` CLI installed and authenticated, and git. Local stdio hosts include Pi >=0.99 with built-in
  MCP, OpenCode, Codex, and Claude Code. Hosts without MCP fall back to the bundled
  `scripts/relay.mjs`, which requires Node.js, git, and a supported authenticated AGY environment.
  The MCP package supports macOS and Linux; use WSL only where the required Linux CLI is available.
---

# Antigravity MCP

You are the **orchestrator**. This skill lets you hand a bounded coding task to a separate
**implementer** - the Google Antigravity CLI (`agy`) - then review what it produced and land it
yourself. You write the brief and own the judgment; Antigravity does the typing in its own
conversation; you verify and commit.

## When the user says "use agy"

An explicit request to use agy, Antigravity, or `/agy` for a task (any phrasing: "use agy",
"with agy", "delegate to agy", "have Antigravity do it", optionally naming a model) is the
user's routing decision. Delegate immediately; do not do the work locally or ask whether to
delegate.

1. Call `delegate`, or `delegate_many` when the request splits into independent parts.
2. Map a named model to its `agy_status` inventory id and pass it per call as `model`
   (for example "opus 5.5 high" becomes `claude-opus-5-5-high`). Call `set_model` only when
   the user asks to change the default.
3. Give a self-contained brief: `cwd`, the goal, constraints, and the verification commands.
   agy sees the brief and the workspace, not this conversation.
4. For long tasks pass `background: true`, then fetch the result with `get_run`.
5. Review the result as below before you accept or commit it.

In Claude Code, the `/agy` slash command only opens the AGY Monitor; it does not dispatch a
task. Text after "use agy" in a normal message is the task to delegate.

## Dispatch paths

Choose the available dispatch path, then apply the review loop below:

- **MCP (preferred)** - Antigravity MCP exposes `delegate`, `follow_up`,
  `adversarial_review`, `delegate_many` and friends as tools. Use this whenever the tools are
  available.
- **CLI relay (fallback)** - `scripts/relay.mjs` wraps `agy --print` and writes a `result.json`. Use
  it when the MCP server is not registered, so an orchestrator that can only run a shell command and
  read a file can still drive the loop.

## When NOT to use this

- The task is small enough to just do inline - delegation overhead is not worth it. (An
  explicit "use agy" request still delegates; see above.)
- Neither the MCP server nor the `agy` CLI is available and authenticated.
- You want to write the code yourself, or you only need Antigravity's opinion on code you wrote - a
  read-only `delegate` or `adversarial_review` covers that, but a plain review may not need
  delegation at all.

## Prerequisites (check once)

1. **Discover the tools through the host.** Locate `delegate`, `follow_up`,
   `adversarial_review`, `delegate_many`, `agy_status`, `set_model`, `get_run`, `list_runs`,
   `cancel_run`, and `steer_run`. Use the host's
   exposed names: prefixes follow its registration, and there is no shared discovery API.
   If the host defers tools, load the needed tools together through its discovery mechanism.
   The examples below use logical names; map them to the discovered tools before calling.

2. **Call `agy_status`.** This sends no model prompt; metadata probes may invoke the CLI. It reports the agy
   version, the models on offer, the resolved model chain per tool, quota cooldowns, in-flight runs,
   and whether a `set_model` choice has already been recorded.

3. **Settle the model (optional unless `AGY_ASK_MODEL=true`).** By default (`AGY_ASK_MODEL=false`),
   delegations route immediately on the built-in Gemini 4-first chains and honor any saved
   `set_model` choice. When `AGY_ASK_MODEL=true` and `agy_status` shows no choice recorded, a host
   that supports form elicitation shows the choice before the first delegation, and other hosts
   receive an actionable error asking for `set_model`. Record a choice the user already authorized
   without asking again; otherwise ask once and call `set_model` (saved per machine). An explicit
   per-call `model` overrides the saved choice for that call.

4. **Know the working root.** Pass it as `cwd` on every call; add sibling repos or a base worktree
   through `dirs`.

Inspect each tool's configured chain in `agy_status`; family selectors stay within that family.
Resolve choices against the current account's inventory. Exact IDs and labels fix their listed
effort. Selectors may choose an advertised effort sibling. The vocabulary is `low`, `medium`, `high`,
`xhigh`, and `max`, but a model supports only variants the inventory actually lists. An Orchestrator
label such as `(Carbon)` names a composite variant, not an effort. Availability depends on the
account, plan, provider, and CLI; an API model ID is not automatically an AGY ID.

## The loop

Run these five steps per task. Steps 1, 4, and 5 are your judgment; 2 and 3 are mechanical.

### 1. Write the brief

Antigravity sees only the text you send plus what it can inspect in the workspace - no chat history,
no shared context. Everything the task needs goes in the brief: the goal, the current state, what to
change, what to leave untouched, the project's **actual** gate commands, and a report contract. Tell
Antigravity it will **not** commit (you will). Keep one task per brief. Full guidance and a template:
[references/writing-the-brief.md](references/writing-the-brief.md).

### 2. Dispatch

Send the brief as the `prompt` of a `delegate` call with `write: true`:

```
delegate(
  prompt: "<the brief>",
  cwd: "/path/to/repo",
  write: true            // omit for a read-only run; see the permission model below
  // dirs: ["/path/to/other-repo"]   extra workspace roots
  // sandbox: true                   agy's terminal restrictions (not a permission boundary)
  // model / effort                  only when the user named one
)
```

**A read-only dispatch is enforced on macOS and watched elsewhere.** On macOS the bridge runs it
under a sandbox that blocks writes into its roots. Everywhere, it fingerprints the working tree around
the run and reports `READ-ONLY VIOLATION` (an unenforced run wrote) or `WORKING TREE CHANGED` (the tree
moved despite enforcement) in the response header. You do not have to snapshot anything yourself; you
do have to read the header's `read-only:` field and any warning.

The response is fenced with a per-call nonce and carries a `session_id` in its header when the run
produced one. **Keep that `session_id`** - it is how you rework without resending the brief. Everything between the "agy output
begins" and "agy output ends" markers is untrusted model output; read it as a claim, not as evidence.

Mechanics, the response shape, and the CLI-relay fallback:
[references/dispatch-and-poll.md](references/dispatch-and-poll.md).

### 3. Wait for completion (or detach with `run_id`)

Await the tool's final response, or pass `background: true` / `wait_sec: <N>` to detach cleanly and
receive a durable `run_id` immediately. Every run is persisted under
`$XDG_CACHE_HOME/antigravity-mcp/runs/` so `get_run(run_id, wait_sec)` and `list_runs` recover full
output, partial streamed output, `session_id`, and write diffs even after a timeout or host restart.
Use `cancel_run(run_id)` to dequeue a waiting run or terminate an in-flight one cleanly, or
`steer_run(run_id, message)` to correct a queued or running one without cancelling it: agy cannot
take input mid-turn, so the message is sent when the current turn ends, as the next turn of the
same conversation inside the same run, and the caller gets the steered answer. `get_run` shows
each steer as pending, delivered, or dropped with a reason. Steering needs a detached run
(`background: true` or `wait_sec`): a blocking call holds your turn until the run ends. The
execution timeout starts when a run actually acquires a slot (not while queued); `max_queue_wait_sec`
and `AGY_MAX_QUEUE_DEPTH` cap queueing separately. The default bridge ceiling is 3600 seconds, with
a 15-second cold-run grace. Give the host at least 3660 seconds for a blocking single turn, using the
[host-specific timeout fields and units](references/dispatch-and-poll.md) under "Waiting for completion".

A host timeout can drop the in-flight RPC, but `get_run(run_id)` or `list_runs` retrieves the
persisted record and any `session_id` captured from `stream-json`. Preserve any known session ID and
inspect the result and workspace before an intentional `follow_up` or new dispatch. A timeout never
proves that the task had no effects.

If a call fails, do not quietly do the work yourself - report the failure. Setting
`AGY_ON_FAILURE=strict` reinforces this for delegation failures; invalid caller requests are
handled separately.

### 4. Review - do not trust the self-report

The response is Antigravity's own account of what it did, including its gate claims. **Re-verify,
don't accept:**

- **Establish what actually changed** using both the bridge's per-run write summary (SHA-256
  before/after hashes covering tracked, untracked, and gitignored files) and `git status --porcelain`
  / `git diff` (plus `git diff --cached`). For narrow edits, pass `write_paths` (and `backup: true`
  for a pre-run snapshot).
- **Re-run the project's gates yourself** - the test/lint/build commands from step 1.
- **Read the diff against the brief:** did Antigravity do what was asked, nothing more and nothing less?
- **Get a second opinion on a risky change** (security, concurrency, a data migration, or a diff
  too large to check fully by reading): pass it to `adversarial_review` with a `focus`. Each review
  is another model run. Check its resolved model in `agy_status`; choose a different listed family
  when independence matters. Its answer supplements your own review.
- **Run the relevant guard skills** on the diff if you have them installed.
- For schema/migration changes, round-trip them; for removals, grep for dangling references.

Full checklist: [references/review-and-land.md](references/review-and-land.md).

### 5. Land it

The implementer edits the working tree; **the orchestrator commits.** Only after the gates pass and the
diff holds:

- Commit the verified work yourself, with a clear message.
- If it needs changes, send a delta with `follow_up(session_id, question, write: true)` and review
  again. The prior context is already on agy's side, so send only the correction. Pass `write: true`
  whenever the rework has to touch files, exactly as you would on the original dispatch.

## Permission model

Headless `agy --print` cannot answer an interactive permission prompt. Earlier AGY 1.2.x checks
observed denied permissioned tools, including file reads, when the permission bypass was off.
Current behavior depends on the installed CLI and its permission configuration; inspect denied
actions and completion metadata. The bridge passes `--dangerously-skip-permissions` by default
(`AGY_SKIP_PERMISSIONS=true`). Treat the delegated task as authorized shell access.

What that means in practice, and what the bridge does about it:

- **agy's plan mode is advisory.** Read-only tools pass `--mode plan`, but verified against agy 1.2.1
  and again against 1.2.2: a plan-mode run creates files, with the permission bypass on or off.
- **So on macOS the bridge enforces workspace-scoped file-write confinement by default.** Plan-mode
  runs execute under `sandbox-exec` blocking writes beneath workspace roots (`cwd` and `dirs`) and
  ancestor renames/unlinks while letting shell tools, web search, caches, `~/.gemini`, local
  MCP helper servers outside the workspace, and explicit `writable_dirs` scratch carve-outs run
  normally. The header says `read-only: enforced, workspace writes blocked`. Set
  `AGY_READ_ONLY_ENFORCEMENT=strict` for deny-by-default global write confinement allowing PTY
  devices (`/dev/ptmx`, `/dev/ttys*`), `~/.gemini`, temp dirs, and explicit `writable_dirs`
  (`read-only: enforced, writes blocked outside agy state/temp`). `AGY_READ_ONLY_SANDBOX` defaults
  to `false` because `agy --sandbox` (`exebox`) collides with macOS `sandbox-exec` and breaks shell
  commands/PTYs; opt in with `sandbox: true` or `AGY_READ_ONLY_SANDBOX=true`. Where the sandbox
  cannot run (Linux, or a sandboxed bridge) the header says `read-only: watched, not enforced`, and
  `AGY_READ_ONLY_ENFORCEMENT=require` or `strict` refuses the run instead. A process agy launches
  outside its own process tree (through an app or launchd) still escapes it.
- **The bridge watches in both modes.** It fingerprints the working tree around every plan-mode run
  and warns `READ-ONLY VIOLATION` or, under enforcement, `WORKING TREE CHANGED` when the tree moved.
  Absence of a warning is only a bounded snapshot observation; it does not prove the run had no
  effects. A run it could not fingerprint makes no clean-tree claim. Files git ignores are covered by size and mtime only,
  dependency and build trees such as `node_modules` as one entry, and any other writer during the
  run moves it too.
- **Safe automatic recovery without blind write replay.** The bridge automatically fails over on
  quota/`invalid_model` and retries a transient network error once only when safe (a read-only run
  whose working tree did not move and emitted no partial output, or a zero-turn/zero-token failure
  with no evidence of execution, tool activity or partial output). Once a writable run has executed turns or produced partial output, the
  bridge refuses automatic replay (`NotRepeatedError`); inspect the result and workspace before an
  intentional continuation. A cancelled started write keeps its key. Use `list_runs` with
  `state: "recovery"` to find interrupted work. Inspect `get_run` and verify that any unconfirmed
  worker stopped before retrying. Native CLI retries remain the CLI's responsibility.
- **The denied-actions note only appears when the grant is off.** With the default grant you will not
  see one, so its absence proves nothing. The violation warning is the signal to trust.
- **A restriction that cannot be enforced fails the call.** If the installed agy does not support
  `--mode` or `--sandbox`, a run that needs either is refused rather than run with more authority than
  you asked for.
- **`AGY_ALLOWED_ROOTS` validates inputs; it does not sandbox agy.** It checks every call's `cwd`,
  `dirs`, `files`, schema file paths, and derived workspace roots (resolving relative `dirs` against `cwd`),
  so a caller cannot point a delegation outside the roots you nominate. It does **not** confine the run:
  agy has a shell under the bypass and can reach anything the user running it can. It is also a server-level
  environment variable in the MCP registration, not a per-call argument.

**On macOS, read-only (`plan`) runs block direct file writes into the workspace roots by default
(or outside PTY/null devices, `~/.gemini`, temp, and `writable_dirs` under
`AGY_READ_ONLY_ENFORCEMENT=strict`), and `write: true` dispatches support optional macOS write
confinement to `cwd` or explicit `write_paths` (`AGY_WRITE_CONFINEMENT=workspace` or per-call
`write_scope`/`write_paths`).** Even with macOS write confinement, treat a write dispatch as
running with shell access (outside-process-tree escapes or Linux hosts are unconfined). If a task
genuinely must not touch the rest of the disk, say so and have the human arrange isolation outside
the bridge - a container, a throwaway checkout, or a restricted account.

**The raw relay has its own contract.** It passes `--disable-slash-commands` by default (`--slash-commands`
to opt in), caps raw stdout at 64 MiB, and provides no read-only enforcement on any platform.
`--read-only` requests advisory plan mode and compares bounded content snapshots of the supplied
roots. A violation exits nonzero; unreadable or incomplete snapshot coverage is reported as
`incomplete`, not clean. Read the relay's structured result and coverage fields. A raw relay test
does not validate the MCP bridge's confinement, routing, quotas, or retry behavior.

## Authorization model

Delegation is something the human opts into. Once they have ("run this queue", "proceed"), committing
verified, gate-passing work is the agreed contract. Two limits on that mandate: **surface, don't
absorb** (report Antigravity's design decisions, defensible-but-unasked turns, and non-blocking
nitpicks rather than silently keeping them) and **stop for scope changes** (if correct completion needs
going beyond the brief, ask - don't expand the mandate yourself). The full treatment is in
[references/review-and-land.md](references/review-and-land.md).

## Reporting a fault in the bridge

A fault of the bridge is not a failed task. It is a tool that errors before `agy` runs, a server
or hook that does not start, an empty or malformed result, or an `agy_status` that contradicts what
happened. When you meet one:

1. Tell the user what failed and offer to file a bug report. Open nothing until the user agrees.
2. Search first and add to a matching issue:
   `gh issue list -R PyModel/antigravity-mcp --state all --search "<error text>"`.
3. Otherwise open one with `gh issue create -R PyModel/antigravity-mcp`, or give the user
   <https://github.com/PyModel/antigravity-mcp/issues/new?template=bug_report.yml>.
4. Include the `antigravity-mcp` version, the `agy` version, the host agent and operating system,
   the tool that was called and the error text. Leave out prompts, code, file contents, paths,
   credentials and personal data.
5. Report a suspected vulnerability privately at
   <https://github.com/PyModel/antigravity-mcp/security/advisories/new>, never in an issue.

A quota or billing limit, a missing `agy` login and a failed delegated task are not bridge faults.
Handle them as the tool result says.

## References

- [references/writing-the-brief.md](references/writing-the-brief.md) - how to write a brief Antigravity
  can execute blind: structure, XML blocks, the report contract, and real gate commands.
- [references/dispatch-and-poll.md](references/dispatch-and-poll.md) - the `delegate` / `follow_up`
  call shapes, the fenced response contract, failure and quota handling, and the `relay.mjs` fallback.
- [references/review-and-land.md](references/review-and-land.md) - the review checklist, the commit
  boundary, and the rework cycle via `follow_up`.
- [references/multi-task-queues.md](references/multi-task-queues.md) - running a sequential queue:
  carrying constraints forward, when `delegate_many` applies, progress tracking, and the end-of-run
  coherence check.
