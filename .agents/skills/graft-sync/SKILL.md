---
name: graft-sync
description: Sync Plana's in-place fork graft (.grafts/plana) against an upstream T3 Code release or commit. Use when running `graft sync`, fixing `needs-agent` conflicts, or verifying `.grafts/plana` invariants.
---

# Graft sync (Plana fork)

`.grafts/plana` uses `mechanism: fork` with `fork.install: none` and a single permanent variant (`.grafts/plana/variants/fork.json`: `{"ref": "@worktree", "base": "@verified"}`). Never add new variant files or edit `fork.json`.

## Sync loop

1. **Run the deterministic pass:**
   `pnpm exec graft sync --id plana --version <target>` (e.g. `0.1.15` or `0.1.15-nightly...+<sha>`).
   Reports land in `.grafts/.report/sync.md` (`sync.json`, `diff.patch`).
2. **If green:** adopt the materialized result branch from `.grafts/.cache/fork/plana` as a merge of the upstream commit (`upstream` in the report's `materialized.fetch`), preserving fork history:
   ```sh
   git fetch <repo> <ref>
   git merge --no-ff --no-commit -s ours --allow-unrelated-histories <upstream>
   git read-tree -u --reset FETCH_HEAD
   ```
   Commit once checks pass. Never adopt by plain tree swap or checking out the result branch.
3. **If `needs-agent`:** fetch `graft/plana/<target>-agent` from `.grafts/.cache/fork/plana` (named on the report's "Start from" line) and resolve only the conflicting files by behavior using _Where to look_ and _Anchors_ in `.grafts/plana/graft.md`:
   - Translation catalogs: keep both sides' keys; verify with `vp run i18n:check`.
   - `pnpm-lock.yaml`: take upstream's lockfile and run `vp i` (keeping `pnpm-workspace.yaml` Alchemy overrides).
   - Untyped UI id lists (`COMMAND_PALETTE_SURFACES`, `KEYBINDING_SURFACE_PREFIXES`): confirm ids still exist upstream.
     Remove all conflict markers, then run `pnpm exec graft sync --id plana --version <target>` to verify the working tree. When green, take its result into the open merge (`git fetch <repo> <ref> && git read-tree -u --reset FETCH_HEAD`, no second `git merge`) so `graft.md` records `status: applied` and `verified: <target>`.
4. **Verify invariants and CI gates:** run the tests listed under _Invariants_ in `.grafts/plana/graft.md` (including `infra/plana`, `infra/executor`, `packages/sandbox-core`), then:
   - `vp run i18n:check`
   - `vp run graft:check`
   - `vp run check:changed`

## Rules

- **Never weaken tests or Invariants** to get green.
- **Never set `verified`** without running the Invariant tests at `<target>`.
- **Stop if blocked or upstreamed:** if an Invariant is impossible or upstream now ships the behavior, mark it (`graft mark plana --status conflicted|upstreamed --history "…"`) and report what failed or moved.
- **In GitHub Action mode** (`GRAFT_PROMPT_FILE` set): do not commit, push, or open a PR; write the summary to `GRAFT_PR_BODY_FILE`.
