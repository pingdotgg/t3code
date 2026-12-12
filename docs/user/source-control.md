# Source control

T3 Code integrates with GitHub, GitLab, Forgejo, Gitea, Bitbucket, Azure DevOps, GitCafe, Cursor Origin, Linear, and Jira Cloud to clone/publish repos, review and merge pull requests, manage issues, and watch CI.

## Connect an account

Install Git and authenticate on the machine running your T3 Code server (for remote environments, do this on the remote machine), then click **Rescan** in **Settings → Source control & issues**.

| Host                               | Setup                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub**                         | 1) Save a token in **Settings → Source control & issues → GitHub**, 2) set `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` + `GH_HOST` for Enterprise), or 3) sign in with [GitHub CLI](https://cli.github.com/) 2.81.0+ (`gh auth login`; use `--hostname` for Enterprise). Pick accounts or disable hosts in Settings when multiple `gh` logins exist.                                                                                |
| **GitLab**                         | Install [GitLab CLI](https://gitlab.com/gitlab-org/cli) and run `glab auth login`.                                                                                                                                                                                                                                                                                                                                        |
| **Forgejo / Gitea**                | Install [`fj`](https://codeberg.org/forgejo-contrib/forgejo-cli) (`fj --host https://your-server auth add-token`) or [`gt`](https://gitea.com/gitea/cli) 2.0+ (`gt auth login --host https://your-server`; it replaces the archived `tea`, so sign in again). Prefers `fj`, falls back to `gt` (use `gt` for subpath-hosted servers). Use full URLs when multiple servers exist.                                          |
| **Bitbucket**                      | Save a repo/project/workspace **Access token** or **Atlassian email + API token** (with repo/PR read-write, `read:user:bitbucket`, `read:workspace:bitbucket`) in **Settings → Source control & issues → Bitbucket**, or set `T3CODE_BITBUCKET_ACCESS_TOKEN` / `T3CODE_BITBUCKET_EMAIL` + `T3CODE_BITBUCKET_API_TOKEN` in the server env (or [`service.env`](./background-service.md#configure-the-service-environment)). |
| **Azure DevOps**                   | Install [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/), run `az extension add --name azure-devops`, then `az login`.                                                                                                                                                                                                                                                                                           |
| **GitCafe**                        | Save a token in Settings, set `CAFE_TOKEN` (+ `CAFE_HOST`), or install `@gitcafe/cli` and run `cafe auth login --host https://git.cafe/api`. Line comments are not yet supported; stack merges/updates are native.                                                                                                                                                                                                        |
| **Cursor Origin**                  | Install [Origin CLI](https://cursor.com/docs/origin/cli) and run `origin auth login` (`origin auth setup-git` if push prompts for credentials). Uses private HTTPS repos; GitHub-mirrored PRs stay on GitHub.                                                                                                                                                                                                             |
| **TanStack Source** (private beta) | Set `T3CODE_FEATURE_FLAGS=tanstack_source` and restart the server. Save a token in Settings, set `SRC_TOKEN`, or run `src auth login --web`. Supports live CI logs, private PRs on public repos, and issues.                                                                                                                                                                                                              |

> Note: Git `push` and `clone` still require Git SSH/HTTPS credentials on the server, separate from API tokens.

> Note: With several `gt` servers and no `fj` login, `owner/repo` and newly published repositories go to `gt`'s default server (`gt config set default_host https://your-server`). With several `gt` accounts on one server, pick one with `gt auth switch <user> --host https://your-server`. If an SSH remote uses a different host name than the server's web address, run `gt config set ssh_host <ssh-host> --host https://your-server`.

## Start, clone, or publish a project

- **New project**: Run **New project** from the command palette (`Cmd/Ctrl+K`) or **Add Project** to initialize a new Git repo in `~/.t3/projects/<slug>` with a README, icon, and first commit (optionally creating a private GitHub repo).
- **Clone**: Use **Add Project** to pick a host (enable non-GitHub hosts in **Settings → Source control & issues**) or paste a Git URL or web page URL. Cloning runs in the background so you can draft your first prompt immediately; falls back to HTTPS if SSH auth fails, and to SSH if GitHub HTTPS auth fails. Enable **Clone into host folders** (**Settings → Threads**, or **Source control** on mobile) for `ghq`-style `<host>/<owner>/<repo>` paths.
- **Publish**: For a local repo without a remote, **Publish Repository** creates the remote, adds `origin`, and pushes commits.

## Review turn changes

A turn's diff shows only that turn's own edits, commits, and conflict fixes—excluding unrelated files brought in by a pull, merge, or rebase. Use the branch comparison to view everything changed against your base branch.

- **Commits view** (web/desktop): Switch the Diff pane source picker to **Commits** to inspect the latest 100 local commits one by one.
- **Commit links**: Links to local commits open in the Diff pane (follows **Settings → Diffs → Open pull requests in T3 Code**; `Cmd/Ctrl+Click` opens in browser).
- **Multi-repo projects**: Use the repository picker in the Diff pane and expand per-repo rows in thread details. See [Projects with several repositories](./multi-repo-projects.md).

## Create, review, and merge pull requests

- **Create**: Commit, push, and open PRs from a thread's Git actions. Configure AI-generated commit/PR writing style in **Settings → Source control & issues → Commits & pull requests** (**Repository conventions** or **Custom instructions**).
- **Review**: Open **Pull requests** to inspect diffs, comments, checks, commits, and request reviewers. Draft line comments stay local until submitted. If new commits are pushed while you review, click **Load new commits** before merging or submitting.
- **Saved views**: Save and update filter/sort setups under **Views → Save current view** (stored per device).
- **Mark files viewed**: Check off files in the **Code** tab to collapse them (reopens as **Changed** on new pushes). Syncs natively with GitHub; stored on your T3 Code server for other hosts.
- **Mobile**: Open **Pull requests** across environments (cached lists, details, guides, and diffs stay readable offline). Tap **Work on PR** to start a worktree thread on the PR's branch.
- **Quick actions & options**:
  - Enable **Remove agent credits when merging** in **Settings → Source control & issues** to strip recognized agent co-author/generated-by trailers on GitHub merge/squash commits (keeps human co-authors).
  - Hold `Shift` in the GitHub PR list (web/desktop) to drag-close multiple PRs (`Esc` cancels).
  - GitHub, GitLab, and Azure DevOps support auto-merge; GitHub also supports approving fork workflows and opening revert PRs.
  - Azure DevOps comments must be edited on the host site; Bitbucket cannot reopen declined PRs.

### Review guides (beta)

Turn on **Settings → Source control & issues → Review guides** to add a **Guide** tab to pull requests. Click **Write guide** to have Claude or Codex read the PR in a temporary read-only checkout and produce an ordered tour of the change (highlighting **Look closely** spots and grouping mechanical changes at the end).

- Customize emphasis/ordering via **Review guide instructions** in **Settings → Source control & issues** (project-overridable).
- On web, select lines in any stop to add review comments or ask an agent about that stop.
- Agents can also generate guides for multiple PRs when asked. Choose **Rewrite guide** from the PR's **⋯** menu after new pushes.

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
- **Fork PR badge missing**: Set upstream with `git branch --set-upstream-to=<remote>/<branch>`.

## Add a source control plugin

Every host T3 Code supports is a source control plugin. The hosts above ship with T3 Code, and you can add one for a host it does not know, such as your organization's own review system. Install the plugin on the machine running the T3 Code server; every client connected to that server can then use it.

Put each plugin in its own directory under `~/.t3/plugins/source-control/` (or `<T3CODE_HOME>/plugins/source-control/` for a custom server home). Name the directory after the plugin's kind, and put a `plugin.mjs` file in it. Its default export is a function that receives T3 Code's plugin API, `t3`, and returns the plugin. Install only code you trust: it runs inside the server with the server account's permissions.

This `review-hub/plugin.mjs` recognizes remotes on `git.example.com`, matches review URLs, and looks up the review for the current branch's commit from an internal service:

```js
export default (t3) => {
  const { Effect } = t3;
  const kind = t3.SourceControlProviderKind.make("review-hub");
  const label = "Review Hub";
  const definition = t3.Definition.defineSourceControl({
    ...t3.Definition.UNKNOWN_SOURCE_CONTROL_CLIENT,
    kind,
    label,
    pickerLabel: label,
    publicHost: "git.example.com",
    changeRequestUrlPatterns: [
      {
        host: "reviews.example.com",
        repositoryHost: "git.example.com",
        path: "/c/{repository}/+/{number}",
      },
    ],
    changeRequestUrlTemplate: "https://reviews.example.com/c/{repository}/+/{number}",
    recognizeRemote: (remote) =>
      remote.host === "git.example.com"
        ? { kind, name: label, baseUrl: "https://git.example.com" }
        : null,
  });

  const lookup = async (commit) => {
    const response = await fetch(`https://reviews.example.com/api/by-commit/${commit}`);
    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`Review lookup failed (${response.status})`);
    return [await response.json()];
  };

  return t3.defineSourceControlPlugin({
    apiVersion: 1,
    definition,
    loadDriver: async () =>
      t3.Driver.defineSourceControlDriver({
        kind,
        definition,
        make: Effect.gen(function* () {
          const { git } = yield* t3.SourceControlHost.SourceControlHost;
          const fail = (input) => (cause) =>
            new t3.SourceControlProviderError({
              provider: kind,
              operation: "listChangeRequests",
              cwd: input.cwd,
              detail: "Could not look up the review.",
              cause,
            });
          return {
            sourceControl: {
              ...t3.unsupportedProvider(kind),
              listChangeRequests: (input) =>
                git.resolveCommit({ cwd: input.cwd, revision: input.headSelector }).pipe(
                  Effect.flatMap(({ commitSha }) =>
                    Effect.tryPromise({ try: () => lookup(commitSha), catch: (cause) => cause }),
                  ),
                  Effect.map((reviews) =>
                    reviews.map((review) => ({
                      provider: kind,
                      number: review.id,
                      title: review.title,
                      url: review.webUrl,
                      baseRefName: review.target,
                      headRefName: input.headSelector,
                      state: review.state, // "open", "closed" or "merged"
                      updatedAt: t3.Option.none(),
                    })),
                  ),
                  Effect.mapError(fail(input)),
                ),
            },
            discovery: {
              type: "api",
              kind,
              label,
              installHint: "Install the Review Hub plugin on the server.",
              probeAuth: Effect.succeed(t3.Discovery.providerAuth({ status: "authenticated" })),
            },
            pullRequests: null,
          };
        }),
      }),
  });
};
```

`unsupportedProvider` answers every operation the plugin does not implement, so this one only reads reviews. The server shares each plugin's metadata (`label`, `icon`, `changeRequest`, `publicHost`, `cliSignIn`, `changeRequestUrlPatterns`, `changeRequestUrlTemplate`) with connected web, desktop, and mobile clients so icons, labels, sign-in instructions, and review links work without rebuilding clients.

- **Pull requests page**: Setting `pullRequests: null` tells clients that the host does not list reviews on the **Pull requests** page while branch and linked reviews continue to work. Implement `pullRequests` (using `t3.PullRequestProvider` and `t3.PullRequestChecks`) to populate the page, returning `checksState` from `list` or deferred `listChangeRequestStats`.
- **Review-ref hosts**: For Gerrit-style hosts that open reviews by pushing directly to a ref such as `refs/for/<base>` instead of a branch, implement `submitCommitForReview` on `sourceControl` (passing `pushes: true` to `git.execute` when pushing).
- **Credentials and examples**: Plugins share the same interface as the hosts T3 Code ships with, whose [source](https://github.com/pingdotgg/t3code/tree/main/source-control-plugins) shows how to create reviews, check them out, and more. Plugins cannot add custom host settings yet, so configure credentials on the server (for example in environment variables or a host CLI; set `cliSignIn` on `definition` to show the login command and token URL in Settings).

Restart the server to load the plugin. It appears in **Settings → Source control & issues** on every connected client, and checkouts whose remote it recognizes show their reviews. A plugin that fails to load is skipped and logged. To uninstall, remove its directory and restart the server.
