# Verification checklist

The one list of checks for this fork. Read it when you verify; do not rebuild it from `FORK.md`
or `HANDOVER.md`. It is meant to be cheap: do not run repo-wide checks, review whole commits, or
re-test upstream's own changes.

## Rules

1. **Skip what is not owed.** Run this with the commit from the row's "Last passed":

   ```sh
   git diff --name-only <last passed> HEAD -- packages/provider-copilot/src \
     packages/provider-copilot/package.json packages/provider-acp packages/provider-acp-registry \
     apps/server/src/provider ':!*.test.ts' ':!**/forkLive.ts'
   ```

   A check is owed when the output has a file its "Owed when" names. No output means nothing is
   owed. Docs, tests and the fork's own scripts never make a check owed; for those, format the
   files you touched and run the tests you changed. A rebuild, a sensslen pickup and an SDK bump
   make every check owed, and so does a recorded commit git does not know.

2. **A change the check cannot see does not make it owed.** Each row says what it cannot show.
   When you skip on that ground, say so in one line.
3. **No Copilot session outside a row.** On the owner's machine every SDK or CLI session is
   signed in, also under a scratch `COPILOT_HOME`, and spends their requests. Ask before a row
   that costs Copilot turns unless the owner asked for that check.
4. **Quote a result only for what its row proves.**
5. **Report one line per check**: PASS, FAIL, SKIP (not owed) or OWED (not run, with the reason),
   and the Copilot turns it spent.
6. **Record a pass** by overwriting the row's "Last passed" with the commit, the date and the CLI
   version. One line; never append a history. Leave the edit in the working tree and name it in
   your report; it goes in with the next commit the owner asks for.
7. **A review by other agents is not verification.** Run one only when the owner asks.

## Checks

| Check     | Proves                                                                 | Cannot show                                     | Cost                          | Owed when                                                                            | Last passed                           |
| --------- | ---------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------- |
| `verify`  | Our commits are consistent and the changed code passes its own checks  | Browser tests on the Windows machine            | Free, about 10 minutes        | Any file in the output                                                               | `0394a73604`, 2026-12-09              |
| `dry`     | The runtime the SDK pin is built for starts and agrees on the protocol | The installed CLI, or a model reply             | Free, about 1 minute          | Rebuild or SDK bump only                                                             | `1562e1cbe6`, 2026-12-08              |
| `live`    | The installed CLI works with the pin: approvals, on-demand MCP, titles | Skills and whatever else config discovery loads | 9 Copilot turns, 1 minute     | Any file in the output                                                               | `0394a73604`, 2026-12-09, CLI 1.0.122 |
| `skill`   | A skill picked as the first message of a new thread runs               | Plugin skills, unless one is installed          | 1 Copilot turn, or the owner  | `adapter.ts` (either package), `copilotSdkEvents.ts`, `status.ts`                    | Never                                 |
| `request` | What config discovery adds to a thread's first request                 | Another machine's Copilot home                  | 2 Copilot turns, or the owner | `copilotSdkRuntime.ts`, `copilotSdkClient.ts`                                        | Never                                 |
| `app`     | The installed Windows build shows and does what `live` cannot reach    | Anything on a phone                             | The owner, about 10 minutes   | Rebuild or SDK bump, or a commit of ours changes what Settings or the composer shows | Never for this branch                 |

Owed now: `verify` and `skill`, because `015f571971` changed `copilotSdkEvents.ts`; `request` and
`app`, which have never passed. `live` is not owed for that commit: it changed which skill names
run as commands, and `live` cannot see skills.

## How to run each

- **`verify`**: `node scripts/fork-check.ts verify --old origin/<working branch>`, with `pnpm` and
  `node_modules/.bin` on `PATH`. It checks conflict markers in our commits, that the SDK pin
  matches the licence override and the release-age exclusion, a frozen install, files that list
  other providers but not Copilot, and `vp run check:changed` against the release tag. On the
  Windows machine the test step always ends in a browser launch error and gives no result per
  file. There it passes when the four lines before it are PASS, `test` is the only step listed
  under it as FAIL, the only error is Chromium's `Executable doesn't exist`, and `vp test run`
  in `packages/provider-copilot` passes (85 tests, 3 seconds).
- **`dry`**: `node scripts/fork-check.ts dry`. It needs no installed CLI, so it runs in a cloud
  session. It fetches the runtime for the machine it runs on and starts it through the provider's
  client.
- **`live`**: `node scripts/fork-check.ts live` from the checkout (`--binary <path>` to name the
  CLI). It runs in a temporary repository and adds about six short sessions to the owner's
  Copilot history. Its on-demand MCP check uses a throwaway Copilot home that holds only a test
  MCP server. About one run in ten fails at full access with the file missing; `HANDOVER.md`,
  "`fork-check.ts`", says what to read before running it again. It cannot run one check alone.
- **`skill`**: no script. In a dev build or the installed app, start a new Copilot thread, pick a
  skill from the `$` menu as the first message and send it. It passes when Copilot follows the
  skill.
- **`request`**: no script. Send the same first message in a new thread on a build of the
  release-plus-provider base and on the branch, in a Copilot home that has skills, and compare
  the context meter.
- **`app`**: on the Windows machine, build with `vp run dist:desktop:win:x64` and install it
  (`HANDOVER.md`, "Windows check for the next build", has the precautions). Then look at:
  - Settings > Providers shows the installed CLI's version and the on-demand switch;
  - one Copilot thread streams a reply;
  - the Free thread titles switch and its time limit;
  - changing the reasoning level keeps a chosen Long context window;
  - `/model` appears once in the `/` menu, and the Long option shows its cost note.

## Reading the results

- **SKIP and INFO lines are not failures.** The Long context check needs a sign-in that lists such
  a model, and whether `git status` asks under approval required is Copilot's decision.
- **Provider list** (a new file lists other providers but not Copilot): add Copilot to it, or list
  it in `scripts/fork-copilot-gaps.txt` with a reason. Delete stale lines it reports.
- **Test failure in a file our commits do not touch**: run that one test on the bare release tag.
  If it fails there too, it is not ours.
- **DIFF lines**: these commits changed against the previous branch. Read
  `git range-diff <old base>..<old head> <new base>..HEAD` for those commits only. A few changed
  context lines are normal.

## Noise

Known causes of failures that are not ours. Name them once in a report; do not investigate again.

- Windows machine: Playwright's Chromium is not installed, so `check:changed` reports its test
  step as failed. Knip's export check ran out of memory on 2026-12-08 and passed on 2026-12-09.
- Cloud containers: Node 22, running as root, and a missing Chromium fail tests on a bare release
  tag too.
