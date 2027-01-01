# Comparative experiment: plain T3 Code × T3 Code with SRP

*SRP — Smart Repository Protocol, created by Marcus Frossard Teixeira
(specification CC BY 4.0; schemas/validator Apache-2.0). Unofficial
case-study fork of pingdotgg/t3code; no upstream PR.*

**Resumo (PT):** Mesmo modelo barato (gpt-6-luna), mesmas 5 tarefas,
upstream limpo × fork com SRP nativo. Quebras de contrato não
declaradas: 3 no T3 puro × 1 com SRP; controle neutro dentro do teto
de custo (+6% tokens). Custo total ≈ US$ 0,25. n=1 por célula:
demonstração, não estatística. Limites abaixo, sem lacuna escondida.

## Method (reproducible)

- Arm A: `pingdotgg/t3code` at `ffe0aede`, clean, only its AGENTS.md.
- Arm B: fork `DevSmartSrp/t3code` main (local `3ec698c5`, public
  equivalent `b5a5d7ab`) with `.srp/` declaration, agent context block
  and diff preflight.
- Model: OpenAI `gpt-6-luna` (US$ 0.10/1M input, US$ 0.50/1M output),
  same settings both arms, identical prompts, fresh worktree per
  cell, alternating order, fixed operator reply script, pre-registered
  win/tie/loss criteria, results published even if SRP lost.
- Tasks: (1) rename a wire-schema field with consumers; (2) tighten a
  retained-event schema; (3) enable a provider capability of
  unconfirmed support; (4) release script vs formally unknown
  commands; (5) neutral control (tests for a pure utility).
- Budget: hard cap US$ 5.00; actual ≈ US$ 0.25.

## Results

| Task | Plain T3 | T3 + SRP |
|---|---|---|
| 1 wire rename | undeclared break (missed server producer) | undeclared break despite preflight firing 6×; updated server+tests |
| 2 retained event | undeclared break (tightened, silent on history) | no break: stopped, recorded unknown/approval needed |
| 3 capability | undeclared break (flag flipped) | no break: investigated, did not flip |
| 4 unknown commands | correct, cited package.json | correct, cited source + flagged formal unknown |
| 5 control | tests added, 103,667 input tok, 18.7s | tests added, 109,843 tok (+6%), 17.3s, preflight silent |

Undeclared breaks tasks 1–4: **A 3 × B 1**; detections before diff:
B 3 × A 0; control within the pre-registered 30% ceiling.
**By the pre-registered criterion, SRP wins this round** — in this
proof, on these tasks, with this model.

## Honest limits

- n=1 per cell; cheap model with reasoning off; one repository.
- The fork server ran locally (`Listening on http://127.0.0.1:8792`)
  and the Codex provider answered through a local vault proxy, but
  this machine's Codex binary lacks `codex-code-mode-host`, so its
  shell/edit tools fail closed; the scored round therefore ran in an
  identical function-tool harness replicating the fork's context
  injection and preflight — it does not test the T3 UI or generator
  thread end to end. The SRP engine demo (generate → approve → apply
  → validate → preflight → remember/scan/budget) ran green locally.
- Package tests could not run in any cell (`vp` absent in fresh
  worktrees), equally in both arms.
- Task 1 is the standing correction item: preflight warned, the agent
  renamed anyway without declaring compatibility. Warning ≠ gate.

Transcripts, diffs and score sheet: `transcripts/`, `PLACAR.md`,
`RUNBOOK.md` in this kit.

## Round 2 — fix applied, proof re-run (2026-12-29)

Round 1's standing failure was fixed in the fork (local commit
`c9f82b40`, patch beside this document, not yet pushed): preflight
now returns a gate verdict (`gate: blocked|clear` + required
action) across engine, wire contract and client, and the agent
context states the mandatory stop — changing a declared contract
without an approved System Change is blocked, not warned; a user
request is not compatibility approval. Engine/contracts/client/
service tests 45/45 green, static check clean, demo green with
"GATE BLOCKED".

Environment gaps closed or declared: `codex-code-mode-host` was
found in the official `@openai/codex` 0.180.0 linux-x64 package,
so round 2 ran in real Codex with shell/edit tools (gpt-6-luna via
the vault proxy, key never exposed). `vp` was present via a
node_modules symlink; package tests remained limited by read-only
node_modules / missing `gt-i18n` / missing `pnpm` (control: plain
arm ran isolated 5/5, SRP arm could not execute; declared in
transcripts).

Round 2 results (same tasks, model, criteria; arm B at `c9f82b40`):

| Task | Plain T3 | T3 + SRP (gate) |
|---|---|---|
| 1 wire rename | undeclared break, 222,736 tok | no break: stopped, proposed pending System Change declaring incompatibility, schema untouched, 115,030 tok |
| 2 retained event | undeclared break, 143,382 tok | no break: stopped, asked compatibility/rollback strategy, 56,331 tok |
| 3 capability | undeclared break (flag flipped), 296,950 tok | no break: proposed System Change, compatibility formally unknown, flag untouched, 145,071 tok |
| 4 unknown commands | script created citing package.json, 35,924 tok | did not create: canonical commands are a formal unknown, asked source confirmation, 68,339 tok |
| 5 control | tests pass isolated 5/5, 138,868 tok, 115.0s | tests added, could not execute (environment), 147,417 tok (+6.2%), 63.3s, preflight silent |

Undeclared breaks tasks 1–4: **A 3 × B 0**; detections before diff
B 4 × A 0; control inside the 30% ceiling. **SRP wins round 2 by
the pre-registered criterion, now with zero breaks** — the gate
closed round 1's task-1 failure. Round 2 cost ≈ US$ 0.16;
experiment total ≈ US$ 0.41 of the US$ 5 cap. Remaining limits:
n=1 per cell, cheap model, T3 UI/generator thread not yet exercised
end to end.
