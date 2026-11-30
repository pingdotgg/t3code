# Upstream sync

RuCode is a fork of `pingdotgg/t3code`, called upstream here. A sync brings upstream's changes in
on purpose: every upstream pull request (PR) since the last sync is listed in a ledger, the
maintainer takes or skips each one, upstream's `main` is merged on a `sync/<YYYY-MM-DD>` branch,
and the skipped PRs are reverted with a reason. The
[upstream-sync skill](../../.agents/skills/upstream-sync/SKILL.md) walks an agent through the
steps; this page explains the model.

## Why merge with a ledger

A merge keeps upstream's history shared with ours, so git knows which upstream commits we already
have and the next sync sees only what is new. Cherry-picking each PR was rejected because the
copies share no history with upstream, so later syncs keep conflicting with them. Rebasing was
rejected because it rewrites the published `main` that everyone has already pulled.

The ledger is both the record and the input. `draft` writes it, triage edits it, and `revert`
reads the same file, so what was decided and what was done cannot drift apart.

## Since the last sync

Upstream squash-merges every PR onto a linear `main`, so one first-parent upstream commit is one
PR, and its subject carries the PR number, the conventional commit type and the title. After a
sync merge, the merge base of our `main` and upstream is the upstream commit that was merged, so
the next range is always merge base to upstream and nothing is stored between syncs. Skipped PRs
are merged and then reverted rather than left out, so they never reappear in a later range; the
ledger is where they stay visible.

## Ledgers

Each sync commits one file, `.agents/skills/upstream-sync/ledger/<YYYY-MM-DD>.md`, on its sync
branch, so the decisions are reviewed in the sync PR. The header names the upstream commit
merged, the RuCode commit it was merged into, the merge base and the counts. Each row is one
upstream PR, oldest first:

| Column   | Meaning                                                  |
| -------- | -------------------------------------------------------- |
| PR       | Upstream PR number, or `-` when the subject has none     |
| Commit   | The upstream commit's full sha                           |
| Tag      | `security`, `feature`, `bugfix` or `maintenance` (below) |
| RuCode   | `conflict`, `overlap` or empty (below)                   |
| Decision | `take`, the default, or `skip`                           |
| Reason   | Why the PR was skipped; every `skip` needs one           |
| Title    | The upstream commit subject, verbatim                    |

The tag comes from the subject. It is `security` when the subject mentions security, a CVE
(Common Vulnerabilities and Exposures) or GHSA (GitHub Security Advisory) id, a vulnerability,
cross-site scripting (XSS), cross-site request forgery (CSRF) or injection. Otherwise it is
`feature` for `feat`, `bugfix` for `fix`, `perf` and `revert`, and `maintenance` for everything
else. Tags only order triage; every tag defaults to take.

The RuCode flag comes from a trial merge of upstream into RuCode that never touches the working
tree. `conflict` means the PR touches a file that merge conflicts on. `overlap` means it touches a
file RuCode changed that still merges cleanly. Empty means RuCode never touched its files.

## Change a decision later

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
