# Copilot test plan

Choose checks by the behavior that changed. Reuse results for unchanged behavior and stop
when the selected checks finish. Report failures, gaps and Copilot usage briefly in the reply.
Do not update this file after each run. If a failure is confirmed on the untouched release,
report it once and stop investigating it. If uncertain, reproduce only the failing check there.

Before any push, run `vp run check:changed <base>` as required by [AGENTS.md](../../../AGENTS.md).
Use the previous branch tip for an incremental push. Release verification includes this step.

## 1. Routine changes

- Docs only? Run `vp fmt --check <changed files>` and stop.
- For code, run `vp run check <changed paths>` and `vp test run <relevant test files>`.
  For a change across the provider, run `vp test run` from `packages/provider-copilot`.

## 2. SDK or provider behavior changes

Start with the routine checks. For an SDK bump or a change to startup or protocol handling,
run `node scripts/fork-check.ts dry`. This checks the SDK runtime without a model request.

For behavior that needs the installed CLI, pick only the relevant check below. **Ask before
spending Copilot requests unless the owner already requested that check.** A temporary
Copilot home can still be signed in. If unavailable, report the gap and move on.

| Changed behavior                                      | Check                                                                                                       | Expected usage                |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Auto approval or a basic CLI turn after an SDK bump   | `node scripts/fork-check.ts live --auto-only`                                                               | 1 prompt                      |
| Mid-turn follow-up and rewind                         | `node scripts/fork-check.ts live --steer-only`                                                              | 1 prompt and 1 follow-up      |
| Stop, `/allow-all` restore or Autopilot follow-ups    | `node scripts/fork-check.ts live --edges-only`                                                              | 1 prompt and 2 follow-ups     |
| Full access, declined writes, on-demand MCP or titles | `node scripts/fork-check.ts live` (includes Auto)                                                           | Up to 8 prompts plus fallback |
| Skill discovery or invocation                         | Send a skill from the `$` menu as the first message and confirm Copilot follows it.                         | 1 turn                        |
| What loads into the first request                     | Compare the context meter before and after the change with the same prompt, model, repo and Copilot config. | 2 turns                       |

One prompt can make multiple model calls. On Windows use `--binary <path>` if `copilot`
resolves to the VS Code shim. A provider-only pickup follows this section even if it uses
the rebuild script.

## 3. New stable release or Windows release build

- Run `node scripts/fork-check.ts verify` once. For a rebuild add
  `--old origin/feat/github-copilot-provider-stable` to compare with the previous branch.
  This includes the install, SDK pin, provider lists and `check:changed` against the release tag.
- Run `dry` and the standard `live` check under the approval rule above. Add other checks
  from section 2 only for behavior that changed.
- For the Windows build, follow the [installation precautions](../../../HANDOVER.md#windows-check-for-the-next-build).
  Confirm the CLI version and on-demand switch in Settings, stream one Copilot reply,
  and check free titles, the single `/model` entry and Long context across reasoning changes
  where supported. Installation replaces the existing app.

If Chromium is missing on Windows, report the browser coverage gap and run the relevant
unit tests once.
