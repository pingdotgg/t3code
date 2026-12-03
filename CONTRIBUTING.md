# Contributing to Avalon Flow

Avalon Flow is an independent product built on the T3 Code source code; it is not an official T3 Code product. This file is about changes to
Avalon Flow. A change to T3 Code itself belongs in T3 Code's own repository, under its own rules;
this fork takes T3 Code's changes when it syncs (see [KIN.md](KIN.md)).

Avalon Flow is early and changes every day. Read the [handover brief](docs/kin/KT.md) before you
start: it says what exists, where it lives and how to run it.

## Bugs and ideas

Report a bug or suggest an idea in this repository's issues. Say what you did, what you expected
and what happened, on which surface (web, desktop or phone). Report a vulnerability privately
instead, as [SECURITY.md](SECURITY.md) describes.

## Making a change

- Pick a task from the [roadmap](docs/kin/PLAN.md), or an issue. Branch from `kin`, the trunk, and
  open the pull request against `kin` on this repository. `main` mirrors T3 Code and is never
  committed to.
- Put Avalon Flow's code in its own files and touch T3 Code's files only with the smallest hook you
  can. [KIN.md](KIN.md) has this rule and the branding rules: T3 Code's text stays as it is in
  source, Avalon Flow's own text says Avalon Flow, and identifiers keep the earlier name `kin`.
- If a spec in [docs/kin/specs/](docs/kin/specs/) turns out to be wrong, fix it in the same pull
  request.
- Never give an agent a way to approve, merge or change permissions. If a task seems to need one,
  stop and say so.
- The repository is public. A team's data, memory, tokens and keys never go in it.

<a id="one-problem"></a>

### One problem per pull request

Fix one problem, and include every change that fix needs across contracts, server, clients, tests
and docs. Cleanup, refactors and a second fix go in their own pull requests.

<a id="verification"></a>

### Show that it works

- Run `vp run check:changed <remote>/kin` and the tests beside your change before you push. Don't
  run repo-wide checks; CI runs them.
- `node scripts/kin-branch-checks.ts <remote>/kin` runs the fork's own branch checks.
  [docs/kin/RULES.md](docs/kin/RULES.md) lists what they refuse.
- Use Conventional Commits titles (`feat(kin): …`). A branch that changes what a person or an agent
  reads or sees says so in a `People-change:` line in its last commit message.
- In the pull request, say why, how, and what you checked and saw. UI changes need before and after
  screenshots; add a short video when the change is about motion or timing. Upload them to the pull
  request; don't commit them.

## Licence of what you send

By opening a pull request you agree that your change is offered under the licences in [NOTICE.md](NOTICE.md): the Functional Source License for Avalon Flow's parts, with Questili LLP as licensor.

## Setup

See the [development runbook](docs/operations/00_development.md#first-checkout), then
[Running Avalon Flow locally](docs/kin/KT.md#running-avalon-flow-locally).
