---
name: upstream-t3-port
description: Daily upstream T3 Code provider-fix port workflow using fixed deterministic risk rules, PR-only delivery, and structured port logging.
---

# Upstream T3 Port Agent

Use this skill during daily upstream sync runs to inspect new commits in `pingdotgg/t3code` and open a reviewed pull request for safe provider fixes in `darknightdesigner/wrapper-run`.

This skill file must only be modified through a reviewed pull request.

## Fixed Rules

1. **Never downgrade risk:** The classifier in `scripts/upstream-t3-port/classifier.ts` is the source of truth. Auth (server/provider auth, desktop identity, deep links, and relay auth), permissions, orchestration core, contracts, database/migrations, and build/release files are always `high` risk (`review-pr`).
2. **Never pull UI screen changes:** `apps/web/` screens, UI SDK components, Clerk web auth UI, styling, and branding belong to Wrapper. Pure UI/non-fork/unsupported-provider commits are skipped; if a commit mixes supported provider code with skipped paths, it is promoted to `high` risk (`review-pr`) and must be split manually.
3. **Every port opens a PR:** Never push directly to `main` and never enable auto-merge.
4. **Always log decisions:** Record what was ported, what was skipped, and why in `docs/upstream-ports/log.jsonl`, a run report under `docs/upstream-ports/runs/`, and `docs/upstream-ports/state.json` inside the reviewed PR.

## Procedure

1. Start from a clean `main` branch and create `port/upstream-YYYY-MM-DD`.
2. Run the deterministic scanner (writes no tracked repo files unless `--record-log` is passed; local runs fetch `upstream` refs):
   ```bash
   node scripts/upstream-t3-port/scan.ts --json --max 500
   ```
   Check `truncated` in the output; if true, advance in batches with `--base <headSha>` so no commits are missed. Local runs with an `upstream` remote also include `cleanApply` from `git merge-tree`.
3. Review every commit with `recommendedAction: "port-pr"` (`low` risk supported-provider fixes) first.
   - Unsupported-only upstream provider commits (`provider-opencode`, `provider-pi`, `provider-cursor`, `provider-muse`, `provider-kiro`, `provider-fx`) are automatically skipped. Commits combining an unsupported provider with a supported provider become `high` risk (`review-pr`).
   - Cherry-pick or port clean, self-contained provider fixes one commit at a time (`git cherry-pick -x <sha>` when `upstream` is fetched locally).
   - For `review-pr` (`high`/`medium` risk touching provider code, orchestration adapters, generated protocol schemas, unknown new `packages/provider-*` packages, or non-provider high-risk upstream changes), do NOT silently include them in a routine port PR. Either list them in the daily report for human triage or open a separate clearly labeled review PR.
4. Verify before committing:
   ```bash
   ./node_modules/.bin/vp run --filter @t3tools/shared --filter t3 typecheck
   ./node_modules/.bin/vp lint --report-unused-disable-directives
   ./node_modules/.bin/vp test run apps/server/src/provider/ packages/provider-core/ packages/provider-acp/ packages/provider-acp-registry/ packages/provider-testing/ packages/effect-acp/ packages/effect-codex-app-server/
   ```
5. Record the reviewed batch in the audit log and advance `state.json`:
   ```bash
   node scripts/upstream-t3-port/scan.ts --record-log --base <batch-base-sha> --head <batch-head-sha> --max <batch-size>
   ```
   For a single unbatched run, `--base` defaults to `state.json`'s `lastReviewedSha` and `--max` defaults to `500`. Same-day repeated runs automatically write a unique file (`YYYY-MM-DD-2.md`, etc.) so earlier operator annotations are preserved. Annotate the generated report file with which commits were ported, which were skipped, and why.
6. Open a pull request against `main` summarizing:
   - Upstream range reviewed (`baseSha..headSha`)
   - Commits ported (with upstream SHAs and test verification results)
   - High/medium risk commits flagged for human review
   - Commits skipped and why
