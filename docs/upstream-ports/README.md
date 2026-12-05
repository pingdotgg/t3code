# Upstream T3 Port Log

This directory tracks daily upstream scans and selective provider ports from `pingdotgg/t3code` into `darknightdesigner/wrapper-run` (per ADR-0053).

## Rules

1. **Deterministic risk classification:** Risk is assigned by code in `scripts/upstream-t3-port/classifier.ts`, never by an agent's subjective judgment.
   - **Skip (`skip`):** Wrapper-owned web UI screens, UI SDK primitives, branding, Clerk web auth UI (`apps/web/src/components/auth/`, `apps/web/src/components/clerk/`), marketing, mobile (`apps/mobile/`, `apps/mobile-nitro/`), upstream docs, and unsupported-only upstream provider packages (`provider-opencode`, `provider-pi`, `provider-cursor`, `provider-muse`, `provider-kiro`, `provider-fx`).
   - **High risk (`high` / `review-pr`):** Server/provider authentication (`apps/server/src/auth/`, `packages/provider-acp-registry/src/server/auth.ts`, relay auth), permissions/policy, server orchestration core (including `orchestration-v2/Adapters/`), shared contracts, persistence/migrations, and root build/release manifests or workflows.
   - **Medium risk (`medium` / `review-pr`):** Supported provider changes touching generated protocol schemas (`_generated/`, `effect-acp`/`effect-codex-app-server` generators), newly introduced unclassified `packages/provider-*` packages, or supported provider changes alongside non-high-risk server/shared files.
   - **Medium risk, not reviewed (`medium` / `skip`):** Non-provider server, desktop, or shared files outside high-risk paths.
   - **Low risk (`low` / `port-pr`):** Changes scoped strictly to supported provider paths (`apps/server/src/provider/`, `packages/provider-core/`, `packages/provider-acp/`, `packages/provider-acp-registry/`, `packages/provider-testing/`, `packages/effect-acp/`, `packages/effect-codex-app-server/`).
   - **Mixed supported provider + skipped paths:** Automatically promoted to `high` (`review-pr`) so provider fixes are never silently dropped or mixed with UI regressions.
2. **PRs only at first:** Every port opens a pull request for human review. Auto-merge stays disabled until a narrow category is measured safe over time.
3. **Skill governance:** `.agents/skills/upstream-t3-port/SKILL.md` changes only through reviewed pull requests.
4. **Unrecorded scans vs durable audit runs:** Running `scan.ts` without `--record-log` (including the daily GitHub Actions triage workflow) does not modify `log.jsonl`, `runs/`, or `state.json`, though local Git runs fetch upstream objects into `refs/remotes/upstream/*`. Durable audit updates happen inside a reviewed port PR by running `scan.ts --record-log` per `.agents/skills/upstream-t3-port/SKILL.md`, which appends a JSON summary line to `docs/upstream-ports/log.jsonl`, writes a non-overwriting Markdown report under `docs/upstream-ports/runs/`, and advances `docs/upstream-ports/state.json`.

## Running read-only scans locally

```bash
node scripts/upstream-t3-port/scan.ts --markdown
node scripts/upstream-t3-port/scan.ts --json --max 500
```
