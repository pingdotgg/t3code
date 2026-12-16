# 6. Host git in a routed project never opens the VM's .git: the VM is an untrusted git remote

- **Status:** Accepted: #199 carried it, merged 11 Dec 2026 at 00:58 UTC. Its restore after a route's removal is
  changed by [7](0007-restore-after-unroute.md). Not built yet; no route is turned on until it is.
- **Decided:** 10 Dec 2026, by the orchestrator, from the call counts below, after sandbox step 2b found the host's git
  unsound in a routed project.

## Context

ADR 5 sends a routed project's agents to its microVM, which writes the project as the zone's user: all of `.git` but
the config, hooks and info that #180's broker pins read-only. The host still runs git there: T3's own (the diff panel,
checkpoints and status, commits from the UI, a thread's `git worktree add`) and the workflows' (fetches, worktrees,
merges, pushes). Sandbox step 2b tells that git its repository as checked, runs no hook from a hooks folder and none of
the programs its hardened list covers that a config names (T3's turns off the hooks a config names too; the workflows'
doesn't yet, PR 4 below), and refuses what the VM could have pointed elsewhere. It found two things it can't close that
way, each shown on git 2.55.0:

- **Links.** Git follows a link the VM makes in `.git`. The host's fetch overwrote the file a `FETCH_HEAD` link named;
  its commit appended a reflog line through a linked `logs/HEAD`; a linked `refs/heads` or `objects`, or an alternates
  file, had it read another repository's, which a push of a ref naming it would send.
- **The race.** Each refusal is checked before git starts, while the VM keeps writing. A loop planting and removing a
  main repository's `commondir` had 27 of 300 calls through the workflows' git read the other repository's `HEAD`.

So host git there is sound only while the VM can't write `.git`, or if it never reads what the VM wrote.

### How often T3 runs git in a project

A counting `git` first on a dev server's PATH (#178's head, macOS, git 2.55.0, a scratch project of six files, the
replay provider, a scratch home):

- the diff panel open, idle: 14 calls in 66 s, 13 a minute;
- the diff panel open, a replay turn every 10 s and a file edited every 2 s: 1,674 calls in 74 s, 1,357 a minute. In
  the 37 seconds that had any, a median of 55 and at most 96. Per changed file the diff panel runs `diff`,
  `check-attr`, `config` and a `refs/replace` lookup (about 141 each), and the checkpoints `add`, `update-index` and
  `hash-object`;
- the server alone after its start, no browser: 54 calls in 66 s, nearly all for a large repository it had as a
  project.

## Decision

**(b): host git never opens the VM's `.git`.** The host keeps a repository of its own for each routed project, which the
VM can't write: its objects, refs, index and T3's checkpoints. It takes the VM's commits only through git's protocol,
served from inside the VM (`git upload-pack` run there through the broker's `exec`, which `client.py` speaks), with
`transfer.fsckObjects` on, as from any remote that isn't trusted. Pushes go from the host's repository, of the commit a
workflow recorded. What would write the VM's repository runs in the VM.

T3's git in a routed project, feature by feature. "Host" is the host's own repository with the project's files read as
data: git's `GIT_DIR` is the host's, its work tree the project, so no VM-written git state is opened, the files are the
agent's output that the host has to read to show them, git follows no link among them, and their attributes come from
the empty tree. The orchestrator's question named two places, the VM or off; the host is a third, which (b) allows, and
it's chosen where it costs the user nothing:

| Feature                                                                                                           | Where  | Cost to the user                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The diff panel's working-tree changes (`diff`, `check-attr`, `config`, the `refs/replace` lookup, status)         | Host   | It shows the changes against the commit the VM is on, once fetched: a commit the agent just made shows after its fetch. What the agent staged isn't shown apart from the rest: the VM's index isn't read.              |
| A turn's checkpoint (`add --intent-to-add`, `update-index`, `hash-object`) and the turn diffs between checkpoints | Host   | None: the checkpoints live in the host's repository instead of the project's.                                                                                                                                          |
| Restoring a checkpoint (revert a turn)                                                                            | The VM | A broker `exec` and the checkpoint's objects sent into the VM's repository: seconds, not milliseconds. Off until its PR. The host never writes the project's files: the VM can swap a folder for a link under a write. |
| Branch, ahead and behind, remotes in the thread's details                                                         | Host   | One fetch behind the VM, as the diff panel.                                                                                                                                                                            |
| A commit from the UI, a thread's `git worktree add`                                                               | The VM | A broker `exec` each. A thread's worktree must be under `projects/.worktrees/<name>` (sandbox step 3), where the VM sees it.                                                                                           |
| The workflows' fetches and pushes                                                                                 | Host   | None: a push sends the commit the workflow recorded, fetched from the VM first.                                                                                                                                        |
| The workflows' worktrees and merges, and their checks                                                             | The VM | A broker `exec` each; checks in the VM are sandbox step 4.                                                                                                                                                             |

Running the diff panel or the checkpoints in the VM instead would put one broker `exec` behind each of those calls, up
to 96 a second, and turning them off would take the agent's work out of the UI; neither is needed, since the host can
read the files without the VM's `.git`.

**On one condition** (the orchestrator's, with the per-feature choice): the host reads the VM's working tree only as
untrusted data. It follows no link there (`O_NOFOLLOW`, `lstat`), opens regular files only and never waits on one (a
non-blocking open: a FIFO is skipped), bounds what it reads of each file and of each walk, and never writes into the
VM's working tree or its `.git`. A checkpoint captured into the host's repository stores a link as a link, never what it
names. PR 1 pins each of these with a test.

## Alternatives

- **(a) + (c): freeze the VM, then check and run git where no link is followed.** The broker would freeze the project's
  VM, its sandbox's whole host cgroup (Cloud Hypervisor's vCPUs with virtiofsd and the shim, so no request it had queued
  lands meanwhile), the host would make 2b's checks and run git in a mount namespace with the project `nosymfollow` and
  `.git/objects/info` hidden, and the broker would thaw it. It would close the race and links, but host git would still
  trust state the VM wrote. Refused on the call counts: at the median of busy seconds, 55 calls, even a 5 ms
  freeze-and-check per call is 275 ms of every second, more than a quarter of the VM's time, and 480 ms at 96 calls;
  freezing per operation instead (a diff, a checkpoint, a push) keeps the VM frozen almost whenever its agent works,
  since every edit it makes starts a recompute. The trial that would have timed a kata-clh pause
  (`sandbox-trial-pause.sh`) wasn't run: no pause time could change that. A local run with runc, for its shape only,
  gave `docker pause` p50 29 ms and resume p50 20 ms.
- **The host's git on the VM's `.git`, with 2b's checks alone**: what 2b built, racy as above. Kept as defence in depth
  until (b) lands, then needed only where the host still reads the project.

## Consequences

- No route is turned on anywhere until (b) lands. `client.py` keeps `HOST_HARDENED` false until then.
- The diff panel and checkpoints keep working in a routed project, against the host's repository, one fetch behind the
  VM's commits; restoring a checkpoint is off until it runs in the VM.
- A project's VM needs git in its image (sandbox step 5) to serve `upload-pack` and run the writes.
- **The work, in order, each PR its own idea with red tests and every surface:**
  1. **The host's repository and the remote**, in two PRs, as decided in PR 1's review (11 Dec 2026).
     - **1a:** the host's repository, which fetches the VM's branches and `HEAD` through a remote helper
       (`git-remote-invz`) alone: `client.py --git-upload-pack` runs `git upload-pack --strict <project>/.git` in the VM
       (`--strict` takes the git directory itself), with every other protocol, bundle and packfile URI and submodule off
       and every object checked. With it, how the host reads the working tree (by descriptor, Linux's `/proc/self/fd`,
       since a walk by path follows a link in any folder on the way), and a test for each part of the condition above: a
       link read as a link, a FIFO skipped, a file or a walk past its bound refused, nothing written into the project, a
       captured link stored as a link. Bundle and packfile URIs are protocol v2's, which the helper's stream never
       negotiates (`client.py` passes none of the caller's environment, `GIT_PROTOCOL` included, into the VM), and the
       fetch closes them anyway (`transfer.bundleURI=false`, `fetch.uriprotocols` empty); no promisor or partial clone
       (no `--filter`). Git bounds nothing a fetch takes, so the helper relays the VM's stream and counts it, cut off
       past the caller's bound, and the fetch has a deadline, past which git's process group goes whole, the helper and
       `client.py` with it (#205's review). Nothing uses it yet.
     - **1b:** a route's removal. The broker reads the zone's route file as the server does (by descriptor, root's
       alone, bounded, the server's schema), under the zone's lock, and starts no VM, nor a command in one, for a
       project it doesn't route; a file it can't read so refuses every ensure. Root's `unroute.py`, under that lock,
       stops the project's VM, confirms it's gone and runs 2b's full check of its `.git`, by descriptor. It also
       refuses what the host's git, unhardened once the route is gone, would take from the VM: a `.git` of its own
       anywhere in the project's folders or worktrees (a submodule the index names would have git read its config),
       a `config.worktree`, a submodule's git, and an operation in progress (an `exec` in a rebase's todo list runs on
       `--continue`). Only a clean project is unrouted. Nothing is written into the project's `.git`: the host's
       repository stays as the archive a thread's restore reads ([CodeRabbit on
       #199](https://github.com/amiriteorg/invincible/pull/199#discussion_r4880713490)). Red: a VM repository whose
       `.git` holds a link, alternates or a `commondir` gives the host only reachable, checked objects, and nothing
       outside the VM is read.
  2. **T3's reads on the host's repository**: VcsProcess and the driver place a routed project's reads (the diff panel,
     status, checkpoints) on it, fetching when the VM's `HEAD` or a branch moves (read as data). Red: the `FETCH_HEAD`
     link, the `commondir` race (27 of 300 today) and alternates reach nothing, since no host git opens the VM's `.git`.
     The probes the host makes of its own git (its version, its own config) get a deadline, and a caller's deadline
     covers placement as well as the call ([CodeRabbit on
     #199](https://github.com/amiriteorg/invincible/pull/199#discussion_r4880278090)). The host's own config is read as
     git reads it for that repository, its `includeIf "gitdir:…"` rules too but none of the repository's settings: for
     the project's own `.git`, never a worktree's folder under it, which whoever made the worktree named, and a call in
     a worktree whose folder's name would change it is refused, as git there would take it so (#213's review). It's
     read for each call, since an include can hang on a file made later or on the repository's remotes ([CodeRabbit on
     #199](https://github.com/amiriteorg/invincible/pull/199#discussion_r4880713435),
     [on includes](https://github.com/amiriteorg/invincible/pull/199#discussion_r4880713427), and on #213). An
     `includeIf "onbranch:…"` in it refuses the call: git takes one by the branch the repository's `HEAD` names, which
     the VM writes, so the VM would choose among the user's includes, a deploy key scoped to a branch among them
     (#213's review). An `includeIf "hasconfig:remote.*.url:…"` stays: each remote git reads for the call is one the
     host wrote, in the `.git/config` the VM can't write (a read-only mount, in which the broker refuses includes and
     `extensions.worktreeConfig`), and the host's git refuses a `config.worktree` the route doesn't allow and an include
     in the repository's own config besides (#213's review); where a route allows a `config.worktree`, a remote the VM
     names in it refuses the call too (2b). The workflows' git gets a deadline too: a FIFO the VM plants as a loose
     object, which 2b's walk of `.git` skips, holds their git with no end today, where T3's calls end at their deadline
     (#199's review). A ref the VM names reaches git as its full refname, or after `--end-of-options`, so one starting
     with `-` is never taken for an option (#205's review). A capture's result is the commit fast-import wrote
     (`get-mark`), not its ref read back, so two captures to one ref can't report each other's tree ([CodeRabbit on
     #205](https://github.com/amiriteorg/invincible/pull/205)). **2b:** a routed project's checkpoints live in the
     host's repository (`fork/hostCheckpoints.ts`), and none of the git they run takes the VM's `.git` as its
     repository, index or objects: the capture reads the project's object format from the pinned `.git/config` the VM
     can't write (`git config --file`), as 2a's placement does. A capture reads the folder as data and imports it, a
     commit with no parent: the VM's `HEAD`, a worktree's above all, would be read from its `.git`. What it takes is
     what `git add -A` would: the files the VM's `HEAD` tracks, and the untracked ones git's rules don't ignore. One
     host git lists them (`ls-files --cached --others --exclude-standard`), the only one to read the VM's working tree,
     as data and never its `.git`, which is git's own threat model (a working tree is untrusted, its `.git` the
     dangerous part). The reader reads only what its own walk finds among them, by descriptor, never through a link: a
     listed path the walk doesn't find, or one behind a link, is never read. Listing what's ignored instead (`--others
     --ignored --directory`) missed an ignored file in an untracked folder that also held a kept one, as git names such
     a folder there only where all of it is ignored: a `.env` beside an `app.yaml` was captured. Git reads the folder's
     `.gitignore` files, with no link followed (git 2.32 or later; a capture needs 2.36, whose `core.fsync` its writes
     rely on), and, to tell a nested repository, a subfolder's `.git`: a stat, its `HEAD` read, a gitfile's target stat.
     Its index is the host's, read from the VM's `HEAD` as last fetched, so a tracked file an ignore names stays in. A
     FIFO there holds it to its deadline, which fails the capture as a timeout; a listing past 32 MiB or 200,000 paths,
     or one where git couldn't read a rule (but for a link it won't follow), refuses it: none takes in everything. A
     link raced in changes only which of the VM's own paths are kept. Not applied: the VM's `.git/info/exclude`, nor an
     excludes file a user's config names, as the host repository's git reads no user config. Git's default one is: the
     host user's `~/.config/git/ignore` (or `$XDG_CONFIG_HOME/git/ignore`), the host's own, which can only leave paths
     out.
     The VM listing its own ignored paths is the long-term home (3). Diffs, copies and deletes run in the host's
     repository with the driver's own git arguments, which a test holds them to. Each git there runs within VcsProcess's
     deadline, a timeout past it; one that couldn't start, or was stopped, is an error, never a missing checkpoint; and
     its writes are synced to disk as the driver's are, a pack's index too. The shortcuts that read the project in place
     (a clean `HEAD`, a copy where nothing changed) give way to a capture; every path a turn changed is its own, as
     which commits it fetched is told by the VM's reflogs and remote refs; a restore is refused until it runs in the VM
     (3), and a rewind with it, before it has captured anything. A call whose index, objects or borrowed objects
     (`GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`) are in a routed project's folders is
     refused, whatever folder it works in.
  3. **T3's writes in the VM**: a commit from the UI, a thread's `git worktree add`, restoring a checkpoint, through
     `client.py`; refused, saying so, where the VM can't run them. A thread's worktree follows the route's `gitAllow`
     before it's set up: sparse checkout (which writes `config.worktree`) and submodules are refused, saying so, before
     anything is made, never half-made and left registered ([CodeRabbit on
     #199](https://github.com/amiriteorg/invincible/pull/199#discussion_r4880278099)).
  4. **The workflows**: `host-git.mjs` fetches into the host's repository and pushes from it; worktrees and merges run
     in the VM, with checks (sandbox step 4). Their host git turns off each hook a config names, as T3's does
     ([CodeRabbit on #199](https://github.com/amiriteorg/invincible/pull/199#discussion_r4880713472)).
  5. **The gate**: 2b's refusals narrowed to what the host still reads, and `HOST_HARDENED` set. It opens only once
     #258's follow-up has merged: a routed repository's baseline in a thread's batch (a task folder's checkout) keeps
     its own 5 s after its capture turn, which no route reaches until then.

## Known limits

- A routed call's deadline covers its placement and its run, not the wait between them for one of VcsProcess's
  permits (eight git processes at once, and keyed ones): a call placed within its deadline can wait for a permit and
  still start with what was left at its placement. Before 2a neither counted. Counting the wait needs the deadline
  inside VcsProcess, an upstream file, so it's 2c's or later ([CodeRabbit on
  #213](https://github.com/amiriteorg/invincible/pull/213#pullrequestreview-6296993512)).
- A routed capture tells which files are tracked by the VM's `HEAD` as the host last fetched it. Before the first
  fetch (2c fetches) none is, so a tracked file an ignore names is left out; a linked worktree's are its project's
  `HEAD`'s, the one a fetch reads.
- A routed checkpoint is a whole worktree of the route's repository: a capture placed in a folder inside one (a project
  opened at a subfolder of a routed repository), or in a repository nested in the project (a nested checkout, which the
  checkpoint service captures apart), is unsupported, as its ignore listing's index and a diff's paths are the route's
  repository's: the checkpoint service records its checkpoint missing and skips its baseline, as for a folder its
  repository ignores ([CodeRabbit on #220](https://github.com/amiriteorg/invincible/pull/220#discussion_r4888407742)).
- A repository nested in a routed project (a folder with a `.git` of its own) stays out of the parent's checkpoint,
  where the driver's recorded a gitlink: none is recorded. Reading its `HEAD` for a gitlink would read a `.git` the VM
  writes (3). Its own scope, which the checkpoint service captures apart (a nested checkout, a populated submodule), is
  unsupported too, as a routed capture is a whole worktree of the route's repository: such a scope's checkpoint is
  missing (2c). Capturing it through a path of its own the host trusts is PR 5's choice ([CodeRabbit on
  #220](https://github.com/amiriteorg/invincible/pull/220#pullrequestreview-6302789726)).
- A routed capture holds the folder it read until it's imported: past 1 GiB in all, 200,000 entries or a 64 MiB file,
  it's refused. The gits of its ignore listing (the read-tree of the VM's `HEAD` into its index, and the listing) have 1
  GiB of data memory each (`RLIMIT_DATA`, which a tracer's shared mapping doesn't count against), and are the first
  processes an OOM kill takes, not the server (Linux): a tree or rule files that need more (short lines cost git far
  more than their bytes, and each tracked folder's are held while it lists below it) refuse the capture.
- A routed capture names a path by its UTF-8 text, so it can't take a name that isn't UTF-8 as its bytes: one it would
  keep (a file, link or folder git takes) refuses the capture, which says how many there are, and one git ignores stays
  out, as git leaves it. Byte-exact names, from the walk through fast-import, come before PR 5 turns a route on.
- A routed capture walks the folder on the server's event loop, in slices of about 10 ms with a turn of the loop
  between them (`walkWorkTree`, `inSlices`), and builds fast-import's input the same way: the server goes on answering,
  but the walk's CPU is the main thread's. The 10 ms is a target, not a bound: a slice ends at the first step to find it
  spent, so one step runs whole. The longest is one folder's sort, which took 254 ms for 200,000 names, the walk's bound
  (median of 7 runs on an M3 Pro; 44 ms for 50,000, 6 ms for 10,000). Stopped, by a deadline too, the walk closes every
  descriptor it holds, and captures into one host repository take turns. Between slices those descriptors stay open
  while other code runs, so a bug elsewhere that closed a descriptor it doesn't own could reach one, as with any walk
  that doesn't hold the loop.
- Captures into one host repository take turns, so a baseline, the snapshot a thread's turn starts from, can queue
  behind a sibling worktree's capture. Its 5 s, the checkpoint service's, starts once it has its capture turn
  (`baselineTurn`), which it waits for at most 30 s: a routed thread's first turn can start that much later, as
  upstream's baseline waits, with no bound, for a capture holding its folder's lock. Past 30 s the baseline is refused,
  and the thread's turn starts without one. It's a refusal, not a timeout: the checkpoint service counts a timeout as
  the folder's own capture being slow, and after two it skips the folder's baselines. As on any failure but a timeout,
  the service resets that count on a refusal, so one between two timeouts puts the skip off: keeping the count would be
  a third upstream edit, for a corner case. A routed repository baselined in a thread's batch (a task folder's
  checkout) gets the same 5 s of its own after its turn (`repositoryBaselineTurn`), and that batch's budget grows by the
  turn's 30 s wait: upstream's 5 s for all would cut it short while it queues.
- A routed checkpoint's diff reads no user config, as the host repository's git reads none: a user's `diff.context`
  or `diff.algorithm` shows in an unrouted project's diff, not in a routed one's.
- A route turned on leaves the project's earlier checkpoints where they were, in its own `.git`, which a routed diff
  doesn't read: a diff to one fails. PR 5's design note chooses; the lean is to copy the project's checkpoint refs into
  the host's repository as the route is turned on, while the project is still host-written and before its VM starts,
  with a comparison shown as unavailable, never as no changes, for anything missing ([CodeRabbit on
  #220](https://github.com/amiriteorg/invincible/pull/220#pullrequestreview-6299538822)).
- A route taken off leaves its checkpoints in the host's repository: the checkpoint service looks for a ref in the
  project's own and stops before a restore, and nothing fetches from the archive (`fetchFromArchive`) for it. Bringing
  them back is PR 3's, with ADR 7's unroute
  ([CodeRabbit on #220](https://github.com/amiriteorg/invincible/pull/220#pullrequestreview-6299538822)).
- A host repository keeps every checkpoint's objects, and nothing prunes them yet: a bounded gc is planned, and no
  budget caps their size. Each look of the zone's health check reports them, as a count, a total and each one's size
  largest first, never a name (`fork/ultra/zone-health.sh`), so growth shows before it fills a disk.
