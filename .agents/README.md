# Invincible — repository engineering controls

This directory is a self-contained copy of the [Invincible](https://invincible.run) kit: the
standard every agent follows (`STANDARD.md`) and the `eng` CLI that enforces it. It gives an agent,
a human and CI the same answers about what to run, what changed, what was verified, and what
remains unverified.

It is deliberately small: Python standard library plus git, with optional external scanners. It does
not run a background service, require a database, or call a model.

## Layout

```text
.agents/
  STANDARD.md             the engineering standard every agent follows
  BOOTSTRAP.md            the setup checklist an agent completes right after installing
  bin/eng                 entry point
  lib/eng.py              one dependency-free CLI
  skills/                 seventeen task skills (SKILL.md)
  references/             lifecycle, evidence, trust, architecture, operating model, release,
                          harness contract
  templates/              AGENTS.md charter, TASK, ADR and pull request templates
  config/                 semgrep, gitleaks and guard allowlist
  hooks/                  git pre-commit and pre-push
  agent-hooks/            pre-tool guard for every agent harness (opt-in: init --agents ...)
  ci/                     standalone workflow template
  engineering.json        this repository's authoritative commands
  evidence/               hash-chained run records (gitignored)
```

`AGENTS.md` is the repository's charter and overrides `STANDARD.md`. `engineering.json` holds
commands; this file explains the generic workflow. Do not duplicate the same rule in three places.

## Daily loop

1. **Map** — `./.agents/bin/eng detect`, `./.agents/bin/eng map` (the most-referenced files and their
   definitions within a token budget), and read `AGENTS.md` and `.agents/STANDARD.md`.
2. **Impact** — `./.agents/bin/eng impact --base origin/main` before editing shared code; load the
   skills it lists.
3. **Baseline** — `./.agents/bin/eng verify --profile fast`; record pre-existing failures.
4. **Isolate** — `./.agents/bin/eng worktree create <task>` for parallel or risky work.
5. **Implement** — smallest reversible change; add the regression test.
6. **Verify** — fast profile, targeted tests, then full profile for risky surfaces.
7. **Report** — commands run, results, skips, residual risk, evidence id. `./.agents/bin/eng evidence
   fresh` confirms the report covers the code as it is now (the stop gate enforces this).

## Commands

| Command                                                               | Purpose                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eng detect [--json]`                                                 | Stacks, manifests, modules, tests, CI, interfaces, ownership.                                                                                                                                                                                                                                                                                                        |
| `eng init [--force] [--hooks] [--ci] [--agents <list>] [--stop-gate]` | Write config, AGENTS section, skill links, git hooks, CI, and agent guard/stop hooks.                                                                                                                                                                                                                                                                                |
| `eng verify --profile fast`                                           | Run configured fast commands; write evidence.                                                                                                                                                                                                                                                                                                                        |
| `eng verify --profile full`                                           | Fast/full commands + required security scans.                                                                                                                                                                                                                                                                                                                        |
| `eng impact --base <ref>`                                             | Changed files, symbols, references, likely tests, contracts, dependents (from the `eng map` graph; import-aware for Python, JS/TS and Go, crate-aware for Rust), skills to load.                                                                                                                                                                                     |
| `eng security [--json] [--require]`                                   | gitleaks, semgrep, OSV, actionlint, zizmor when installed.                                                                                                                                                                                                                                                                                                           |
| `eng audit-actions`                                                   | Require every `uses:` in `.github/workflows/` and `.agents/ci/` to be a 40-hex commit SHA (or a reviewed exception). Exit 1: unpinned references. Exit 2: something the audit cannot read with certainty (a quoted, escaped or flow-style `uses`, anchors/aliases/merge keys/tags, multiple documents, non-UTF-8, symlinks), so the result is incomplete, not clean. |
| `eng audit-workflows [--json]`                                        | Token permissions, `pull_request_target` checkouts and script injection in workflows.                                                                                                                                                                                                                                                                                |
| `eng apple test/build/destination --platform <p>`                     | Xcode build/test on a simulator that satisfies the deployment target, or the Mac.                                                                                                                                                                                                                                                                                    |
| `eng provenance verify <statement> <artifacts...>`                    | Check artifacts against an in-toto/SLSA statement from `release-check --attest`.                                                                                                                                                                                                                                                                                     |
| `eng artifact <paths...>`                                             | SHA-256 and size for release artifacts.                                                                                                                                                                                                                                                                                                                              |
| `eng release-check ...`                                               | Require clean HEAD, passing full evidence, version, notes, rollback, artifacts and a performance comparison; write release evidence.                                                                                                                                                                                                                                 |
| `eng perf-check ...`                                                  | Compare measured metrics with an accepted baseline; fail on a regression beyond the tolerance.                                                                                                                                                                                                                                                                       |
| `eng guard staged`                                                    | Pre-commit guard: secrets, conflict markers, sensitive/large files.                                                                                                                                                                                                                                                                                                  |
| `eng worktree create/list/remove`                                     | Isolated `.worktrees/<name>` with an owner record.                                                                                                                                                                                                                                                                                                                   |
| `eng evidence verify/list/show`                                       | Recompute hashes and check the evidence chain. `--allowed-signers F [--require-signed]` also checks signatures.                                                                                                                                                                                                                                                      |
| `eng evidence sign [id] [--key K]`                                    | Sign a record (default: the latest) with an SSH key, as git signs commits.                                                                                                                                                                                                                                                                                           |
| `eng evidence fresh [--hook]`                                         | The stop gate. Uncommitted changes, or commits that aren't on any remote yet, need a record (any verdict) covering exactly those bytes. Records are matched by content, so verifying and then committing still counts. A clean tree whose HEAD is on a remote passes, and so does any clean tree when there is no remote.                                            |
| `eng redgreen --test <cmd> [--base <ref>]`                            | Red-green proof: in a scratch copy, backs out every non-test change since the merge base, keeps the changed tests, and requires them to fail there and pass on the current code. Exit 0 proven, 1 not proven, 2 nothing to prove.                                                                                                                                    |
| `eng mutate <file> --test <cmd>`                                      | Mutation testing for Python and the C family (JS/TS, Go, Rust, Swift, Kotlin, Java, C#, C/C++): change the code in small ways; survivors are behavior no test notices.                                                                                                                                                                                               |
| `eng task check <TASK.md> [--run]`                                    | Every acceptance criterion names a check; `--run` executes them.                                                                                                                                                                                                                                                                                                     |
| `eng map [--tokens N] [--focus F] [--base REF]`                       | Aider-style ranked repo map: files by PageRank over cross-file references, with signatures.                                                                                                                                                                                                                                                                          |
| `eng check-file <paths...>`                                           | Fast syntax check of edited files; `file_checks` globs in `engineering.json` add commands.                                                                                                                                                                                                                                                                           |
| `eng doctor [--json]`                                                 | Tool and repository readiness.                                                                                                                                                                                                                                                                                                                                       |

`--json` works before or after the subcommand. `--root <path>` selects another repository.

## Skills

| Skill                  | Use                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| `repo-intelligence`    | Map an unfamiliar repository with evidence.                                                |
| `change-impact`        | Estimate blast radius and required verification.                                           |
| `regression-guardian`  | Red-then-green regression tests.                                                           |
| `security-auditor`     | Threat model, scanners, findings, remediation.                                             |
| `safe-refactor`        | Behavior-preserving structural change.                                                     |
| `parallel-executor`    | Isolated units, ownership, sequential integration.                                         |
| `performance-engineer` | Baseline, profile, measure, detect regressions.                                            |
| `contract-guardian`    | APIs, schemas, formats, migrations.                                                        |
| `failure-investigator` | Reproduce, root-cause, permanent guard.                                                    |
| `release-verifier`     | Artifact-bound release evidence and rollback.                                              |
| `architecture`         | Decide structure with alternatives, an ADR and an executable fitness check.                |
| `code-review`          | Independent review that reproduces claims on the candidate SHA.                            |
| `ui-ux`                | Every state, accessible controls, screenshots at supported sizes.                          |
| `apple-platforms`      | iOS, iPadOS, macOS, watchOS, visionOS: per-platform tests, size classes, privacy, signing. |
| `android-platform`     | Kotlin, Compose, Gradle: process death, window sizes, R8 release builds, permissions.      |
| `web-platform`         | Web Vitals, bundle size, rendering model, browser matrix, security headers, e2e.           |
| `backend-services`     | Timeouts and idempotency, expand/contract migrations, observability, safe rollout.         |

Skills may declare `paths:` globs in their frontmatter; `eng impact` lists the skills whose globs
match the changed files under "skills to load".

Skills activate from their frontmatter description. They are task-specific; repository rules stay in
`AGENTS.md`.

## Evidence

Every `verify` writes `.agents/evidence/<id>.json` plus logs under `<id>/`. The JSON records exact
commands, exit codes, durations, output hashes, git state, config hash, scanner versions and the
verdict. Each record is linked to the previous one by hash.

```sh
./.agents/bin/eng evidence verify   # integrity and chain
./.agents/bin/eng evidence list
./.agents/bin/eng evidence show <id>
```

Evidence is local and gitignored; CI uploads it. Never edit a record to change a verdict. A check
that did not run is `skipped` or `blocked`, never `pass`. See `references/evidence.md`.

## Worktrees and parallelism

```sh
./.agents/bin/eng worktree create api-fix --owner agent-a
./.agents/bin/eng worktree list
./.agents/bin/eng worktree remove api-fix
```

The CLI refuses a dirty tree by default (uncommitted changes are not copied), refuses duplicate
names/branches, enforces `parallel.max_worktrees`, and refuses to remove a dirty worktree without
`--force`. Integration is sequential; re-run the full gate on the latest target revision.

## Release checks

```sh
./.agents/bin/eng artifact dist/app.tar.gz --json
./.agents/bin/eng release-check \
  --version 1.2.3 \
  --artifact dist/app.tar.gz \
  --notes notes/1.2.3.md \
  --rollback docs/rollback-1.2.3.md \
  --performance-baseline bench/baseline.json \
  --performance-current bench/current.json
```

A performance file is JSON with `schema: eng-perf/v1` and `metrics`; each metric has a
`value`, a `direction` (`higher` or `lower`) and an optional `unit`. The gate allows 5% by
default; pass `--max-regression 2` to tighten it. A missing metric, a non-numeric value or a
regression fails the release.

The check refuses a dirty tree, a version absent from `CHANGELOG.md`, missing notes or rollback, a
missing artifact, or a full evidence record that is not for the current HEAD. On success it writes a
hash-chained release record containing the artifact digest and the evidence it relied on. It does
not publish, sign or deploy; human approval remains required. `--require-sbom` and `--sbom`,
`--signature`, `--provenance` record optional artifact material.

`--attest dist/provenance.intoto.json` also writes an in-toto v1 statement with a SLSA provenance v1
predicate: the artifacts and their digests as subjects, the commit, version and builder, and the
evidence the release relied on. It is unsigned; sign it in CI (for example
`cosign attest-blob --predicate <predicate.json> --type slsaprovenance1 <artifact>` with keyless OIDC).
`.agents/ci/release-attest.yml` is a release workflow template that does this on a version tag: full
gate, build (a step that fails until the repository fills it in), `release-check --attest`, keyless
cosign signing, signature verification against the workflow's own identity, and upload. Anyone can
then check artifacts against the statement:

```sh
./.agents/bin/eng provenance verify dist/provenance.intoto.json dist/app.tar.gz
```

## Security

- `gitleaks` scans tracked files only (a hard-linked tree), so build output and evidence logs are not
  scanned. History scanning is opt-in (`security.gitleaks_history`).
- `semgrep` uses the high-signal rules in `.agents/config/semgrep.yml`; add a test with every rule.
- `osv-scanner` needs a lockfile; "no package sources" is reported as skipped, not pass.
- `actionlint` checks `.github/workflows`. `zizmor` is used when installed.
- The pre-commit guard is a narrow, offline backstop — not a replacement for the scanners.
- Missing required scanners make a full run `blocked`; they are never silently skipped.

## CI

`.agents/ci/agent-verify.yml` is a standalone template. It installs pinned scanner versions, runs
`eng verify --profile full --ci`, and uploads evidence. Repositories with an existing workflow should
add the verify step after their toolchain setup instead of replacing working CI. Actions are pinned
to commit SHAs in the template; update them deliberately.

## Harnesses

`eng init --agents claude,codex,gemini,goose,cursor,agy,opencode [--stop-gate]` (or `install.sh --agents`)
wires each agent to the kit; existing settings are kept and an unparseable file is left alone and
reported. The guard (`.agents/agent-hooks/guard.py`) denies `git add -A`, `--no-verify` and evidence
edits, and asks before stash, hard reset, clean, force push or a change to `engineering.json`
(denies with a reason on harnesses that cannot ask). The stop gate runs `eng evidence fresh --hook`,
so an agent cannot finish with changes no verification covers. After each edit, the post-edit hook
(`agent-hooks/check-edit.py`, Claude Code `PostToolUse` and Gemini CLI `AfterTool`) runs
`eng check-file` and hands syntax errors straight back to the model.

| Agent               | Instructions                    | Skills                       | Guard                                            | Edit check    | Stop gate    |
| ------------------- | ------------------------------- | ---------------------------- | ------------------------------------------------ | ------------- | ------------ |
| Claude Code         | `CLAUDE.md` imports `AGENTS.md` | `.claude/skills` link        | `PreToolUse`                                     | `PostToolUse` | `Stop`       |
| Codex CLI           | native                          | native (`.agents/skills`)    | `.codex/hooks.json` `PreToolUse`                 | —             | `Stop`       |
| Gemini CLI          | `context.fileName`              | native (`.agents/skills`)    | `BeforeTool`                                     | `AfterTool`   | `AfterAgent` |
| Goose               | —                               | —                            | plugin `PreToolUse`                              | —             | `Stop`       |
| Antigravity (`agy`) | native                          | native                       | —                                                | —             | —            |
| OpenCode            | native                          | `.opencode/skills` link      | `permissions` rules in `.opencode/opencode.json` | —             | —            |
| Cursor              | native                          | — (read through `AGENTS.md`) | `.cursor/hooks.json` `preToolUse`                | —             | —            |

Any other harness (invincible-agent included) implements `references/harness-contract.md`: read
`AGENTS.md`, load skills by description, pipe tool calls to `guard.py --harness generic` (exit 2
denies), and run `eng evidence fresh --hook` before finishing. `./.agents/bin/eng` is a plain
executable everywhere.

## Upgrade and rollback

Install/upgrade with `install.sh --target <repo>`; kit-owned code and skills are replaced, while
`engineering.json` and `guard-allow.txt` are preserved unless `--force`. Rollback is a git checkout of
the previous `.agents/` directory; evidence records remain valid because their schema is versioned.

## Known limits

- Impact analysis is textual, not a build graph.
- Secret scanning covers tracked files (and optionally history), not untracked files.
- OSV needs network and a supported lockfile.
- The agent evaluation harness is a separate, opt-in layer; it is not a model benchmark.
- A green gate is evidence about the checks that ran, not a proof of correctness or security.
