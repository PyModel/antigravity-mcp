# Review guide

This server starts `agy` with the user's credentials, on the user's files, and puts model output
into another agent's context. A change fails review when it can:

- let through a path, write or flag that the caller or an `AGY_*` setting restricts;
- repeat a run that may have written files, or whose working tree moved;
- return text that did not pass `redact` first, or put bridge metadata after model output;
- report a failed, cancelled or unknown run as a success, or lose its result;
- break a published contract without `!` in the title: tool names and schemas, `AGY_*` variables,
  run records on disk, Node 20 support, the plugin start;
- make a check pass without testing anything: a loosened assertion, a skipped test, a raised limit.

The rules behind these are in [CONTRIBUTING.md](CONTRIBUTING.md#engineering-guardrails) and
[CODING_STANDARDS.md](CODING_STANDARDS.md).

**Evidence.** Give a file and line for every claim, the input that triggers it, and what the user
then sees. Read the caller and the test before you say that something is missing. If you could not
confirm a claim, ask it as a question. To see the behavior, follow the
[verify skill](.claude/skills/verify/SKILL.md).

**Skip.** `package-lock.json`, `CHANGELOG.md`, `.release-please-manifest.json`, `docs/upstream/`,
`docs/audits/`, and everything `scripts/check.sh` decides: formatting, types, file length,
relative links, documented settings, manifest versions and action pins.

**Minor comments.** At most five minor or style comments per review. Give the number of the others.
