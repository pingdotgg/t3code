# Contributing

L3 Code is an unofficial fork. Report issues specific to this fork in its
[issue tracker](https://github.com/luinbytes/l3code/issues). Outside contributions should
fix a specific bug. The [vouched contributor exception](#vouched-features) applies to small features.
Propose changes to architecture, providers, authentication, or supported platforms in
[Ideas discussions](https://github.com/luinbytes/l3code/discussions/categories/ideas).

## The best way to help

Help us find things we can close.

- **Duplicates.** Comment with a link to the original issue or PR.
- **Fixed bugs.** If an open issue no longer happens on the latest release, say so and give the version.
- **Dead PRs.** If a PR is superseded or abandoned, link what replaced it.

A +1 on an existing PR is ALWAYS better than another PR. Search the open PRs before you start. If one
covers your bug, react to it, test it, and comment with what you saw.

Report bugs in issues. Put feature requests in
[Ideas discussions](https://github.com/luinbytes/l3code/discussions/categories/ideas).

## Rules for a PR

These rules apply to every outside contribution, including draft PRs. Maintainers can close a PR without a review.

<a id="prior-approval"></a>

### Fix a bug

A PR must fix a bug. A crash, a regression, and a real performance problem are bugs. A change to how
the product behaves is a feature, even when the PR calls it a fix.

A small fix for an obvious bug needs no issue. For a larger fix, link the issue that shows the bug.

A maintainer can ask you to open a PR that is not a bug fix. Link the request.

<a id="vouched-features"></a>

Contributors vouched for by a maintainer can also open a small, focused
feature PR without a request. Everything else on the list above is still closed: UI overhauls, new
providers, architecture overhauls, source control, auth, and platforms.

You can have 3 of these feature PRs open. A fourth is closed. Get one merged or closed, then open it
again. Bug fix PRs do not count.

<a id="one-problem"></a>

### One problem per PR

Fix one problem. Include every change that fix needs across contracts, server, clients, tests, and
docs. Cleanup, refactors, and a second fix go in their own PRs.

<a id="verification"></a>

### Show that it works

Say how you found the bug (or what your feature changes), how you checked it, and what you saw. "Tests pass" is not evidence.

UI changes need before and after screenshots. Add a short video when the change is about motion or
timing. Upload them to the PR. Do not commit them.

<a id="open-pr-limit"></a>

### 3 open PRs per person

You can have 3 open PRs. A fourth is closed when you open it. Get one merged or closed, then open it
again.

<a id="conflict-window"></a>

### Keep your PR mergeable

A PR that conflicts with its base branch gets a `needs-rebase` label. If it still conflicts after 7
days with no activity, it is closed.

Contributors vouched for by a maintainer are exempt from this rule and from
the open PR limit. The [feature PR limit](#vouched-features) still applies to them.

## Bans

- If we decide that you spam us with automation, you will be banned.
- If you make our lives harder as reviewers and maintainers, you will be banned. Examples are repeated
  pings, a fight over a closure, and a second account to get around a limit.

Maintainers close issues and PRs from banned accounts.

<a id="closure-and-reconsideration"></a>

## When your PR is closed

A PR that breaks a rule gets a notice that names the rule and says how to fix it. The PR closes 72
hours later. A reply or a push in that time sends it back for another look.

After it is closed, fix the problem and comment on the PR, or open a focused replacement PR that links
the old one.

## Forks and branding

See [LICENSE](./LICENSE) for the source code license and [NOTICE](./NOTICE) for attribution.

## Setup

See the [development runbook](docs/operations/00_development.md#first-checkout).
