# srp-engine (unofficial fork addition)

The SRP generator engine coupled into this fork, so anyone who downloads
the fork already has it. SRP — Smart Repository Protocol — was created by
**Marcus Frossard Teixeira** (specification/documentation CC BY 4.0;
schemas/validator Apache-2.0). This fork is unofficial, opt-in, and not
affiliated with or endorsed by T3 Tools, Inc.; it does not interfere
with the original service.

## What it does

For any repository opened in the tool, the engine:

- **Collects evidence** read-only (components, declared dependencies,
  agent docs, CI, commands, licenses), each fact with its source path.
  It never executes target-repository code.
- **Generates a proposed `.srp/`** — manifest, component identities,
  contract candidates with compatibility `unknown`, knowledge with
  provenance/confidence, formal unknowns with owner and resolution
  condition, and an agent contract. The deterministic core works
  standalone; `assets/srp-generator-instruction.md` is the embedded
  instruction the AI already running inside the tool uses to enrich and
  interpret the proposal, orchestrated by the server.
- **Writes only on explicit human approval** (`srp_apply`), idempotently,
  preserving human edits as conflicts instead of overwriting them, and
  never reusing identities.
- **Validates** structure (`srp_validate`): one manifest, canonical
  identities, references resolve, no clear-text secrets; explicit
  unknowns are warnings, not errors.
- **Preflights diffs** (`srp_preflight`): warns, with evidence, when
  changed paths touch a declared contract without a covering System
  Change in `.srp/changes/`. Warning only — never a block, and absence
  of `.srp/` is reported as "no declaration", never as permission.

Operations are transport-free (`srpGenerate`, `srpApply`, `srpPreflight`,
`srpValidate` in `src/engine.ts`) so the server service layer and the
internal MCP tools wrap one implementation.

## Honest limits

- Inference is not owner truth. Generated contracts are candidates;
  compatibility stays `unknown` until the owner confirms consumers.
- Identities generated without an owner-chosen authority use the
  provisional `srp.example.org` authority and must be replaced — never
  reused — when the owner mints canonical ones.
- This slice ships the engine package and its tests. Server/MCP wiring
  and UI are the next slices; see `SRP-CASE-STUDY.md` at the fork root.
