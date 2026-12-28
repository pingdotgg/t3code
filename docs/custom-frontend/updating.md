# Better T3 releases

`main` is the production branch. It tracks `fork/main` in the maintainer checkout.
Start each feature from current main in its own branch and worktree. Keep experiments there until
approved. The maintainer Mac follows the same signed releases as other Macs. A preview installation
is temporary and should keep a copy of the previous build for rollback.

## Ship a feature

1. Check the diff against main and include only approved work. Add the user-visible changes to
   [changes.md](./changes.md), under a heading with the date and a short title. Merge to main and push to the fork after approval.
2. Run **Better T3 compatibility** on main. Leave **Publish** off for a rehearsal. This builds,
   signs, and tests the push without changing the branch or publishing a download.
3. For an approved release, run it with **Publish** on. This works even for the current Nightly.
   Scheduled runs skip versions already published. Check the signed `latest.json` and both archives
   after publication. A second build for one Nightly keeps the original tag and advances the
   signed sequence. The manifest identifies the actual commit.

## Fix the public release

The publish watcher checks for new Nightlies every ten minutes. GitHub handles clean merges.
On a conflict or three failed runs the watcher starts a repair thread. Check the live main tip
before doing any work. If the fix already landed, stop and clean up your own temporary files.

1. Fetch main from the remote named in the prompt. Work in a detached worktree of that tip next
   to the repository. Keep the primary checkout and all feature worktrees untouched.
2. Read AGENTS.md and [design.md](./design.md). Merge the upstream Nightly tag with
   `git -c merge.ours.driver=true merge --no-ff <tag>`. Preserve the Nightly as the second parent.
   Keep upstream behavior and adapt existing customizations to its structure. Keep feature
   branches out of this merge. Compatibility updates do not need a changelog entry.
3. Recheck remote main before expensive work. Run focused checks for the conflicts and inspect
   changed UI in light and dark. Run local tasks one at a time. GitHub runs the production build,
   web typecheck and updater tests. If main moved, check whether another repair already resolved
   the problem before integrating anything.
4. Push the checked result to main on the named fork without force. Never push to upstream.
   Verify the compatibility workflow completes and the public manifest matches. Remove only
   your temporary worktree. Report the published version and any checks that could not run.

## Automation

The workflow and its production environment use main. The build job has no signing credentials.
The publish job verifies the candidate against the approved base and upstream tag before signing.
The deploy key allows upstream changes to workflow files. Keep the environment restricted to main.
The repository variable `BETTER_T3_CI=enabled` enables publication. The scheduled job backs up
the Mac watcher. Three failures for the same version and base pause automatic retries.

On the maintainer Mac, run `T3CODE_BRANCH=main T3CODE_CONFLICT_PUSH=fork T3CODE_PUBLISH= scripts/custom-frontend/install.sh`
from main to refresh the watcher and signed download service. It fast-forwards a clean main checkout
when possible. A dirty checkout or a feature branch can stay in place while signed updates continue.
Use `~/.local/bin/t3-frontend update` to check the installed Nightly. The legacy local publishing
option must stay off while GitHub publishes. Ordinary downloads use `get.sh`.

- Each T3 Code version has one GitHub release, `better-t3-<version>`. Its `latest.json` names the
  current build. To withdraw a build, publish a newer one: installed copies never go back.
- A release also holds a complete build of about 65 MB. The release marked **Latest** on GitHub gives
  it to new installs whose T3 Code is newer than any build. Don't mark another one by hand.
- The update popup in the sidebar lists the lines of [changes.md](./changes.md) that a person doesn't
  have yet. Without a new line it only says that an update is ready. The GitHub release gets the newest
  section, and https://better-t3.paolo.sh/releases reads the file at the commit named in the latest
  signed `latest.json`, so it shows a release only once people can install it.
- Builds are signed with `~/Library/Application Support/Better T3 Publisher/signing-key.pem`. **Back it
  up and never commit it.** Installed copies trust only `release-key.pub`, so with the key lost,
  everyone has to install again, and with it stolen, someone else can publish to them.

## Try it yourself

```bash
node apps/web/scripts/custom-frontend/frontendSandbox.ts
```

This opens a second T3 Code with its own data and helper, installs Better T3 into it with `get.sh`, and
then takes one letter at a time to bring out a new Better T3, a new T3 Code, or both. Your own T3 Code
keeps running. `q` deletes everything again.

- `--build <folder>` uses a finished build instead of making one.
- `--next <app>` updates to a real newer T3 Code, such as one unpacked from its release. Without it, the
  update is the same app with a higher version number.
