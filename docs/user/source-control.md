# Source control

T3 Code integrates with GitHub, GitLab, Forgejo, Gitea, Bitbucket, Azure DevOps, GitCafe, Cursor Origin, Linear, and Jira Cloud to clone/publish repos, review and merge pull requests, manage issues, and watch CI.

## Connect an account

Install Git and authenticate on the machine running your T3 Code server (for remote environments, do this on the remote machine), then click **Rescan** in **Settings → Source control & issues**.

| Host                | Setup                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub**          | 1) Save a token in **Settings → Source control & issues → GitHub**, 2) set `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` + `GH_HOST` for Enterprise), or 3) sign in with [GitHub CLI](https://cli.github.com/) 2.81.0+ (`gh auth login`; use `--hostname` for Enterprise). Pick accounts or disable hosts in Settings when multiple `gh` logins exist.                                                                                |
| **GitLab**          | Install [GitLab CLI](https://gitlab.com/gitlab-org/cli) and run `glab auth login`.                                                                                                                                                                                                                                                                                                                                        |
| **Forgejo / Gitea** | Install [`fj`](https://codeberg.org/forgejo-contrib/forgejo-cli) (`fj --host https://your-server auth add-token`) or [`gt`](https://gitea.com/gitea/cli) 2.0+ (`gt auth login --host https://your-server`; it replaces the archived `tea`, so sign in again). Prefers `fj`, falls back to `gt` (use `gt` for subpath-hosted servers). Use full URLs when multiple servers exist.                                          |
| **Bitbucket**       | Save a repo/project/workspace **Access token** or **Atlassian email + API token** (see [Bitbucket tokens](#bitbucket-tokens) for what access each token needs) in **Settings → Source control & issues → Bitbucket**, or set `T3CODE_BITBUCKET_ACCESS_TOKEN` / `T3CODE_BITBUCKET_EMAIL` + `T3CODE_BITBUCKET_API_TOKEN` in the server env (or [`service.env`](./background-service.md#configure-the-service-environment)). |
| **Azure DevOps**    | Install [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/), run `az extension add --name azure-devops`, then `az login`.                                                                                                                                                                                                                                                                                           |
| **GitCafe**         | Save a token in Settings, set `CAFE_TOKEN` (+ `CAFE_HOST`), or install `@gitcafe/cli` and run `cafe auth login --host https://git.cafe/api`. Line comments are not yet supported; stack merges/updates are native.                                                                                                                                                                                                        |
| **Cursor Origin**   | Install [Origin CLI](https://cursor.com/docs/origin/cli) and run `origin auth login` (`origin auth setup-git` if push prompts for credentials). Uses private HTTPS repos; GitHub-mirrored PRs stay on GitHub.                                                                                                                                                                                                             |
| **TanStack Source** | Save a token in Settings, set `SRC_TOKEN`, or run `src auth login --web`. Supports live CI logs, private PRs on public repos, and issues.                                                                                                                                                                                                                                                                                 |

### Bitbucket tokens

- **Access token**: Create it in the settings of the repository, project, or workspace it should reach. It reaches nothing else. Give it read and write access to repositories and pull requests. A read-only token can show pull requests but cannot open, comment on, or merge them. To publish new repositories, use a workspace access token and also give it the `repository:admin` scope. A repository or project access token cannot publish.
- **Atlassian email + API token**: The token reaches every repository your Atlassian account can. Click **Create an API token** under the API token field. It opens Atlassian's token page with the Bitbucket app, every scope T3 Code uses, and a 30-day expiry already selected. You can change the expiry before you create the token. The scopes are `read:user`, `read:workspace`, `read:repository`, `write:repository`, `admin:repository`, `read:pullrequest`, and `write:pullrequest` (each ending in `:bitbucket`). `admin:repository` is only needed to publish new repositories. Use the same scopes for a token you set in the server env. A saved access token wins over the API token, so clear the **Access token** field when you switch to an API token.

> Note: Git `push` and `clone` still require Git SSH/HTTPS credentials on the server, separate from API tokens.

> Note: With several `gt` servers and no `fj` login, `owner/repo` and newly published repositories go to `gt`'s default server (`gt config set default_host https://your-server`). With several `gt` accounts on one server, pick one with `gt auth switch <user> --host https://your-server`. If an SSH remote uses a different host name than the server's web address, run `gt config set ssh_host <ssh-host> --host https://your-server`.

## Show Git actions

Web and desktop hide **Git actions** by default, even after an update if you have no saved preference. To show the row, turn on **Git actions** in the thread details card's right-click menu or in **Settings → Appearance → Thread details**.

Select **Cancel** during **Push** or **Commit & push** to stop the action. This keeps any completed commits and won't undo a push the remote already accepted.

After rebasing a published branch, use **Push** and confirm **Force push with lease**. The push stops if the upstream changed since T3 Code last fetched it.

## Start, clone, or publish a project

- **New project**: Run **New project** from the command palette (`Cmd/Ctrl+K`) or **Add Project** to initialize a new Git repo in `~/.t3/projects/<slug>` with a README, icon, and first commit (optionally creating a private GitHub repo).
- **Clone**: Use **Add Project** to pick a host (enable non-GitHub hosts in **Settings → Source control & issues**) or paste a Git URL or web page URL. Cloning runs in the background so you can draft your first prompt immediately; falls back to HTTPS if SSH auth fails, and to SSH if GitHub HTTPS auth fails. Enable **Clone into host folders** (**Settings → Threads**, or **Source control** on mobile) for `ghq`-style `<host>/<owner>/<repo>` paths.
- **Publish**: For a local repo without a remote, choose **Publish Repository** in [Git actions](#show-git-actions) to create the remote, add `origin`, and push commits.

## Review turn changes

A turn's diff shows only that turn's own edits, commits, and conflict fixes—excluding unrelated files brought in by a pull, merge, or rebase. Use the branch comparison to view everything changed against your base branch.

- **Commits view** (web/desktop): Switch the Diff pane source picker to **Commits** to inspect the latest 100 local commits one by one.
- **Commit links**: Links to local commits open in the Diff pane (follows **Settings → Diffs → Open pull requests in T3 Code**; `Cmd/Ctrl+Click` opens in browser).
- **Multi-repo projects**: Use the repository picker in the Diff pane and expand per-repo rows in thread details. See [Projects with several repositories](./multi-repo-projects.md).

## Create, review, and merge pull requests

- **Create**: Commit, push, and open PRs from a thread's [Git actions](#show-git-actions). Configure AI-generated commit/PR writing style in **Settings → Source control & issues → Commits & pull requests** (**Repository conventions** or **Custom instructions**).
- **Review**: Open **Pull requests** to inspect diffs, comments, checks, commits, and request reviewers. Draft line comments stay local until submitted. If new commits are pushed while you review, click **Load new commits** before merging or submitting.
- **Saved views**: Save and update filter/sort setups under **Views → Save current view** (stored per device).
- **Mark files viewed**: Check off files in the **Code** tab to collapse them (reopens as **Changed** on new pushes). Syncs natively with GitHub; stored on your T3 Code server for other hosts.
- **Mobile**: Open **Pull requests** across environments (cached lists, details, guides, and diffs stay readable offline). Tap **Work on PR** to start a thread using the project's workspace preference. Choose a new worktree to check out the PR separately.
- **Quick actions & options**:
  - Enable **Remove agent credits when merging** in **Settings → Source control & issues** to strip recognized agent co-author/generated-by trailers on GitHub merge/squash commits (keeps human co-authors).
  - Hold `Shift` in the GitHub PR list (web/desktop) to drag-close multiple PRs (`Esc` cancels).
  - GitHub, GitLab, and Azure DevOps support auto-merge; GitHub also supports approving fork workflows and opening revert PRs.
  - Azure DevOps comments must be edited on the host site; Bitbucket cannot reopen declined PRs.

Descriptions use the published source and target branches, so push your commits before regenerating a description.

For stacked branches, T3 Code looks for the nearest published ancestor branch with an open
review. It targets that branch and generates the title and description from only the changes
above it. An explicitly configured target takes priority. If equally close branches have open
reviews, choose the target with
`git config branch.<your-branch>.gh-merge-base <parent-branch>`.
Existing reviews keep their target and description.

On GitLab, merge the parent review first and delete its source branch as part of that merge.
GitLab then retargets the child review to the parent's target, such as `development`, so each
review can merge separately. Deleting the parent branch after merging does not trigger this
automatic retargeting.

### Review guides (beta)

Turn on **Settings → Source control & issues → Review guides** to add a **Guide** tab to pull requests. Click **Write guide** to have Claude or Codex read the PR in a temporary read-only checkout and produce an ordered tour of the change (highlighting **Look closely** spots and grouping mechanical changes at the end).

- Customize emphasis/ordering via **Review guide instructions** in **Settings → Source control & issues** (project-overridable).
- On web, select lines in any stop to add review comments or ask an agent about that stop.
- Agents can also generate guides for multiple PRs when asked. Choose **Rewrite guide** from the PR's **⋯** menu after new pushes.

**Push** and **Create MR/PR** group pending changes into logical commits before publishing. If there
are no pending changes, they publish the existing commits.

Use **Commit** to immediately group pending changes into logical commits with autogenerated messages. The options button beside **Commit** opens the commit dialog, which defaults
to **Logical commits**, splitting the selected files by responsibility and dependency. The planner
also reads the last 50 commits in the current branch or stack layer and can create `fixup!` commits
when a supplied commit introduced the specific behavior being corrected. If no suitable target is
in that window, it appends an ordinary new commit. Fixups are ready for a later autosquash rebase;
committing does not rebase the branch. Choose
**Single commit** to enter a message or create one commit. Both commit modes offer **Commit on new branch**, using your project’s
branch-naming rules. Use **Rewrite commits** to rebuild existing branch history; on web
and desktop it also offers regenerating selected commit messages without changing code.

Agent Git actions create one commit at a time, with generated or supplied messages. Agents can
group changes themselves, generate branch names, and create PRs/MRs. Automated logical commit
planning, commit rewriting, and PR/MR description regeneration are available through the app UI.

Logical commits run the repository's pre-commit check once for the complete selection. A failed
check stops the action. If the check changes staged content, review its edits and retry. The
generated commits are created with hooks disabled, so other commit hooks do not run for them.
Git versions older than 2.36 keep running hooks for each commit.

Use the options button beside a generated action to add context for that invocation. It applies
alongside your repository instructions. Plain pushes have no generation options; pushes that
commit pending changes do.

Splitting and rebuilding commits use the model and writing style from **Settings → Source Control**,
including project overrides. The model receives the diff and returns commit groups, their order, and
messages. T3 stages and commits those changes directly in your checkout, verifies the final tree,
and keeps a backup ref. The model does not run Git commands or edit files. Optional instructions in
`.t3code/commit-message.md` are included when present; **Grouping instructions** lets you guide the
split. Existing diff hunks are the smallest split units; new, renamed, and binary files stay whole.
Normal Git commit hooks still run.

Uncommitted changes can also be split on detached HEAD during a paused interactive rebase.
The rebase stays paused; review the new commits, then continue the rebase yourself.
Existing branch history requires a clean feature branch; leave the base branch blank to use the
repository default. Choose the first and last commits to regroup an inclusive range, such as the
last five commits. The default includes the whole branch. Earlier commits stay unchanged; later
commits keep their contents and messages but receive new IDs. If a later commit is a merge or
signed, extend the selected range through it.
Setup dialogs close when an action starts. Follow its running state in the Git sidebar or mobile
Git panel; commit splitting can be cancelled there. A notification shows the result when it
finishes. Nothing is pushed.

On the default branch or detached HEAD, **Create feature branch** appears first. **Commit**,
**Push**, and **Create MR/PR** create a feature branch before changing or publishing commits.
**Create a feature branch on the main ref** in the project’s Source control settings controls whether
Commit and Push create a branch first. It defaults off; saved project choices are preserved. Creating
an MR/PR still uses a feature branch.
Commit options still let you commit directly, including during a paused interactive rebase.

Use **Push** to group pending changes into logical commits and push the branch.
**Create MR/PR** commits pending changes, pushes, and creates the request from that updated state.
With a clean worktree, both actions skip committing.

After rebasing a published branch, use **Push** (or **Commit & push** with pending changes) and
confirm **Force push with lease**. The push
stops if the upstream changed since T3 Code last fetched it.

### Include project files in a PR or MR description

Set `hooks.changeRequestContext` in `.t3code/vcs.json` to compute extra context whenever T3 Code
creates or regenerates a description. The command runs in the current checkout on the connected
environment. It receives `T3_HEAD_BRANCH` and `T3_BASE_BRANCH` and must print a JSON array of
checkout-relative file paths to stdout. Use stderr for diagnostic output. Like the push hook, it
accepts a shell command string or an argv array for a command and its arguments.

For example, to include a branch-specific SQL file, including a gitignored one:

```json
{
  "hooks": {
    "changeRequestContext": [
      "node",
      "-e",
      "const branch = process.env.T3_HEAD_BRANCH.replace(/[^A-Za-z0-9._-]/g, '_'); console.log(JSON.stringify(['daten/sql/' + branch + '.sql']));"
    ]
  }
}
```

T3 Code supplies the files' full contents to the writer. Use `.t3code/change-request.md` to say
how to include them, such as copying the SQL into the template's SQL section. A missing file is
marked as missing; returning `[]` supplies no extra context. Paths are literal, so any discovery or
conditional selection belongs in the script.

The command has 30 seconds and can select at most 16 UTF-8 text files totaling 128 KB. Selected
paths must be checkout-relative; symlinks may point to shared files or directories outside the
checkout. Script errors, invalid output, unreadable files, and oversized context stop generation
instead of silently dropping content. Selected files are read from the current checkout, even when
regenerating a description for another branch. The configured command must be available on the environment; this example requires Node.js on PATH. An external
script is also possible, for example `["python3", ".t3code/mr-context.py"]`.

### GitLab MR creation rules

Configure `mergeRequestCreation` in `.t3code/vcs.json` to apply labels and GitLab quick actions
without asking the AI writer to generate them:

```json
{
  "mergeRequestCreation": {
    "always": {
      "labels": ["priority::normal"],
      "commands": ["/assign @maintainer", "/request_review @review-bot"]
    },
    "feature": { "labels": ["dev::Feature"] },
    "bugfix": { "labels": ["dev::Bug"] },
    "copyIssueMetadata": true,
    "closeIssueFromBranch": true
  }
}
```

`always` runs for every new MR. A range containing any `feat:` commit also runs `feature`;
a nonempty range containing only `fix:` commits runs `bugfix`. Scopes and breaking-change markers
are supported, such as `feat(api)!:`. Other ranges receive only the always rules. Merge commits are
ignored. Each stacked MR is classified from its own commits above its target branch.

`commands` contains single-line GitLab quick actions, not shell commands. For branches such as
`codex/issue-123`, `copyIssueMetadata` adds `/copy_metadata #123` and `closeIssueFromBranch` adds
`Fixes #123`. Issue metadata is copied before configured commands and labels are applied.

These rules run only when T3 creates a new MR. They are not replayed for existing MRs, pushes,
or regenerated descriptions. When configured, T3 removes quick actions from AI-generated descriptions
and appends the configured creation actions itself; literal examples in fenced code are preserved.
The rules are GitLab-specific and are ignored by other source-control hosts.
Set `mergeRequestCreation` to `{}` to suppress all creation actions while still excluding AI-generated commands.

### Run Git actions from an agent

Agents in a full-access thread outside plan mode can use the same workflows as the sidebar.
`t3_git_status` inspects the calling thread’s checkout and stack. `t3_git_action` can commit,
push, create a feature branch, or publish a PR/MR; its optional `instructions` add context.
Push does not create missing reviews. Use `commit_push_pr` to commit, push, and create them.
Agents can also regenerate review text, maintain stacks, and rewrite the current layer’s commits.
Actions show their running state in the sidebar, including logical commit and stack progress.

### Pull request sharing across environments

Disabled by default. In **Settings → Environments → Pull request sharing** (**Pull request routing** on mobile), opt in trusted environments to **Read PRs** or **Read and act** so review reads/actions can route through another connected environment signed into the same account on the same host (credentials never leave their machines). Enable on both source and target environments; only grant **Read and act** to environments you control.

## Linked pull requests and watching

Threads can link multiple PRs (even across repos on the same host). Creating a PR via Git actions, `gh pr create`, `glab mr create`, or an agent's `link_pull_request` links it automatically; manage links from **Linked items** or the command palette.
For a custom review URL, give the agent the full URL, repository path, and numeric review ID.
Without a supported hosting integration, the link is saved but its status cannot be tracked.

- **Agent PR tools**: Agents can read, open, update, comment on, and merge PRs in the thread's repo using your configured sign-in (refusing merges if the head moved since last read).
- **Watch / babysit a PR**: Ask an agent to watch or babysit a PR (or toggle it in **Linked items** / click the eye icon in thread details). The server polls every 2 minutes and wakes the agent on failed checks, passed required checks, new comments/reviews from others, conflicts, merge-queue drops, or merge/close.
  - Watched threads stay in the **Working** section while checks run (or until merge/close if the agent is waiting to act) and never auto-settle.
  - Watching stops automatically on merge/close, Stop, settle/archive, 10 comment-only wakes in a row, or 8 consecutive read failures. Subagents cannot watch PRs—the parent thread watches instead.

## Background CI

Create `.t3code/ci.json` to track CI after pushes made through T3, including MCP and stack
publication, and local Git pushes from your IDE or terminal while T3 is running. GitHub Actions and GitLab are supported, including pushes to `main` without a pull request. Tracking runs on the connected server, persists across
restarts, and leaves checkout actions available. The CI entry shows the pushed revision, job status
and recovery outcome; selecting it returns to the originating thread without switching branches.
Local pushes are detected from Git’s remote-tracking reflogs within about 20 seconds; fetches do not
start tracking. T3 scans configured projects and their thread worktrees. If exactly one thread matches
the pushed branch, the activity links to it; ambiguous pushes are tracked without automatic thread
repair. External pushes start CI tracking and recovery; local `afterPush` hooks still run only for T3
push actions. Pushes made before the server starts are not discovered retrospectively.

Use **Refresh CI** to recheck visible pipelines after retrying jobs. Failed or cancelled
entries resume tracking if the pipeline is running again; recovery allowances are preserved.
If no pipeline appears within two minutes of a push, tracking ends with **No pipeline found**,
without starting an automatic repair turn. This also covers pushes excluded by CI rules or path
filters. Use **Refresh CI** if a pipeline appears later. Pipelines that have already started are
tracked until they finish, regardless of how long they run.
T3 also checks whether CI is expected. GitLab uses a read-only pipeline simulation for branch
pushes; merge request contexts remain unknown. GitHub inspects workflow triggers at the pushed
revision, including exact branch exclusions and workflows that only run manually. Confirmed
exclusions finish immediately with their reason. Complex filters, unavailable configuration, or
insufficient permissions remain unknown and use the discovery window; no jobs are started by
these checks.

Successful activities disappear automatically. A newer push to the same repository and branch
replaces the previous revision's entry, including failed or cancelled CI. Older entries stay hidden
after restarts. Failed, cancelled, and skipped activities can also be dismissed manually; dismissal
applies across connected clients and persists across restarts. Running activities cannot be dismissed.

An empty `{}` enables tracking only. Add project-owned recovery predicates for known transient
failures:

```json
{
  "recovery": {
    "test-timeout": {
      "jobs": ["test:unit"],
      "match": ["python3", ".t3code/ci-recovery.py", "timeout"],
      "action": { "type": "retry-job" },
      "maxAttempts": 1
    },
    "database-reset": {
      "jobs": ["test:integration"],
      "match": ["python3", ".t3code/ci-recovery.py", "database"],
      "action": { "type": "play-job", "name": "reset:stack" },
      "maxAttempts": 1
    }
  }
}
```

`jobs` matches exact failed job names. Predicate commands receive JSON on stdin with `version: 1`,
`activity`, `pipeline`, `job`, and `tracePath`. The trace is a temporary file available for the
command's lifetime. Exit 0 permits recovery, exit 1 declines it, and any other exit reports a
classification error. Commands run from the directory containing `.t3code`, using argv directly.
Project scripts decide what a failure means; T3 has no project-specific failure classifications.

GitHub job names include their workflow name, such as `CI / build`. GitHub supports `retry-job`
recovery; `play-job` is available only on GitLab. GitHub tracks all workflows reported for the
pushed revision, so one successful workflow cannot hide another workflow's failure.

Ask the agent to watch a specific GitHub Actions run or job URL for a one-time completion
notification. This also works without a PR and uses the connected server's GitHub credentials.
The watch follows that workflow attempt or exact job, survives restarts, and ends on completion.
Stopping, settling or archiving the thread cancels its watches; the agent can also cancel one
individually. Watching CI does not require connecting GitHub to the agent provider's account.

The rule key identifies its persisted allowance for a pushed revision. T3 rechecks the remote head
and job before a recovery attempt and records the allowance before sending the request. A lost
response does not grant another attempt. The existing `afterPush` hooks finish before discovery;
CI monitoring does not hold the checkout's Git-action lock. Recovery does not create review requests.

To return unresolved failures to the agent, add:

```json
{
  "onUnresolvedFailure": {
    "action": "resume-originating-thread",
    "instructions": "Diagnose the failed job, fix supported source defects, verify and publish through T3. Report unsupported infrastructure failures without speculative source changes."
  }
}
```

This queues a turn in the originating thread even when its checkout is dirty or has changed. The
agent checks whether the published failure is still current, preserves unrelated work, and follows
the project's coordination policy to obtain checkout access. If it cannot safely proceed, it asks
a concrete question so the blocked work remains visible. The notification does not reserve a shared
checkout or authorize resetting another agent's work. Without this setting, unresolved failures
remain visible for manual investigation.

## Maintaining a local branch stack

Local Git actions use the checkout and cached tracking refs without fetching or waiting for MR
lookups. MR links load separately from the stack controls. Publishing, pulling, and explicitly
including the latest base contact the remote when needed.

The Git sidebar shows a suggested stack before tracking is enabled. **Update stack** starts tracking
it automatically; opening the view does not. Saving changes in **Edit layers** also starts tracking.
**Untrack** appears only while the stack is tracked.

Use **Edit layers** in the Git sidebar to give T3 an ordered list of existing branches,
from the oldest layer to the newest, and their base branch. T3 can suggest the order from local
branch ancestry, recorded parent relationships, or `glab` stack metadata. Adoption preserves branches and commits; afterward,
use T3 rather than another stack manager to maintain that stack.

In **Edit layers**, use **Add bottom branch** to insert an existing branch between the base and
first layer. Saving rebases the existing stack onto that branch, restores your selected layer,
and leaves remote branches unchanged. If a rebase stops, use **Continue** or **Abort** in the sidebar.
Commit or stash working changes before saving an insertion that requires rebasing.

Other hierarchy edits preserve commits and require branches to already follow the selected ancestry. A later branch can absorb separately tracked lower stacks when every layer of each lower stack is included in order; no untracking is needed. To divide the current branch into smaller layers, choose **Split at commit boundaries** in **Edit layers** and mark where each lower layer ends. Saving creates branches at those commits, with names generated from each layer’s committed changes and your repository naming policy. The current branch keeps the upper portion; existing commits and branch tips stay unchanged. Nothing is pushed.
When the top layer has uncommitted changes, **Create feature branch** creates and switches to a new
branch at that layer’s tip and appends it to the stack. The changes stay uncommitted, including their
staging state. This also works for a suggested stack and starts tracking it automatically.

Click a branch in the stack to switch the checkout and thread to it. Switching requires a clean
checkout and a target branch that is not checked out in another worktree.

Commit and its dialog commit only to the current layer. **Push** publishes branches from the
bottom through the current layer without creating reviews. **Create MR/PR** also creates missing
reviews through the current layer, each targeting its parent branch. Existing reviews are reused,
and the action remains available when a lower layer is missing a review. Upper layers are rebased locally only
when their parent history changed; up-to-date layers stay untouched, including in other worktrees.
Their remote branches and reviews are left unchanged. Publish those layers when they are ready.
Unambiguous local stacks are tracked automatically on their first publish. Rewriting commit
messages or regrouping commits is restricted to the current layer. Its parent is a fixed boundary;
selecting a range cannot include commits from lower layers.

**Update stack** rebases descendant branches onto their local parents without fetching or publishing them.
It leaves the first branch unchanged unless **Include latest base** is enabled, which fetches the
base and rebases the first branch onto it. With this option enabled, merged bottom layers are
removed from the stack and their local branches are deleted after the remaining layers update
successfully. If Git cannot delete a branch, it stays locally outside the stack. Branches with changes not present in the fetched base stay in the stack. Cleanup uses local Git
ancestry and tree comparisons, without querying MR status. Without the option, merged layers are kept. An aligned stack needs no changes; a single layer without
a base update is a no-op. Updating does not push, run post-push hooks, or create reviews.
Deleting a local layer branch removes it from tracking on the next update or push. Commits already
included in surviving descendants are retained and can be split into new layers through **Edit layers**.
Use the publishing actions when you are ready to update remote branches and reviews.
T3 can recover saved layer boundaries after an external rebase when Git records the rebase and the inherited commits remain an unchanged prefix on the stack’s base history. Changed or ambiguous boundaries still require correcting the hierarchy.
Temporary Git lock failures and clean rebase stops are retried automatically. If a persistent error
stops the update, T3 shows Git’s diagnostic and keeps **Continue** and **Abort** available. For file
conflicts, resolve and stage the files in the indicated checkout, then choose **Continue**; **Abort**
restores local branches.
**Untrack** stops T3 maintenance without deleting branches
and disables automatic tracking for those branches. Choose **Update stack** or save the hierarchy in **Edit layers** to enable it again.

Pushing a stack publishes branches through the selected layer and repairs existing MR targets.
It does not create missing MRs; use **Push & create MR** for that.
On GitLab, pushing and creating the stack's MRs also synchronize merge request
dependencies, including on a clean checkout. Each MR depends on its preceding layer's MR once both
exist. Other manual blockers remain unless the new chain still enforces them; T3 preserves those
requirements across later stack edits. Dependency synchronization requires GitLab Premium or Ultimate.

Rebasing requires a clean working tree. Branches checked out in another worktree must be released
before restacking; T3 does not change another checkout. Publishing checks remote branches and stops
for reconciliation when they have diverged instead of overwriting them.

## GitHub stacks

The Pull requests page displays stack layer positions and navigation:

- **Merge stack**: Merges the selected PR and every open layer below it together, respecting branch rules and merge queues.
- **Rebase stack**: Updates remote branches bottom-to-top without modifying your local checkout (may rewrite history and restart checks).

## Issues

Open **Issues** from the sidebar utility row or **Open issues** in the command palette to browse, filter, search, save views, comment, edit, and transition issues across GitHub, GitLab, Azure DevOps, Forgejo, Linear, and Jira Cloud.

- **Linear**: Connect an API key in **Settings → Source control & issues** and bind one or more teams per project (supports multiple Linear accounts). Agents file new issues in the first bound team unless another is named. An issue linked by its full URL needs no binding: any thread, No project threads included, can open and change an issue from a connected workspace, as far as your Linear account allows.
- **Jira Cloud**: Connect your site (`yourteam.atlassian.net`), account email, and an [API token](https://id.atlassian.com/manage-profile/security/api-tokens) in **Settings → Source control & issues**, then bind Jira projects (supports multiple Jira sites and accounts). Issues move along their workflow's transitions; reactions and linked pull requests are not available, and new issues are filed as a Task. On a Jira Service Management issue, a comment is an **Internal note** the customer never sees unless you switch it to **Reply to customer** before sending.
- **Link to threads**: Click **Link to this thread** on an issue beside a thread (or let agents call `link_issue`) to track it in **Linked items**.
- Remote issue writes require the `source-control:write` scope.

## Troubleshooting

- **Not authenticated**: Run the host's CLI login on the server and click **Rescan** (for Bitbucket/tokens, verify Settings or server env vars).
- **GitHub verification fails**: Upgrade `gh` to 2.81.0+ or save a token in Settings.
- **Push fails**: Check Git SSH/HTTPS credentials separately from API auth.
- **Background fetch or start from origin cannot authenticate, but `git fetch` works**: These fetches never prompt, so T3 Code clears `GIT_ASKPASS` for them. If a helper that never opens a dialog or waits for input supplies your credentials, set `T3CODE_GIT_PRESERVE_ASKPASS=1` in the server's environment (for the background service, in [`service.env`](./background-service.md#configure-the-service-environment)).
- **Fork PR badge missing**: Set upstream with `git branch --set-upstream-to=<remote>/<branch>`.

### Run a command after pushing

Set `hooks.afterPush` in `.t3code/vcs.json` to a shell command, a list of shell commands, or a list of argv arrays to run after a successful push. Commands run in order and stop on failure. It runs in the repository working directory. T3 waits for it and reports a non-zero exit as an action failure. Pull request creation runs concurrently with the hook; an up-to-date branch does not run it.

For a stack, these commands run once per changed branch with that branch checked out, including
when resuming publication through **Continue**. Unchanged branches are skipped. If a hook
fails, the remote push remains complete; **Continue** retries the unfinished branch without rerunning
hooks for branches that already finished. Git's native `pre-push` hook still runs once for the atomic
push and receives all of its branch updates together.
