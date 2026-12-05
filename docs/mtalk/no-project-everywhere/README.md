# No project on every machine

Status: **built on branch `t3/scratch-all-environments`; PR against `sync/upstream-2026-12-04`.**

## Problem & Goal

On iOS, starting a "No project" thread offered only one of Mark's three connected Macs. Ordinary
projects offered all three.

**Goal:** a user with several connected machines can start a No project thread on any of them,
from the phone, with no setup on any machine. If a machine truly cannot host one, the phone still
lists it and says why when it is picked.

### Why it happened

- The server only offers No project when its scratch root (`<mTalk home>/scratch`, normally
  `~/.mtalk/scratch`) is outside every Git work tree. Agents run Git in these folders, so a scratch
  folder inside someone's repository would show that repository's status and get its checkpoints.
  When the mTalk home sits inside a repository (most often because the whole home directory is
  one, e.g. a dotfiles repo or an accidental `git init ~`), the server left `scratchWorkspaceRoot`
  out of its config. A failed Git check (for example a timeout on a busy machine) did the same
  until the next check.
- Mobile and web listed a machine for No project only when its cached config carried that root, so
  the machine silently disappeared. Nothing said why.

Which of the two causes applies on Mark's other two machines was not established; the change
handles both.

## Upstream Prior Art

Checked against `upstream/main` and open PRs on 2026-12-04.

- t3code#13612 (merged): threads without a project.
- t3code#32342 (merged), fixing issue #32339: says why scratch is unavailable and states that the
  inside-a-repository rule is intended. #32339 is exactly the home-directory-is-a-repo case.
- t3code#36704 (merged): a timed-out Git check no longer disables scratch until restart.
- t3code#34478 (open): shows machines that can't host No project in the web "Run on" pickers,
  disabled, with the reason, via a new `scratchUnavailableReason` config field.
- t3code#46289 (open): sends `scratchBlockedByRepository` so web can explain why No project is off.
- t3code#26573 (open): an opt-in `T3CODE_SCRATCH_DIR` to move scratch folders elsewhere.
- t3code#45627 (open): choose which machine No project uses by default on web.

None of these makes No project work on a machine whose home is a repository; they explain the
failure or need manual setup. We build our own and keep the diff in the same files so later syncs
conflict little. If upstream lands #34478 or #46289, reuse their field for the "every candidate
failed" reason rather than adding another.

## Options Considered

1. **Explain only** (like #34478 / #46289). Honest, but the user still has to fix a machine by
   hand. Fails the "no setup" goal.
2. **Configurable scratch directory** (like #26573). Still setup on every affected machine.
3. **Relax the rule** and allow scratch inside a work tree. Rejected: agents would run Git against
   the user's own repository and checkpoints would snapshot it.
4. **Make the scratch root a Git boundary** (an empty bare repository at the root, or
   `GIT_CEILING_DIRECTORIES`). Rejected: a bare repo makes every tool see "a repository that is not
   a work tree", and the environment variable only reaches processes mTalk starts itself.
5. **Ordered search for a root outside any work tree** (chosen), plus clients that list every
   connected machine and ask the server when one is picked.

## Decision

### Server: an ordered search for the scratch root

`ManagedProjectFolders` tries these roots in order and takes the first that can be created and is
outside every Git work tree:

1. `<mTalk home>/scratch` — unchanged, so every machine that works today keeps its root.
2. A per-user data folder: on Linux, an absolute `$XDG_DATA_HOME/mtalk` when set, else
   `~/.local/share/mtalk`; on macOS, `~/Library/Application Support/mTalk Scratch`; on Windows,
   `%LOCALAPPDATA%\mTalk`. macOS ignores XDG so the desktop app and shell use the same roots.
3. macOS only: `mTalk` inside the per-user system folder returned by `getconf DARWIN_USER_DIR`
   (normally `/var/folders/…/0`). That system folder must be a real directory owned by this user and not writable by
   group or other users. `mTalk` must also be a real directory owned by this user, with mode `0700`.
   `/Users/Shared` was rejected: its world-writable parent lets other local accounts plant
   `CLAUDE.md`, `node_modules`, or `.git` that tools discover by walking parent folders.

Roots 2 and 3 end in `scratch-<hash of the mTalk home>` so two servers on one machine (the app and
a dev server) never share a root; storage cleanup treats unknown folders in its root as its own.

Why these and not others: `/tmp` and `/var/tmp` are purged by the OS (macOS periodic cleanup,
systemd-tmpfiles), `XDG_RUNTIME_DIR` is cleared at logout, and anything under `~` is inside a home
repository. **Linux with a whole-home repository and no `XDG_DATA_HOME` outside it has no
candidate** — there is no durable, user-writable folder outside home without root — so No project
stays off there and the message says what was tried.

- **Stability.** Roots that already host a No project are tried newest-first by project creation
  time, so the root does not move back to `~/.mtalk/scratch` when a home repository is later removed (which would turn the old No
  project into an ordinary project). The outside-a-work-tree rule still wins: if a repository
  appears around the current root, the search moves on at the next restart.
- **Git errors.** The strict Git driver detects repositories directly; inconclusive errors such as
  dubious ownership are never treated as outside a repository. A failed Git check is not an answer:
  the search stops (it does not fall through
  to the next root, so a timeout cannot move the root), the result is not cached, and the user is
  told to try again for a timeout, or shown Git's diagnostic for other errors.
- **Re-probe on demand.** "Every root failed" is cached briefly; starting a No project asks again,
  so fixing an unavailable machine never needs a restart. Successful roots stay cached for the
  process lifetime.
- **Clients learn the root.** When a probe finds a root the config did not carry, the server sends a
  fresh config snapshot, and `openScratch` waits (within its existing budget) for the project to be
  marked No project before returning.
- **One source.** Server config, `ThreadWorkspaceService` and storage cleanup read the chosen root
  from `ManagedProjectFolders`. Recreating a missing scratch folder before a turn accepts the
  default root (including its real path) or a root with this mTalk home's hashed scratch name.
- mTalk logs once where scratch landed when it is not the default.

### Clients: list every connected machine

Mobile (No project row on the project picker, machine list on a No project draft) and web
(`useScratchProject` and its users, Run on for No project drafts, triage) offer every connected
machine. Picking one calls `openScratch`; on failure the server's reason is shown. Mobile defaults
to the selected machine if it has a root, then any ready machine with a root,
then the selected ready machine, then other ready machines. The No project row tries each connected
machine in that order and shows the first failure only if all fail. Prompt links prefer connected
machines with roots, falling back to any connected machine so the server can explain failures.
Web keeps upstream's local-first default: local with a root, then the preferred machine with a
root, then the sole offering machine. With no published roots, a connected local or preferred
machine (or the sole connected machine) can still ask the server.

### Divergence from upstream

Upstream turns No project off when the T3 home is inside a work tree. mTalk instead searches for
another root outside any work tree. The invariant (never inside a work tree) is the same.

## Follow-ups / not doing

- A repository that appears around a running server's root takes effect at the next restart, as
  upstream. An explicit-open re-check was tried and dropped because it moved roots mid-session and
  left clients with stale roots.
- Pre-change servers can return a draft that looks like an ordinary project after a transient Git
  error. This is a rollout limitation until those servers update.
- Web keeps upstream's rule hiding No project when several remote machines qualify and none is
  preferred.
- Time Machine coverage of `/var/folders` is unverified. Scratch folders are disposable, and
  storage cleanup already prunes idle ones.

## Implementation

See the PR for files and proof.
