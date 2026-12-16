# Harness contract

What an agent harness does to support Invincible fully. Every item is a plain file or a process
call, so a new harness (including invincible-agent) can implement it in an afternoon, and an
existing one can be wired by `eng init --agents <name>`.

## 1. Instructions

- Load `AGENTS.md` from the repository root, and the nearest `AGENTS.md` above each file being
  edited; the nearest one wins where they differ. It links `.agents/STANDARD.md`; follow that link.
- Harnesses with their own file read `AGENTS.md` through it: Claude Code via `@AGENTS.md` in
  `CLAUDE.md`, Gemini CLI via `context.fileName` in `.gemini/settings.json` (both written by
  `eng init --agents claude,gemini`).

## 2. Skills

- Discover `.agents/skills/<name>/SKILL.md`. The frontmatter `name` and `description` say when to
  load a skill; load the body only when the description matches the task.
- Read natively by Codex, Gemini CLI, Antigravity (`agy`) and OpenHands. Claude Code and OpenCode
  read `.claude/skills` and `.opencode/skills`, which `eng init` links to `.agents/skills`.

## 3. Pre-tool guard

Before running a shell command or writing a file, pipe the tool call as JSON to
`python3 .agents/agent-hooks/guard.py --harness generic` (run from anywhere inside the repository):

- input: an object with the tool name (`tool_name`) and its arguments (`tool_input`); the guard also
  accepts `toolName`/`toolInput`/`arguments`/`args`, a `command` string or argv list, and
  `file_path`/`path` fields, and parses `apply_patch` text for paths;
- exit 0 with no output: allowed; exit 2: denied, the reason is on stderr; show it to the model and
  do not run the tool;
- `INVINCIBLE_GUARD_FAIL=closed` makes unreadable input a deny; `INVINCIBLE_GUARD_ASK=allow` lets
  "needs confirmation" actions through when the harness asks the user itself.

## 3b. Post-edit check

After a tool writes files, pipe the same payload to `python3 .agents/agent-hooks/check-edit.py`:
exit 0 means the written files pass `eng check-file`; exit 2 means they do not, and stderr holds the
errors to show the model before it continues.

## 4. Stop gate

Before ending a turn in which files changed, run `./.agents/bin/eng evidence fresh --hook`:

- exit 0: a verification record (pass or fail) covers the exact current content, or the tree is
  clean and HEAD is on a remote (or there is no remote). The agent may finish and must report that
  record's result. Records are matched by file content (git blob ids), so verifying and then
  committing still counts; committing unverified work does not;
- exit 2: no evidence covers the current changes; feed stderr back to the model as the next
  instruction (it says which `eng verify` to run). Running verify always makes the state fresh, so
  this cannot loop unless `eng` itself fails.

## 5. Evidence in the final report

Quote the evidence id and verdict from `eng verify`, list unverified items it printed, and never
describe a skipped, blocked or failed check as passing.

## Support today

| Harness                 | Instructions                            | Skills                                               | Guard                                           | Edit check    | Stop gate    | Live check                                |
| ----------------------- | --------------------------------------- | ---------------------------------------------------- | ----------------------------------------------- | ------------- | ------------ | ----------------------------------------- |
| Claude Code             | `CLAUDE.md` imports `AGENTS.md`         | `.claude/skills` link                                | `PreToolUse`                                    | `PostToolUse` | `Stop`       | guard, edit check, stop gate (2026-12-10) |
| Codex CLI               | native                                  | native                                               | `PreToolUse` (`.codex/hooks.json`)              | —             | `Stop`       | guard, stop gate (0.169, 2026-12-10)      |
| Gemini CLI              | `context.fileName`                      | native                                               | `BeforeTool`                                    | `AfterTool`   | `AfterAgent` | pending login                             |
| Goose                   | native `AGENTS.md` support not verified | —                                                    | `PreToolUse` (plugin hooks)                     | —             | `Stop`       | not run                                   |
| Antigravity (`agy`)     | native                                  | native                                               | no hook API found                               | —             | —            | —                                         |
| OpenCode                | native                                  | `.opencode/skills` link                              | `permissions` rules (`.opencode/opencode.json`) | —             | —            | guard rules (2.4.5, 2026-12-10)           |
| Cursor (CLI and editor) | native                                  | not loaded from `.agents/skills` or `.cursor/skills` | `preToolUse` (`.cursor/hooks.json`)             | —             | —            | guard (CLI 2026.12.10, 2026-12-12)        |
| invincible-agent        | implement §1–5                          | implement §2                                         | implement §3                                    | implement §3b | implement §4 | —                                         |

OpenCode 2.x has no plugin hook that can block a tool call, so `eng init --agents opencode` writes the
guard's rules as declarative `permissions` (`{action, resource, effect}`). A live check against
OpenCode 2.4.5 on 2026-12-10 found:

- the shell tool's action is `shell`, and file writes are gated as `edit`;
- each command in a compound line is checked on its own (`echo hi && git add -A .` was denied);
- `*` matches any text;
- the last matching rule wins.

The installer therefore puts the rules last and moves them back there on every rerun. Glob rules are
coarser than `guard.py`: they miss combined short flags (`-an`), other global options (`git -c k=v ...`) and shell writes
into the evidence directory. `tests/test_eng.py` checks that the rules and `guard.py` decide the same
way for the commands both cover.

Cursor's `.cursor/hooks.json` is flat: `{"version": 1, "hooks": {"preToolUse": [{"command": ...}]}}`.
A live check with `cursor-agent` 2026.12.10 (print mode, `--force`) on 2026-12-12 found:

- `preToolUse` receives Shell, Write and Read calls as `tool_name` with `tool_input` (`command`,
  `file_path`), runs with the project root as its working directory, and exit 2 blocks the tool;
- the installed guard denied `git add -A`, a write into `.agents/evidence/` and `git reset --hard`,
  and allowed `git add a.txt` and an ordinary file write;
- `"permission": "ask"` did not ask in print mode: the command ran. That is why the guard denies
  instead of asking on Cursor, as on every exit-code harness;
- the `stop` hook did not run in print mode, and Cursor's stop protocol is a `followup_message`, not
  exit 2, so no stop gate is installed. `afterFileEdit` only observes, so there is no edit check;
- `AGENTS.md` was loaded; skills in `.agents/skills` or `.cursor/skills` (copied or linked) were not
  listed. The skills stay readable through the paths in `AGENTS.md`.

Live checks (2026-12-10): in real Claude Code sessions run with permissions bypassed, the guard denied
`git add -A`, the post-edit hook reported a syntax error, and the stop gate sent the agent back to
run `eng verify` before it could finish. In Codex CLI 0.169 with gpt-5.6-luna, the guard denied
`git add -A .` and nothing was staged. The stop gate made the agent run `eng verify --profile fast`
before it could finish. Codex passes `tool_name: "Bash"` with `tool_input.command`. This needed both
approvals: project trust (`codex exec --trust`) and hook trust (`/hooks`; the test used
`--dangerously-bypass-hook-trust`). With project trust alone, Codex skipped the hooks silently and
ran `git add -A`. Gemini CLI restricts untrusted folders (it
overrode the approval mode), so trust the folder before relying on its hooks.

Claude Code, Codex and Gemini CLI configurations follow each tool's hook documentation, and Gemini's
was checked against the docs bundled with Gemini CLI 0.46. The commands the kit writes are executed
in the kit's tests exactly as written; firing them inside each live harness has not been automated.
Codex runs project hooks only after the user trusts them (`/hooks`). Its default workspace sandbox
makes `.agents/` and `.git` read-only; `eng` detects that, writes evidence to `.eng-evidence/`
(gitignored, read by every evidence command) and runs git without optional locks, so `eng verify`
and the stop gate work inside it (checked with `codex sandbox -P :workspace`, Codex CLI 0.169).
