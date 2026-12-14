# Verification checklist

The one list of checks for this fork. Read it when you verify; do not rebuild it from `FORK.md`
or `HANDOVER.md`. It is meant to be cheap: do not run repo-wide checks, review whole commits, or
re-test upstream's own changes.

## Rules

1. **Skip what is not owed.** Run this with the first commit in the row's "Clear through":

   ```sh
   git diff --name-only <commit> HEAD -- packages/provider-copilot/src \
     packages/provider-copilot/package.json packages/provider-acp packages/provider-acp-registry \
     apps/server/src/provider ':!*.test.ts' ':!**/forkLive.ts'
   ```

   A check is owed when the output has a file its "Owed when" names. No output means it is not
   owed. A row that says Never is owed. Docs, tests and the fork's own scripts never make a check
   owed; for those, run `vp fmt --check` on the files in the commits to push, and any test that
   changed. A rebuild and a sensslen pickup make every check owed. You can tell by the recorded
   commit: after either, it is no longer an ancestor of HEAD.

2. **A change the check cannot see does not make it owed.** When the output names a file but the
   change is something the row lists under "Cannot show", skip the check, say so in one line and
   move the row's commit forward (rule 6), so the next run does not decide it again.
3. **No Copilot session outside a row.** On the owner's machine every SDK or CLI session is
   signed in, also under a scratch `COPILOT_HOME`, and spends their requests. Ask before a row
   that costs Copilot turns unless the owner asked for that check. If you cannot ask, report it
   as OWED.
4. **Quote a result only for what its row proves.**
5. **Report one line per check**: PASS, FAIL, SKIP (not owed) or OWED (not run, with the reason),
   and the Copilot turns it spent.
6. **Record a pass or a rule 2 skip** by overwriting the row's "Clear through": first the commit
   you are on, then where the check last really passed, with the date and the CLI version. One
   line; never append a history. Leave the edit uncommitted and name it in your report. A push
   does not wait for it.
7. **A review by other agents is not verification.** Run one only when the owner asks.

## Checks

| Check     | Proves                                                                 | Cannot show                                                | Cost                          | Owed when                                                                                 | Clear through                                                                    |
| --------- | ---------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `verify`  | Our commits are consistent and the changed code passes its own checks  | On Windows, tests outside the three commands in its how-to | Free, about 4 minutes         | Any file in the output                                                                    | `c7cd5305c0`; passed there, 2026-12-09                                           |
| `dry`     | The runtime the SDK pin is built for starts and agrees on the protocol | The installed CLI, or a model reply                        | Free, about 1 minute          | Rebuild, or `package.json` in the output                                                  | `241ff12953`; passed there, 2026-12-14, SDK runtime 1.0.125                      |
| `live`    | The installed CLI works with the pin: approvals, on-demand MCP, titles | Skills and whatever else config discovery loads            | Up to 8 prompts plus fallback | Any file in the output                                                                    | `c7cd5305c0`; passed at `0394a73604`, 2026-12-09, CLI 1.0.122                    |
| `skill`   | A skill picked as the first message of a new thread runs               | Plugin skills, unless one is installed                     | 1 Copilot turn, or the owner  | `adapter.ts` (either package), `copilotSdkEvents.ts`, `copilotSdkRuntime.ts`, `status.ts` | `77416ffd3d`; passed there, 2026-12-10, CLI 1.0.120                              |
| `request` | What config discovery adds to a thread's first request                 | Another machine's Copilot home                             | 2 Copilot turns, or the owner | `copilotSdkRuntime.ts`, `copilotSdkClient.ts`                                             | `77416ffd3d`; measured there, 2026-12-10, CLI 1.0.120: 50.3k before, 59.0k after |
| `app`     | The installed Windows build shows and does what `live` cannot reach    | Anything on a phone                                        | The owner, about 10 minutes   | Rebuild, SDK bump, or a commit of ours changes Settings or the composer                   | `77416ffd3d`; passed there, 2026-12-10, CLI 1.0.120                              |

## How to run each

- **`verify`**: `node scripts/fork-check.ts verify --old origin/feat/github-copilot-provider-stable`,
  in the background; it takes about four minutes.
  - It needs `pnpm` and `node_modules/.bin` on `PATH`. The Windows machine has no global pnpm:
    `npm install --prefix <a temp folder> pnpm@<version from packageManager>` and add that
    folder's `node_modules/.bin`.
  - It checks conflict markers in our commits, that the SDK pin matches the licence override and
    the release-age exclusion, a frozen install, files that list other providers but not Copilot,
    and `vp run check:changed` against the release tag. Under `check:changed` it prints only the
    steps that failed.
  - On the Windows machine the `test` step always ends in a browser launch error and gives no
    result per file. There `verify` passes when the four lines before `check:changed` are PASS,
    `test` is the only step listed under it as FAIL, the only error is Chromium's
    `Executable doesn't exist`, and these pass: `vp test run` in `packages/provider-copilot`,
    `vp test run src/provider/ModelManifest.test.ts` in `apps/server`, and
    `vp test run src/components/settings/ProviderSettingsForm.test.ts` in `apps/web`.
- **`dry`**: `node scripts/fork-check.ts dry`. It needs no installed CLI, so it runs in a cloud
  session. It fetches the runtime for the machine it runs on and starts it through the provider's
  client.
- **`live`**: `node scripts/fork-check.ts live` from the checkout (`--binary <path>` to name the
  CLI). It runs in a temporary repository and adds about six short sessions to the owner's
  Copilot history. Its on-demand MCP check uses a throwaway Copilot home that holds only a test
  MCP server. Use `live --auto-only` for one prompt with no retry. It checks the CLI's actual
  Assisted verdict against T3's approval prompt and the file on disk. Use `live --steer-only`
  for one prompt and one steer: it checks the steer's mark in Copilot's history, the fork
  boundary and how the turn ends. Use `live --edges-only` for Stop before a prompt is sent and
  the restore after `/allow-all` (both free), then one Autopilot prompt with two steers. All
  three passed on 2026-12-14, CLI 1.0.125. A partial run leaves the
  full row outstanding. A prompt can make multiple model calls. Report skipped cases separately.
- **`skill`**: no script. In a dev build or the installed app, start a new Copilot thread, pick a
  skill from the `$` menu as the first message and send it. It passes when Copilot follows the
  skill.
- **`request`**: no script. Send the same first message in a new thread twice, in a Copilot home
  that has skills: once on `1562e1cbe6`, the last commit before threads loaded the user's
  Copilot config, and once on the branch. Read the context meter after each. There is no pass
  mark: record both readings and the owner judges them.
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
- **DIFF lines**: a line that starts `-:` with 0 changed lines is a commit the branch has added
  on top; there is nothing to read. Any other line is a commit that changed against the previous
  branch, which happens after a rebuild. Read
  `git range-diff <old base>..<old head> <new base>..HEAD` for those commits only. A few changed
  context lines are normal.

## Noise

Known causes of failures that are not ours. Name them once in a report; do not investigate again.

- Windows machine: Playwright's Chromium is not installed, so `check:changed` reports its test
  step as failed. Knip's export check ran out of memory on 2026-12-08 and passed on 2026-12-09.
- Cloud containers: Node 22, running as root, and a missing Chromium fail tests on a bare release
  tag too.
