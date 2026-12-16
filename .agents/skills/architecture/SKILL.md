---
name: architecture
description: Decide and record structure before building it. Use when adding a module, service, package, persistence layer or external integration; when changing dependency direction or ownership; when choosing between designs; or when a change needs an ADR or a reviewed design because it is high-risk. Not for behavior-preserving restructuring (safe-refactor) or versioning an existing interface (contract-guardian).
paths:
  [
    "package.json",
    "Cargo.toml",
    "go.mod",
    "pyproject.toml",
    "Package.swift",
    "*.csproj",
    "build.gradle*",
    "pom.xml",
  ]
---

# Architecture

Make the structure a decision with evidence, not an accident of the first commit. The output is a
small, reviewable decision record and an executable check that keeps the decision true.

## Activate when

- A new deployable, package, crate, module boundary, datastore or external service is proposed.
- A change alters which layer may import which, or who owns a piece of data.
- Two or more designs are plausible and the choice is hard to reverse.
- The task is classified high-risk (security boundary, persistence format, public contract,
  concurrency model) and needs a reviewed design and rollback strategy.

## Inputs and assumptions

- `AGENTS.md` (charter and invariants), accepted ADRs, `.agents/references/architecture.md`.
- `./.agents/bin/eng detect` for stacks, modules, manifests and interfaces.
- The task's acceptance criteria and non-goals. Unknown requirements stay `TBD`; do not invent
  load, scale or compliance numbers.

## Outputs

- An ADR from `.agents/templates/ADR.md`: context and constraints, decision, alternatives with
  tradeoffs, consequences and risks, verification and rollback.
- A dependency map of the affected area: modules, allowed edges, data ownership, public contracts.
- At least one executable fitness check for the decision (import/dependency rule, schema
  compatibility test, layering lint, size or latency budget) wired into the fast or full profile.
- Updated `AGENTS.md` invariants when the decision creates one.

## Permissions and restrictions

Do not add a service, framework, datastore or dependency to make a design look complete; each needs
a measured or stated need. No empty packages or speculative extension points. Do not change
`.agents/engineering.json` or CI without the owner's review. A proposal is not approval: high-risk
decisions wait for the named reviewer.

## Workflow

1. Map what exists: `eng detect`, entry points, current dependency direction, ownership, public
   interfaces and their consumers (`eng impact --base origin/main` for touched symbols).
2. State the forces: requirements, constraints, invariants from `AGENTS.md`, budgets, team and
   operational limits. Mark unknowns `TBD`.
3. Generate at least two real alternatives, including "change nothing structural". Compare them on
   correctness risk, reversibility, operational cost, dependency weight and migration path.
4. Choose the simplest option that meets the forces. Default direction: entry points → application
   → domain → foundational types; infrastructure implements ports owned by the core.
5. Define the contracts at each new boundary: types, errors, versioning, concurrency, idempotency
   and cancellation where relevant. Load `contract-guardian` for anything consumers depend on.
6. Write the ADR and the fitness check in the same change. Prove the check fails on a deliberate
   violation, then passes on the intended structure.
7. Plan the rollout: migration steps, feature flags if needed, and the rollback for each step.

## Verification

- The fitness check is in a verify profile and was observed failing on a planted violation.
- `eng verify --profile fast` passes; `--profile full` for persistence, security or public
  contracts.
- Every alternative in the ADR is real (could have been built) and its rejection has a reason.
- No new dependency lacks a reason and a license check.

## Failure and escalation

- Requirements conflict or are unknown and the choice is hard to reverse: stop and ask the owner;
  present the alternatives and what each costs.
- The decision would break a public contract: load `contract-guardian`; breaking changes need
  explicit approval and fixtures for old and new forms.
- Existing code already violates the intended direction: record the violations as a baseline in the
  check (with an owner), do not silently broaden it.

## Done when

The ADR is written and linked, the fitness check runs in the gate and was seen catching a
violation, invariants are updated, and the rollout and rollback are stated.
