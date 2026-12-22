# Settings and project overrides

T3 Code separates **device preferences** (saved locally per browser/device, like Appearance and Confirmations) from **server settings** (stored on each environment, like Threads, Worktrees, and Source control).

On web and desktop, the "Applying settings for …" sentence at the top of Settings pages picks
the project and environment a change applies to. Pages that only hold device preferences, such as
Appearance, don't show it. They start at **All projects** on the local environment.
Your selection stays as you move between categories or search for a setting.

## Scope and inheritance

Use the **"Applying settings for …"** selector at the top of Settings (web/desktop) or the header filter (mobile) to choose which **environment(s)** and **project** you are editing:

When the selected environments disagree, the control shows **Mixed** in place of a value and the
layers icon turns amber. Picking a value applies it to every selected environment.

Changing an environment value never touches a project's own override. When projects override the
setting you are editing, the layers icon counts them and the chain lists each one with its value:
click a project to jump to it, or **Reset all** to make those projects follow the environment
again.

Providers and diagnostics are per machine: they show one environment at a time, the primary
one until you pick another. Every other setting fans out to the selection.

With a project selected, a provider's switch in **Settings → Providers** turns it on or off for
that project only, in either direction: a provider off on the machine can be used in one project,
and one on everywhere can be kept out of another. That project's model pickers follow the switch,
and no new turn there can start on a provider it turned off, including queued messages and
follow-ups from delegated tasks. A turn already running when the switch flips finishes. A delegated
task's result still lands in its parent thread, which sees it on its next turn. Reset returns the project to the
machine's setting. Every other provider setting stays per machine.

On mobile, open **Settings** and use the filter in its header to choose connected environments
and a project. The filter stays available in server-setting pages. With **All projects** selected,
the server-setting pages, such as Threads, Source control & issues and Worktrees, edit the selected
environments' defaults. Choosing a project edits its overrides on the selected
environments. Use **Use defaults** in a page to remove that page's project overrides.
Open **Settings → Projects** to rename the project across its selected
connected checkouts and see where those checkouts live.
Settings that are environment-wide stay read-only while a project is selected. When selected
targets disagree, a control shows **Mixed** until you choose one value. Appearance, keyboard,
and other phone-only settings ignore the filter.

## Import existing folders

Use **Settings > Projects > Import folders**, or choose **Import folders** when adding a project.
On web and desktop, choose the environment in Settings or the add-project menu before opening
the importer. Browse to the parent directory and select the folders to import.
**Select available** skips existing projects and other copies of repositories
already selected or added; you can select a different checkout explicitly. Selections remain
while browsing other directories. With a project or group selected, **Sibling folders** in the
importer jumps to a repository's parent directory. Groups with repositories in different directories
offer a choice of locations. Switching to a location on another environment starts a new selection.
On mobile, choose the environment in the import flow, or use **Import sibling folders** in project settings.

Importing registers existing folders without copying files, initializing Git, or starting threads.
Duplicate directories, including symbolic links to an existing project, are skipped. Successful
imports are kept if another folder fails; retry the remaining folders after correcting the error.

## Repository groups

On web and desktop, use **New thread in...** in the command palette to select projects,
then choose **Start**. Select a project again to remove it from the selection.
You can also combine projects in a new draft's project picker. Choose projects from one environment,
with at most 16 distinct repository directories. The first selection supplies the primary
repository; you can change it and the group name in the draft's project picker.
In the draft's project picker, confirm with **Done** to keep the selection with **Worktree** selected.
The group is saved on the first message, reusing an existing group with the same directories,
primary repository, access permissions, and base branches. The original projects are kept.

In **Settings → Projects → Repositories**, you can later edit the directories for the repositories
that belong to a task, such as a frontend and backend. Give each a name and short context,
choose the primary repository, and save. Paths refer to the selected environment's machine;
remote clients configure that machine's directories. Codex and Claude support these groups.
Other providers refuse a multi-repository task until their adapter supports it.

New tasks use the saved repositories. Existing tasks keep their original directories, even
when project settings change. The primary repository is the default directory. Choose **Worktree**
for a new task to create an isolated checkout for every repository. Each repository can have
its own base branch and setup command; the agent starts after the entire group is ready.
A failed setup retains the prepared checkouts so retry can continue without discarding work.

In an action's configuration, **Run in repositories** selects where it runs. All repositories
are selected by default. A selection applies to manual runs, worktree setup and settle actions,
using the repositories bound to that task. Each repository gets its own terminal. A group
setup action takes precedence over individual repository setup commands; it finishes across
all selected repositories before the agent starts.

Thread details group branch, stack, pull requests, commit actions, and changes by repository.
Collapsed repositories keep their branch and change totals visible. Choose a repository before
viewing its diff, opening its terminal, or opening it in an editor. A commit or push affects
that repository. Project actions follow their configured repository selection.

File restore checks and backs up the whole group. Close its terminals first. Shared checkouts
cannot be restored; rewind the conversation without files instead. If recovery is required,
inspect every repository and use **Group recovery**. Accepting current files preserves them
and starts a fresh provider conversation, while keeping backups and earlier history.

Automatic group cleanup follows each project's cleanup rules, including merged branches,
unchanged worktrees, and retention after a task settles or becomes inactive. Every repository
and linked task must qualify before the group is removed. Active work, local changes, open
terminals, and unfinished recovery retain the group; idle provider sessions are released when
cleanup is ready. **Delete worktrees with deleted threads** removes an unused managed group, its unused local branches, and its cleanup metadata once all repositories pass the [deletion cleanup](#storage-cleanup) checks. Shared or borrowed checkouts, project roots and locked worktrees are retained. Failed preparations remain available for inspection.

To free disk space manually, open **Settings > Worktrees > Local worktrees**. Select individual
worktrees or complete multi-repository groups within a project, then confirm cleanup. A group
is retained if any member has local changes, untracked files, a lock, or active work. Ignored
files, including `.env` and installed dependencies, require explicit confirmation and cannot
be recovered. Worktrees containing submodules are retained for manual Git cleanup.

Cleanup keeps branches, commits and thread history. Choose **Rebuild worktrees**, or continue a
thread, to recreate the directories. Reinstall dependencies and recreate any ignored files you
need. When connected remotely, cleanup runs on the machine named in the list.

## Projects with several repositories

A project covers every repository inside its folder, and any folder you add under **Settings →
Projects → Repositories**; see [Projects with several repositories](multi-repo-projects.md).

## Pin and archive projects

- **Pin**: Pinned projects sort first in project pickers, the command palette, the sidebar filter, and mobile (`mod+shift+p` on a highlighted row, or **Settings → Projects**).
- **Archive**: Archive finished projects in **Settings → Projects** (mobile: **Settings → Projects → Organize**). Archived projects leave pickers while keeping their threads, settings, and files; unarchive anytime from Settings.
- Pinning or archiving a project that exists on multiple machines requires all of those machines to be connected.

## Project icons and multi-repo projects

- **Icons**: In **Settings → Projects**, set an icon, emoji, monogram, or image (applies across checkouts). Without one, T3 Code generates a two-character monogram (or single CJK character) from the project name.
- **Multiple repositories**: See [Projects with several repositories](./multi-repo-projects.md).

## Worktree settings

In **Settings → Worktrees → Branches**, **Remote branch display days** limits remote branch
lists by their latest commit time. The default is 21 days (3 weeks); set it to `0` for no age limit.
Local branches and the default branch stay visible. This only filters the list and never
deletes branches. Select a project to override its environment's value.

**Hide merged remote branches** is on by default and also filters branches whose commits are
already contained in `main` or `master`. It uses fetched remote refs, preferring `origin`, and
falls back to local branches when needed. Local branches and the base refs stay visible.
Turn it off to show those remote branches again, subject to the age limit. Squash merges that
do not retain the branch's commits are not detected by this Git ancestry check.

In **Settings → Worktrees → Worktree branch naming**, choose a static prefix,
a model-selected semantic prefix such as `feat/` or `fix/`, or custom instructions
for the complete name. The static prefix defaults to `t3/`; a trailing slash is
optional, and an empty prefix adds nothing. Invalid characters in a static prefix
are replaced with hyphens. Custom instructions are appended to
the naming prompt and can specify issue IDs, namespaces, and casing.

These settings apply to automatically named branches for new tasks and worktrees. With a static prefix,
a thread or task that already has a title gets its branch name from that title. Select a project
to override its environment defaults. Tasks and worktree groups start on temporary branches
while naming runs in the background. The branch name updates when naming finishes; the
worktree directory stays in place. If the naming model request fails, T3 Code retries with
the thread's current model. If both requests fail, or a custom name is invalid or already
taken, the temporary branch name remains.

- **Projects inside another repository**: A project folder that sits inside a repository without being committed to it can't start a worktree; T3 Code names that repository's root instead of checking out the whole parent tree. Add the repository root as the project, or run `git init` in the folder and create an initial commit.

- **Submodules** (under Advanced): Defaults to recursive checkout; set to **Top level only** or **Skip** (or `"worktreeSubmodules"` in `t3.json`) for repos with heavy nested submodules.
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `t3.json` to a repo-relative file of Git sparse-checkout patterns (non-cone syntax; requires Git 2.35+; enables `extensions.worktreeConfig`). Set Submodules to **Skip** if you don't want submodules initialized under excluded paths.
- **Worktree location** (per machine): Set an absolute path (e.g. `~/worktrees`) to store new worktrees elsewhere. Existing worktrees stay where they are; cleanup covers both folders.
- **Fast worktree checkout (macOS beta)**: Enable **Settings → Labs → Fast worktree checkout** (Git 2.42+) to clone new worktrees via APFS copy-on-write from a local cache. Falls back to normal checkout for cross-drive paths, sparse checkouts, or Git LFS/filter repos.

### Storage cleanup

Enable automatic cleanup in **Settings → Worktrees → Cleanup** (off by default; runs on startup, on change, and hourly). Projects can set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.

Under **Destination**, choose where runs go. **New thread each run** keeps every
run separate. The two one-thread choices start a thread on the first run and post
later runs there: one continues the same conversation, the other starts each run
in a fresh session that doesn't see earlier runs, so the thread stays readable
without the agent's context growing. To move a one-thread task, pick another
thread in its project under **Destination**. Moving such a task to another
project starts a new thread there on its next run.

Deleting a thread also deletes tasks that post into that thread. Tasks that start
a new thread on each run survive deletion of their previous threads.
An archived thread refuses messages, so a task that posts into one stays on and fails
each run until you unarchive the thread or pick another destination. To set a task's thread
aside without breaking it, settle the thread; see [Settle or archive](thread-sidebar.md#settle-snooze-and-archive).

You can edit, pause, resume, run immediately, or delete a task from the list.
Webhook tasks only run when their URL is called, so they can't be run
immediately.
Leaving an edited form asks before discarding unsaved changes.

## Webhook automations

In **Settings → Scheduled tasks**, choose **On webhook**
as a task's schedule to run it whenever another service calls its URL, such as
GitHub on a new pull request or a CI job that failed. A public URL needs a
[T3 Connect](remote-access.md) managed tunnel; after you save the task, copy
its URL from the editor. Without one, the editor shows only the URL's path.
**Rotate** replaces the URL and the old one stops working.

The prompt decides what the agent sees. Placeholders pull values out of the
request: `{{body.path}}` for a JSON or form field, `{{headers.name}}`,
`{{query.name}}`, `{{body}}` for the raw body, and `{{request}}` for everything.
For example, `Review this PR: {{body.pull_request.html_url}}` sends only the
pull request link. A placeholder with no value is left empty.

Each value reaches the agent wrapped in `<webhook-data-…>` tags and marked as
untrusted request data. This helps the agent tell it apart from your
instructions, but it doesn't guarantee the agent ignores what the text says.
Inside a value, every `$`, other currency sign and `@`, and a `/` that starts
a lone word, gets an invisible character after it, so mentions like `$skill`,
`@file` and `/command` don't act. Text copied from a value, such as an email
address or a command, carries that character too. Without a signature, anyone
with the URL can start a run with any content. A signature only proves which
service sent the request: a GitHub payload still carries text written by any
GitHub user.

For GitHub, turn on **Require signature**, keep the header
`x-hub-signature-256`, hex encoding and the `sha256=` prefix, and enter the
same secret in the repository's webhook settings with content type
`application/json`. Requests without a valid signature are rejected. Set this
up on desktop or web; mobile keeps an existing signature check but can't turn
one on.

To run only for some requests, add **Filters**. Each one tests a value named
like a placeholder, without the braces, such as `headers.x-github-event` equals
`pull_request` or `body.action` is one of `opened, reopened`. A task runs only
when every filter matches; other requests are answered normally, logged as
**Filtered** with the first filter that failed, and start nothing. Values
compare as text, and a value that is an object or a list only passes
**exists**. Separate **is one of** values with commas; a value can't contain
a comma or start or end with a space.

To suppress repeated deliveries, set a **Duplicate request key** template, such as
`{{headers.delivery-id}}`. The same key is ignored for seven days per task.
To combine a burst, set a **Coalesce key**, such as `{{body.id}}`, and a window
of 10–3600 seconds (120 by default). One run uses the latest body, headers,
and query when the window from the first delivery closes; later requests
do not extend it. Pending windows survive a server restart. Keys must contain
request placeholders; if any placeholder is missing, or the render is empty,
that key's rule is skipped. Clear the templates to turn dedupe off.

Duplicate and coalesced log entries share a limit of 10 per task per minute.
Additional deliveries are accepted without a log entry, and coalesced deliveries
always replace the persisted payload. Coalesced updates count toward a separate
60-per-minute validation limit; exceeding it receives HTTP 429.

On desktop and web, pick **Deliveries** from a task's menu to see recent
requests and the prompt each one produced.

If the environment is offline, the sender gets an error and nothing runs;
redeliver from the sender, such as GitHub's **Recent Deliveries**, once it is
back. To have T3 Connect keep requests instead, turn on **Hold webhooks while
offline** in **Settings → Sharing & access**. T3 Connect then stores requests to a
T3 Connect URL for up to 24 hours and delivers them when the environment
returns. Leave it off if you don't want request bodies stored outside your
machine. To skip requests that waited too long, set **Skip requests older
than** on the task.

### Encrypted webhook delivery

On a linked host, opening a scheduled webhook task through Noise gives you a
`t3hook://` address. A host running with `T3CODE_NOISE_ONLY=true` requires encrypted delivery. Copy the address from an approved client to a
private file on a sender you control. Rotate an existing webhook's URL token
before switching if you previously gave its ordinary URL to another service.

```sh
t3 webhook send --address-file ./hook.address --body-file ./event.json
```

The sender encrypts the hook ID, token, original body, headers, query and
method before contacting Connect. For signed events, add
`--headers-file ./headers.json` with the original headers as a JSON object.
Use `--method` and `--query` to preserve those values when needed.
The encrypted envelope must fit the relay's 1 MiB limit. Connect can hold it
when offline delivery is enabled. A retry of the same held envelope keeps its
delivery ID. Running the send command again creates a new event.

An external provider that only posts to HTTPS needs a trusted forwarder running
the sender, or a direct HTTPS endpoint you operate outside Noise-only mode.

## Import and export settings

On web and desktop, open **Settings → General → Import and export** and choose
one connected environment. Export saves a JSON file containing this client's
preferences, theme library and selection, shortcuts, model preferences, shared
actions and portable environment defaults. On mobile, use **Settings → About →
Client Storage** and choose one environment with the filter. Native preferences
are restored on mobile; shared preferences also transfer between mobile and web or desktop.
Client-specific preferences are restored only on the matching client.

For a project's explicit overrides and actions, select it in **Settings → Projects**
and use **Project configuration** for the checkout you want. Project imports replace that
checkout's explicit overrides; settings absent from the file inherit their defaults. This
also lets an earlier export restore inheritance. Manually linked issue sources are restored
against the destination project; older files without them keep its existing links.
Application imports merge matching settings
and shortcuts, leaving other values intact. Project action shortcuts
remain environment-local. Repository-specific actions are matched by repository alias;
create the matching repositories before importing. Custom provider instances must already
exist on the destination with the same ID and driver, including providers used by a fallback model.
Application exports include custom model definitions and built-in model edits. Importing them
preserves the destination provider's credentials, installation paths and launch arguments.

Application exports also preserve cleanup rules, idle compaction, background activity,
remote branch filtering and deletion, and browser/device access switches. Host definitions,
credentials and machine-specific directories stay on the destination. Older exports only
change the settings they contain; importing one does not reset newer preferences.

Imports show their contents before saving. Export files exclude account credentials,
connection addresses, machine paths, browser profiles, microphone device identifiers and
conversation history. Application exports include the selected environment's project and
workspace definitions. Action
commands and custom instructions are included as written, so review them before sharing a file.
An import that fails after saving some settings reports incomplete progress; retry after
resolving the error. Export the destination first if you want a backup to restore.

To restore projects on another machine, choose that environment in **Settings → General**
(**About → Client Storage** on mobile), import an application or project export, and enable
**Clone repositories and create projects or workspace groups**. Optionally enter an absolute
directory or a `~/` path on that environment; the default is `~/projects`. Repositories are
deduplicated by Git identity and stored in stable repository folders inside that directory.
Projects and groups then point to those checkouts, including repository-relative subdirectories.
Repository setup actions are restored but are not run during import.

The server saves the import information before cloning. Saved imports show repository
results and **Retry failed import** continues after you fix network access, Git authentication,
directory permissions or provider configuration on that environment. Completed clones are reused,
including clones whose final move failed. Restarting the server pauses unfinished imports until
you retry them. Existing unrelated files and failed partial checkouts are retained. **Forget import**
removes only the saved import information. Clone URLs omit credentials; configure Git credentials
on the destination. Older exports without clone information can still copy settings into an
existing project; export them again from an updated server to create new projects.

Project configuration shows its Git repository and a versioned identifier. Standard SSH
and HTTPS remotes on GitHub and GitLab.com share an identifier across
clones and worktrees.
The repository's own origin distinguishes forks, and repository-relative directories
distinguish projects inside a monorepo. Nonstandard ports and SSH user namespaces remain
distinct. Other hosts retain protocol, SSH path semantics and path casing. Renaming a remote repository or changing an SSH
host alias can change the identifier. Projects without complete Git metadata and multi-repository
groups use an environment-local identifier. Identifiers help compare exports; importing always
targets the checkout or destination environment you explicitly selected.

T3 Connect connects clients to environments. It does not back up app preferences to your
account. You can keep exported JSON files in a private Git repository or a synchronized
folder and import them on another device. Synchronize the exports rather than the live
T3 database or credential directories.

## Defaults and inheritance

Threads contains the model and workspace for new threads. Browser controls agent browser
access. Source control & issues contains automatic pull, the default pull request merge method and text
generation. The same rows edit environment defaults or project overrides depending on the
project crumb.

New tasks in **Current checkout** automatically create a development branch when the checkout
is on `main` or `master`. **New worktree** creates an isolated checkout instead. In
**Settings → Worktrees**, **Start from remote** also controls the base of these automatic local
branches: enabled uses the latest `origin/main` or `origin/master`, falling back to the local
branch when the remote branch is missing; disabled uses the local branch. Existing development
branches stay selected. If fetching or switching fails, the task stops before the agent starts.

For **New worktree**, fetching the remote base retries temporary connection failures up to three
times within five minutes. The setup card shows the branch and retry attempt; you can cancel
while it reconnects. If recovery fails, restore the connection and retry the preparation.
If Git reports no progress in the first 10 seconds of the initial attempt, T3 restarts the fetch.
Once Git reports progress, or on later attempts, T3 waits 30 seconds without progress.
A missing remote branch stops preparation without using its cached commit. To intentionally
start from a local branch, turn off **Start from remote** and select that local branch.

The Projects category, under Code, holds the project's name, icon, actions,
checkouts and removal. Actions belong to a project: editing them creates the project's own list
on each selected environment, and reset returns to the environment's shared list. A project's
`t3.json` actions can be imported there. When a project has several checkouts on one environment,
choose one in the scope line at the top to see or change only that checkout's settings.

Settings a repository can also declare in `t3.json`, such as the workspace for new threads,
resolve in one order: a project override, then the environment setting, then `t3.json`, then the
built-in default. Leave a setting on **Inherit** to let the next tier decide.
Browser access changes apply when an agent session next starts.

New worktrees initialize git submodules recursively. If that step is slow because the repository
declares many nested submodules, set **Submodules** in **Settings → Worktrees** under Advanced (with the project
selected to override it there) to **Top level only** to stop at the ones the repository declares
itself, or **Skip** to leave them for a setup script. It resolves in the same order as the
workspace default: a `"worktreeSubmodules"` value in the `t3.json` of the branch being checked out
applies when the project and environment are both on **Inherit**.

**Shared dependencies**, in **Settings → Worktrees → Creation**, is on by default. Worktree setup
scripts and new terminals use pnpm's shared package storage while each worktree keeps its own
dependency versions. Select a project to override the setting for that project. After changing
it, rerun setup or reinstall dependencies from a new terminal to update an existing worktree.
Running terminals and installed dependencies are not changed by toggling the setting. This
requires pnpm with `virtualStoreType` support; other package managers keep their own storage behavior.
Codex and Claude sessions also receive the project's dependency mode. Reopen an existing agent
session after changing the setting before asking it to reinstall dependencies.

New worktrees check out every file. For a large repository, set `"worktreeSparsePatternsPath"` in
`t3.json` to a repository-relative file of git sparse-checkout patterns in non-cone syntax. New
worktrees then check out only the matching files, before any other file is written. Both files are
read from the branch being checked out, so the patterns can leave out `t3.json` and `.gitmodules`.
If the pattern file is missing, creating the worktree fails instead of checking out everything.
Submodules still follow **Submodules** above, also under excluded paths; set it to **Skip** to leave
them empty. The first sparse worktree turns on Git's `extensions.worktreeConfig` for the repository.
This needs Git 2.35 or newer.

## Worktree location

New worktrees go in the `worktrees` folder of the T3 home directory. To put them somewhere else,
such as another drive, set **Settings → Worktrees → Worktree location** to an absolute path like
`~/worktrees`. The setting is per machine. Existing worktrees stay where they
are, and cleanup covers both the default folder and the custom one.

## Fast worktree checkout on macOS

Turn on fast worktree checkout for each Mac in **Settings → Worktrees → Creation**. T3 Code then keeps a few recent checkouts of each repository in the `caches` folder of
the T3 home directory. A new worktree is cloned from one of them with APFS copy-on-write, which is
about twice as fast as writing every file and makes the first `git status` in it fast as well.
Turning it off deletes the cache.

The first worktree of a repository uses Git's normal checkout and fills the cache. It needs Git 2.42
or newer. Git's normal checkout is also used for worktrees on a different drive from the T3 home
directory, sparse checkouts, repositories whose attributes use filters such as Git LFS, and
repositories whose checkout settings changed.

## Storage cleanup

Open **Settings → Worktrees → Cleanup** to enable automatic cleanup on one machine or all connected
environments. Policies are off by default and run on the server at startup, when changed, and
periodically. Offline machines keep their existing policies.

Select a project to set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.
Inherit follows each machine's rules; Off keeps that project's branches and worktrees until you remove them
manually. Custom applies separate worktree rules to the selected project or checkout. Browser
captures and log retention remain machine-wide.

Worktrees can be removed after a chosen number of inactive days, after a thread settles, after
merging, or when they have no commits beyond the default branch and their thread is settled or
archived. Set settled retention to 0 days to remove a worktree at the next cleanup after
settlement. In repositories without remotes,
unchanged-worktree cleanup compares against the branch checked out in the project workspace;
if that checkout has a detached HEAD, the worktree is kept. Only T3-managed worktrees are eligible.
Active sessions and shared worktrees prevent removal. **Keep worktrees with local changes** defaults
to **Uncommitted changes**, which protects tracked edits and untracked files but deletes ignored
files such as `.env` and build output. **Any local files** also protects ignored files other than
`node_modules`. **Edited tracked files** protects only tracked edits and allows untracked and
ignored files to be deleted. Thread history stays; starting another turn recreates the checkout.
Branches are kept unless **Automatically delete merged branches and worktrees** is enabled.
That switch controls both merged-branch and merged-worktree cleanup. Only worktrees in the current or previous managed locations are removed; branches attached to external worktrees are retained. If it shows **Mixed** after an
upgrade, choose on or off to apply the same choice to both rules.
Merge cleanup requires a merged pull request whose commits are included in the remote default
branch. A squash or rebase merge on GitHub also counts when the pull request targeted the default
branch and the worktree is still at the pull request's last commit.

Enable **Delete worktrees with deleted threads** to remove unused managed worktrees, their unused local branches, and their cleanup metadata after their last thread is deleted, including archived threads and worktrees left by earlier deletions. Shared or borrowed checkouts, project roots, locked worktrees, submodules with local data, non-empty scratch folders, and folders with missing Git worktree metadata are kept. The
server waits for sessions and terminals to stop and retries skipped worktrees after restart. A finished turn can leave a provider session open until its idle timeout, so merging does not guarantee immediate removal.
Existing prompts for deleting a worktree manually remain available when this policy is off.

Choose **Delete now** to run the enabled rules immediately. The latest results show which
worktrees were removed or kept and why, plus any failures. The Worktrees page also shows recent results since the server started, with missing directories kept separately as history. Ordinary working folders and directories with missing Git metadata can be inspected through **Clean historical leftovers**.

Use **Clean historical leftovers** on the Worktrees page to review unused managed folders and scratch directories on that environment. Each entry shows its full path, associated threads, estimated disk usage, and any reason it cannot be removed. Select folders individually (or select all cleanable entries) and confirm once to permanently delete all their source files, local changes, ignored files, and caches, along with any unused local branch checked out by a deleted linked worktree. Selecting an independent repository also deletes its own Git history. No backup or trash copy is created. Directory age alone never triggers this cleanup.

Repositories inside a leftover folder are listed separately. Select and clean those repositories before removing their parent folder; repositories with dependent worktrees remain protected. A source repository that cannot be inspected blocks its associated directories while unrelated leftovers remain available for cleanup.

The server checks references and running resources again before deleting. Project checkouts and directories referenced by existing threads or their history remain protected. Close occupying terminals or finish pending tasks, refresh the list, and retry failed items. Successful removals and failure reasons remain visible in the results.

The inactive and settled retention periods also apply to the folders of
[threads without a project](./thread-sidebar.md#start-without-a-project). Those folders are not
Git repositories, so their files are deleted with them and cannot be recovered; the thread stays,
and its next turn starts in a new, empty folder. A folder is kept when it has a Git repository
anywhere inside it or when its thread has an enabled scheduled task. Every file in such a folder
counts as untracked, so only **Edited tracked files** removes a folder that holds anything other
than `node_modules`; the other two rules remove only empty folders. Folders that no thread uses
are listed here too.

Browser captures and rotated logs have separate retention periods. Expired capture links stop
working. Current logs, message attachments, and browser profiles are kept.

## Project icons

Select the project and open Project to choose an icon, emoji, monogram, or image. The choice applies to
every checkout in the project group and appears on connected clients. Choose **Automatic** to let
T3 Code detect an icon again.

Choose **Monogram** in the icon picker to set one or two letters or numbers and a color.

When no image is found, web and desktop show a two-character monogram with a color
from the icon palette, derived from the saved project name. For example, `Nebula` becomes `NA`,
`Silver Orchard` becomes `SO`, and `M7 Forge` becomes `M7`.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** to fast-forward clean default-branch checkouts from their configured upstream. Skips checkouts with local changes, untracked files, local commits, other branches, or no upstream.

## Scheduled tasks and webhooks

Create and manage scheduled tasks in **Settings → Scheduled tasks** (web, desktop, and mobile).

- **Schedules**: Recurring fixed-time schedules use the target environment's time zone. **Once** uses your local time zone (runs on reconnect if offline).
- **Destination**: Choose **New thread each run**, **One thread (continue conversation)**, or **One thread (fresh session each run)**. Deleting a target thread deletes tasks bound to it; archiving a target thread causes runs to fail (settle it instead).
- **Delivery** applies when runs continue a conversation in one thread. **Queue** waits for the current turn to finish. This is the default. Choose **Steer or start** to reach an agent that stays in one long turn. It sends the prompt to the active turn if the agent can accept it without interrupting work. It queues the prompt during approvals, questions, compaction, or a queue pause. Both modes start a turn if the thread is idle. Web and desktop show **Queued** while the prompt waits.
- **Quiet runs**: A successful run with no reply (for example, a check that found nothing) moves its thread to Settled without a completion alert, even if the thread was active. The thread stays if, for example, it is pinned, snoozed, has auto-settle turned off for that thread, watches a pull request, or waits on you or on work. If that changes later, the earlier check does not settle it. A reply, a failure, or a question works as usual.
- **Controls**: Edit, pause, resume, run now (except webhook tasks), or delete from the list.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). A public URL requires a [T3 Connect](./remote-access.md) tunnel; click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer T3 Connect webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.
