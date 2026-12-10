# Upstream sync

RuCode is a fork of `pingdotgg/t3code`, called upstream here. A sync brings upstream's changes in
on purpose: one pinned upstream commit is merged on a `sync/<YYYY-MM-DD>` branch, the maintainer
decides what happens to each part of RuCode that differs from upstream, and the few upstream pull
requests (PRs) that break a fork feature are reverted with a reason. The
[upstream-sync skill](../../.agents/skills/upstream-sync/SKILL.md) walks an agent through the
steps; this page explains the model.

## Why merge

A merge keeps upstream's history shared with ours, so git knows which upstream commits we already
have and the next sync sees only what is new. Cherry-picking each PR was rejected because the
copies share no history with upstream, so later syncs keep conflicting with them. Rebasing was
rejected because it rewrites the published `main` that everyone has already pulled.

## The feature register

Upstream's PRs arrive faster than anyone can decide them one by one. The [feature register](rucode-features.md) turns that into a short list of
decisions: each row is one RuCode feature, with the paths it owns, the upstream counterpart if
there is one, and what a sync does with it. A sync is triaged by row, and the conflicts the trial
merge reports are grouped under the row that owns them.

A row's Decision is one of three:

- `keep ours`: RuCode's version is the product. The merge keeps it and takes upstream's fix
  beside it where both fit.
- `adopt theirs`: upstream's version replaces ours. A sync takes upstream's side of every
  conflict and deletes the fork-only files the row lists.
- `adopt theirs, rebuild ours`: the same at merge time, because upstream's version is the base to
  build on. RuCode's feature is rebuilt on top of it afterwards, as follow-up work.

`register.ts check` requires each fork-changed path to match a row. When matching rows disagree,
put the path under a `keep ours` row or make the rows agree. This gives the merge a recorded
decision before a conflict turns up. The coverage check skips files that differ from upstream
only by the RuCode rename.

An `adopt theirs` row can keep owning paths after RuCode rewrites them, so a sync would discard
the fork's work even though coverage passed. The gate compares the pull request base with its
head. A pull request that touches an adoption-owned path must update its row or add a reviewed
exception naming an existing behavior check for the next sync. The gate exempts changes that
only apply the RuCode rename because the rebrand script reapplies it after every merge. The
`Upstream register` workflow runs `register.ts check` and `adoptionGate.ts` on every pull
request. See the
[Adoption exceptions table](rucode-features.md#adoption-exceptions).

## Ready to sync

Start a sync from a commit whose `adoptionGate.ts --json` report has status `pass`, whose
`register.ts check` exits 0, and whose `vp run check:changed` passes. Run the checks from a clean
checkout. The report's `head` names the exact commit checked. For each reviewed `exception` item,
run the behavior checks named in the register on the merged result.

## Why one pinned commit

A sync merges a single commit recorded at the start, never the moving `main`. Upstream lands
dozens of commits while a sync is triaged and checked, so merging the ref would bring in code
nobody triaged. After the merge, the merge base of our `main` and upstream is the pin, so the next
sync's range starts there and nothing is stored between syncs. The register rows record the pin
each decision was made against.

## The ledger

The ledger is the record of what the range contained, and `revert` reads the same file, so what
was decided and what was done cannot drift apart. `draft` writes it, and each sync commits one
file, `.agents/skills/upstream-sync/ledger/<YYYY-MM-DD>.md`, on its sync branch so the decisions
are reviewed in the sync PR. The header names the upstream commit merged, the RuCode commit it was
merged into, the merge base and the counts. Each row is one upstream PR, oldest first:

| Column   | Meaning                                                  |
| -------- | -------------------------------------------------------- |
| PR       | Upstream PR number, or `-` when the subject has none     |
| Commit   | The upstream commit's full sha                           |
| Tag      | `security`, `feature`, `bugfix` or `maintenance` (below) |
| RuCode   | `conflict`, `overlap` or empty (below)                   |
| Decision | `take`, the default, or `skip`                           |
| Reason   | Why the PR was skipped; every `skip` needs one           |
| Title    | The upstream commit subject, verbatim                    |

Upstream squash-merges every PR onto a linear `main`, so one first-parent upstream commit is one
PR, and its subject carries the PR number, the conventional commit type and the title. A PR is
skipped only when it directly breaks a fork feature. Skipped PRs are merged and then reverted
rather than left out, so they never reappear in a later range; the ledger is where they stay
visible.

The tag comes from the subject. It is `security` when the subject mentions security, a CVE
(Common Vulnerabilities and Exposures) or GHSA (GitHub Security Advisory) id, a vulnerability,
cross-site scripting (XSS), cross-site request forgery (CSRF) or injection. Otherwise it is
`feature` for `feat`, `bugfix` for `fix`, `perf` and `revert`, and `maintenance` for everything
else. Tags only order the summary; every tag defaults to take.

The RuCode flag comes from a trial merge of upstream into RuCode that never touches the working
tree. `conflict` means the PR touches a file that merge conflicts on. `overlap` means it touches a
file RuCode changed that still merges cleanly. Empty means RuCode never touched its files.

## Why the live database is backed up and rehearsed

Upstream's database migrations only move forward, and RuCode adds none (see
[RuCode's no-migration rule](../internals/legacy-orchestration-migration.md#rucodes-no-migration-rule)),
so a merged build upgrades a database in place and cannot take it back. A sync therefore copies
the live database read-only before any merged build touches real data, then runs the merged
build's migrations on a pruned copy in the sync worktree: `vp run migrate-dev-db` migrates the
copy, and the dev server must start on it and open a migrated thread. The rehearsal sees only the
recent threads the copy keeps, so it shows that the migrations apply, not that every old row
survives; the backup is what makes a bad rollout recoverable. The merged server is never started
against the live data directory.

## Change a decision later

- To change what a sync does with a feature, edit its register row and set the Date and Upstream
  commit to the sync that changed it.
- To take a PR an earlier sync skipped, revert that sync's revert commit on a new sync branch:
  `git log --grep="Upstream-Sync-Skip: <sha>"` finds it. Add a line under that sync's ledger
  table saying so.
- To drop a PR that was already taken, run a plain `git revert <upstream sha>` with the reason in
  its message, and add a line under the next sync's ledger table.

## Why the rebrand script runs after every merge

Upstream keeps adding text under its own product name. `node scripts/rucode-rebrand.ts`
re-applies RuCode's identity and changes nothing on a second run, and
`node scripts/rucode-rebrand.ts --check` fails while visible text still carries upstream's name.
Because the rename is always re-applied after the merge, a conflict that is only the rename can
take upstream's side, and the sync and the rebrand never fight over the same lines. The script
leaves `.agents/` alone, so ledger titles keep upstream's wording.
