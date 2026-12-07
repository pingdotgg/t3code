---
name: upstream-sync
description: Safely sync pingdotgg/t3code upstream/main into LieuGroup/t3code on a sync/upstream-YYYY-MM-DD merge branch with LILBOT-HOOK preservation, English-only bot UI rules, 16 GB RAM-safe verification, and automated merge-vs-Draft-PR gating.
---

# Upstream Sync Runbook (`LieuGroup/t3code`)

Use this skill for scheduled or manual syncs from `upstream/main` (`pingdotgg/t3code`) into `LieuGroup/t3code`.
Never rebase `main` onto `upstream/main`. Always create a merge commit.

## 1. Preflight (cheap early exit)

Run the read-only preflight script first:

```bash
node scripts/upstream-sync-preflight.mjs --json
```

- If `status === "up_to_date"` (0 new commits) or `status === "sync_pr_already_open"` (an open `sync/upstream-*` PR already exists), stop immediately and report the status concisely. Do not create duplicate sync branches or PRs.
- Review `conflicts` and `autoMergeEligible` from the preflight output before touching git.

## 2. Isolated worktree & merge commit

Never work in the user's dirty checkout and never touch `~/.t3/userdata`.
Create a sibling worktree next to the repo (never in `/tmp`), merge, and remove the worktree when done:

```bash
DATE=$(date +%Y-%m-%d)
BRANCH="sync/upstream-${DATE}"
WT="../t3code-sync-${DATE}"
git worktree add -b "$BRANCH" "$WT" origin/main
cd "$WT"
git merge --no-commit upstream/main || true
```

## 3. Conflict resolution rules

Resolve conflicts strictly in this order:

1. **i18n catalogs (`apps/{web,mobile}/src/i18n/translations/*.json`):**
   Bot Platform copy is English-only (excluded from `t3code/no-untranslated-copy` via `LILBOT-HOOK: bot-english-only-copy` in `vite.config.ts`). Always take upstream wholesale:
   ```bash
   git checkout --theirs apps/web/src/i18n/translations/ apps/mobile/src/i18n/translations/
   ```
2. **GitHub workflows (`.github/workflows/`):**
   Keep ONLY fork `ci.yml` and `README.md` so `workflow-guard` passes:
   ```bash
   git checkout --ours .github/workflows/ci.yml
   # Remove any upstream-added or modified workflow files other than ci.yml / README.md
   find .github/workflows -maxdepth 1 -type f -name '*.yml' ! -name 'ci.yml' -exec git rm -f {} +
   ```
3. **Lockfile (`pnpm-lock.yaml`):**
   Take upstream (`git checkout --theirs pnpm-lock.yaml`), resolve `package.json` conflicts keeping `@t3tools/bot-core`, then run `./node_modules/.bin/vp i`.
4. **Files outside `LILBOT-HOOK`, `packages/bot-*`, `apps/server/src/botPlatform`, and fork docs:**
   Resolve strictly in favor of upstream.
5. **Marked `LILBOT-HOOK` files (semantic audit required):**
   - `apps/server/src/orchestration-v2/ProviderSessionManager.ts`: preserve bot early-return isolation to `/bot/mcp`, including `mcpGateway.forgetThread(threadId)` alongside `mcpSessionRegistry.revokeThread(threadId)`.
   - `apps/server/src/orchestration-v2/ThreadManagementService.ts`: keep `consumePendingFreshContext` AFTER `archivedAt` / `schemaProblem` checks, and feed `effectiveFreshContext` into `startsNewTurn` and `mode` so bot fresh sends at `mode: "auto"` queue behind active runs instead of steering.
   - `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`: preserve `T3_BOT_STRICT_MCP_CONFIG` prompt gating and `McpProviderSession.withAgentDeviceEnvironment(...)`.
   - `apps/web` & `apps/mobile`: keep `"bot"` / `"bot-cockpit"` right-panel surfaces (lazy-loaded in `RightPanelSurfaceContent.tsx`), keep `botTimelineDecisions` in `MessagesTimeline.tsx` `listExtraData`, keep `hide-bot-projects` filters, and keep any inline bot labels in upstream files as English strings with `// oxlint-disable-next-line t3code/no-untranslated-copy -- bot platform copy stays English`.
6. Confirm zero conflict markers remain:
   ```bash
   git grep -n "^<<<<<<< \|^>>>>>>> " -- ':!*.md'
   ```

## 4. Verification gate (16 GB RAM safe)

Never run bare `vp lint` or repo-wide `vp check` on the 16 GB leader host.
Use Node 26 if system `node` is older (`node:sea` is required by `HostProcess.ts` in jsdom tests):

```bash
./node_modules/.bin/vp run \
  --filter @t3tools/bot-core \
  --filter @t3tools/client-runtime \
  --filter t3 \
  --filter @t3tools/web \
  --filter @t3tools/mobile \
  typecheck

./node_modules/.bin/vp run i18n:check

./node_modules/.bin/vp test run \
  packages/bot-core \
  apps/server/src/botPlatform \
  apps/server/src/orchestration-v2/ThreadManagementService.test.ts \
  apps/server/src/orchestration-v2/ProviderSessionManager.test.ts \
  apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts \
  apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.test.ts \
  packages/provider-pi/src/server/mcpExtensionSource.test.ts \
  packages/client-runtime/src/state/botPlatform.test.ts \
  packages/client-runtime/src/state/botPlatformCockpit.test.ts \
  packages/client-runtime/src/state/projectGrouping.test.ts \
  apps/web/src/components/bots \
  apps/mobile/src/features/bots

./node_modules/.bin/vp lint --threads=2 <changed-fork-and-hook-files>
```

> **16 GB RAM safeguard on merge commits:** When committing a merge containing many upstream files, `git commit` triggers the staged pre-commit `vp lint` hook across every merged upstream file (equivalent to a full-repo lint, which can OOM a 16 GB host). After running the targeted `vp lint --threads=2` pass on all touched fork/hook files above, commit the merge commit itself with `git commit --no-verify`. Run normal hooks on follow-up commits.

## 5. Auto-merge vs Draft PR policy

Always push the sync branch and open a PR (`chore(sync): merge upstream/main (YYYY-MM-DD)`) with:

- Exact commit count & SHA range (`<base>..<upstream>`).
- Conflict resolution table (every `LILBOT-HOOK` file touched and how it was verified).
- **Upstream Highlights Digest**: notable fixes/features for Claude, Antigravity (ACP), Pi, MCP, T3 Connect, and performance, plus any ideas worth porting to `packages/bot-core` or Bot UI.
- Full verification results.

**Decision rule:**

- **Auto-merge to `main`** (merge the PR via `gh pr merge --merge` only after GitHub CI checks pass) when ALL of the following hold:
  1. `autoMergeEligible === true` (zero conflicts in high-risk orchestration/timeline files, ≤5 hook conflicts, no major architectural overlap requiring human product decisions).
  2. Every local verification check AND GitHub CI check passes cleanly.
  3. Never auto-deploy `t3-bots.service` — report what merged and ask if the user wants to deploy.
- **Keep as a Draft PR and notify the user** whenever:
  1. Any high-risk file conflicted (`ThreadManagementService.ts`, `ProviderSessionManager.ts`, `Orchestrator.ts`, `ClaudeAdapterV2.ts`, `MessagesTimeline.tsx`) or >5 `LILBOT-HOOK` files conflicted.
  2. Upstream introduced a major dependency/contract change or overlapping feature needing a product call.
  3. Any typecheck, lint, or test fails or shows suspicious behavior.

Always clean up the temporary worktree (`git worktree remove "$WT"`) before finishing.
