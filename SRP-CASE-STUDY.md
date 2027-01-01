# SRP case study on t3code — unofficial fork

> **Unofficial.** This is a fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code)
> made solely as a case study for the **SRP — Smart Repository Protocol**,
> created by **Marcus Frossard Teixeira**
> ([github.com/DevSmartSrp/smart-repository-protocol](https://github.com/DevSmartSrp/smart-repository-protocol)).
> It is not affiliated with or endorsed by T3 Tools, Inc., it does not use
> T3 Code branding beyond truthful plain-text attribution, and it changes
> **no source code**: it only adds a `.srp/` knowledge layer and this file.
> T3 Code source remains under its MIT license; the SRP material added here
> follows the SRP licenses (specification/documentation CC BY 4.0,
> schemas/validator Apache-2.0, authorship credit required).

## The question

T3 Code is the control plane for coding agents: it runs Claude Code, Codex
and other agents on your machine, with desktop/web/mobile clients, a
worktree per thread, checkpoints, permission modes and MCP access for
outside agents. It already governs _execution_ remarkably well — scoped
sessions where delegation only narrows, per-RPC authorization, honest
provider capabilities, retained events that must stay decodable across
upgrades.

What no repository declares today, in machine-readable form, is the other
half: **what this repository promised, to whom, what is still unknown, and
what requires human approval before it changes.** That knowledge lives in
prose (`AGENTS.md`), chat history and maintainers' heads. An agent reads
the code and guesses the rest.

SRP is a protocol for that layer: every repository also becomes a
structured knowledge unit — canonical identity, declared contracts with
consumers, knowledge with provenance and confidence, formal unknowns with
an owner and a resolution condition, and System Changes that declare
impact before a break reaches production. Three principles: _discovering
is not authorizing_, _one single truth_ (the owner declares, consumers
cite), and _prove before expanding_.

## What this fork adds

Only `.srp/` plus this file, built **from the public documentation alone**
(README, `CONTRIBUTING.md`, `docs/internals/01_architecture.md`,
`03_providers.md`, `04_environment-auth.md`, permission modes and outside
agents docs, read on 2026-12-28). No t3code code was executed to produce
it, and every record says so.

- `.srp/manifest.yaml` — one manifest, repository identity, capabilities,
  and build/test commands declared as explicit `unknown` (not verified,
  never invented).
- `.srp/identity/` — six components with stable identities: server,
  contracts, client-runtime, provider adapters, clients, outside agents.
- `.srp/contracts/` — four declared contracts with provider and consumers:
  the client↔server wire contract (`packages/contracts`), provider
  capabilities, retained events, and external MCP access. Compatibility is
  declared `unknown` in all four: from outside, nobody can honestly claim
  more, and the protocol makes that a formal unknown instead of a guess.
- `.srp/knowledge/` — five rules with provenance and confidence, e.g.
  "authentication does not authorize a method" and "declare only
  capabilities the provider actually supports" — SRP principles the T3
  codebase already practices, now citable by an agent before it edits.
- `.srp/agent-contract.yaml` — what an agent may read, propose and change
  without approval, what requires a human, and what is never allowed,
  mapped onto T3's own permission modes (Supervised / Auto-accept edits /
  Auto / Full access). Full access does not erase `requires_human_approval`:
  discovering is not authorizing.
- `.srp/changes/` — one **hypothetical** System Change (adding an optional
  field to a retained event), showing the declaration SRP requires —
  affected contracts, consumers, compatibility with persisted history,
  rollback — before the change, not after the break.
- `.srp/discovery.json` — how another agent or repository discovers this
  structure, with authorization explicitly required.

Identities use the provisional authority `srp.example.org`: they are local
to this study. Canonical identity is only born with a real authority — if
the project ever adopted SRP, the owners would mint identities under their
own authority and these would be replaced, never reused.

## Validation

Validated with the SRP reference validator (structural check of the
implemented subset — not an official conformance seal, and not proof of
real-world operation):

```text
$ srp validate .
"ok": true
19 files checked, 0 errors, 6 warnings
```

All six warnings are the explicit unknowns working as designed: two
unverified commands and four contracts whose compatibility an outsider
cannot claim. A protocol whose thesis is honest structured knowledge
should surface its own unknowns first.

## What this proves — and what it does not

It proves the SRP repository profile can describe a large, real,
fast-moving monorepo (24k+ commits at reading time) from its public
documentation, that the description validates mechanically, and that the
layer complements rather than duplicates what T3 Code already does: T3
governs execution, SRP governs repository knowledge.

It does **not** prove SRP in operation: no agent has yet worked this
repository under the protocol, no System Change has been communicated to
real consumers, and the overlay was inferred from docs, not declared by
the owners. SRP v0.1.0 is a foundational draft; its local/simulated base
is proven, real operation is not. This fork is one step of that proof,
done in public, with the scoreboard visible.

## Why a fork and not a pull request

The project's `CONTRIBUTING.md` is explicit: external PRs are for bug
fixes, feature and architecture proposals belong in Ideas discussions, and
forks under MIT with their own branding are welcome. This study respects
that boundary. If the maintainers ever want a native "repository contract
preflight" — the server reading a project's declared contracts and
unknowns when a thread opens — that is their call to make, with this fork
as evidence of what the layer would contain.

## Update: the generator engine is now coupled into the fork

This fork is a community contribution with a simple model: it is opt-in
(download it if you want it), it does not interfere with the original
service, and it works by SRP rules. Only after it is validated would we
ask the T3 creators for their approval/recognition, with proof in hand.

`packages/srp-engine` now ships the engine inside the repository, so
anyone who downloads the fork already has it:

- Evidence collector (read-only; never executes target-repo code):
  components, declared dependencies, agent docs, CI, commands, licenses,
  each fact with its source path.
- Generator: proposes a `.srp/` (manifest, identities, contract
  candidates with compatibility `unknown`, knowledge with provenance,
  formal unknowns, agent contract). The deterministic core works
  standalone; the AI already running inside the tool enriches the
  proposal under `packages/srp-engine/assets/srp-generator-instruction.md`,
  orchestrated by the server, with evidence + schema + validator +
  human approval as gates.
- Apply only on explicit human approval, idempotent, preserving human
  edits as conflicts, never reusing identities.
- Validator and preflight: structural validation with explicit unknowns
  as warnings; preflight warns when a diff touches a declared contract
  without a covering System Change. No `.srp/` means "no declaration",
  never implicit permission.

Focused tests cover generation on this fork itself, apply + validate on
a fixture repository, idempotency, human-edit conflicts, preflight
warn/quiet, and the no-declaration case.

## Update: the fork runs natively with the protocol

Not an MCP toolkit — the tool itself runs with SRP coupled into its own
flow, in the codebase's own idiom (Effect services, Schema contracts,
thin handlers, colocated tests):

- **Context injection**: when a thread runs in a repository, the server
  reads its `.srp/` (or detects absence as "no declaration") and carries
  contracts, formal unknowns and limits in the same runtime instructions
  every provider already receives (`buildRuntimeInstructions`, plus
  Codex's own additional-context entry). Full access does not erase
  `requires_human_approval`.
- **Native service**: `apps/server/src/srp/SrpService.ts` exposes
  project state, agent context, generate, apply (human-approval gate),
  validate and preflight as an Effect service; the wire shapes live in
  `packages/contracts/src/srp.ts`.
- **Diff preflight**: checkpoint diff results carry an optional
  `srpPreflight` — warnings with evidence when changed paths touch a
  declared contract without a covering System Change. The gate
  verdict is "blocked" until an approved System Change covers the
  touch: stop, record a formal unknown or propose the change, and get
  human approval. Absent without a declaration.
- **Demo**: `node packages/srp-engine/demo/demo.mjs` builds a sample
  repository, generates, applies with approval, validates and
  preflights, printing each step. Pass a path to run it on a real
  repository.

Still not proven: the project badge/panel UI across clients, the
generator thread flow end to end in a live client, and the comparative
proof (plain T3 vs T3+SRP on the same tasks). Inference is not owner
truth; compatibility stays `unknown` until owners confirm consumers.
No upstream approval is claimed.

## Update: project UI, proposal review and generator thread

- **Project panel (web/desktop)**: the thread details card gains an SRP
  block — badge and summary (declared with contract/unknown counts, or
  "no declaration"), "Generate SRP" / "Update SRP", a file-by-file
  reviewable proposal with its formal unknowns, and "Approve and apply"
  enabled only after the reviewer confirms the files were reviewed.
  The server holds the proposal (bounded, expiring, never reusable
  after apply); applying without approval writes nothing and does not
  consume the proposal. The outcome shows validation and the refreshed
  project state. "Discard proposal" is the reverse state.
- **Generator thread**: "Start generator thread" seeds a native thread
  composer with the generator prompt (evidence only, compatibility
  `unknown`, formal unknowns, never write `.srp/` without human
  approval). A person sends it; the internal provider does the work
  under the thread's permission mode.
- **Diff warnings**: checkpoint diff preflight warnings render as a
  banner in the diff panel, with evidence. Warning only.
- **Mobile and mobile-nitro**: a read-only SRP declaration section in
  the repository overview, from the same shared client logic and RPC.
  Generating/applying stays where files are reviewable (web/desktop).

Honest limits: no live-client visual verification yet, the generator
thread has not run against a real configured provider in this
environment, held proposals are in-memory (a server restart means
regenerating), mobile proposal review is not built, and non-English
locales are seeded, not translated. The comparative proof (plain T3
vs T3+SRP) is still the next evidence step, before any approach to the
upstream creators.

## Update: process foundations, native

Process discipline is now declared knowledge in the fork's own flow,
rewritten in SRP language (mechanisms studied from public agent
methodologies, no text copied, no dependency, no MCP):

- **Process gates in the agent context**: the `<srp>` block every
  provider receives says to consult declared contracts, formal
  unknowns and agent limits before acting, including before clarifying
  or exploring; discovering is not authorizing; no completion claim
  without fresh verification evidence stating what it covers and does
  not cover; an agent or subagent report is a claim, not evidence, the
  diff and the verification output are. Known rationalizations are
  named with the declared response to each ("too simple to consult the
  declaration", "I remember the contract", "tests should pass", "the
  subagent said it is done"). The gates sit before the contract list,
  so the 3,600-byte bound truncates records, never the gates.
- **Staged generator flow**: the embedded instruction and the
  generator thread prompt work intent, then design (human approval),
  then a plan with exact paths, affected contracts and verification
  per step, then execution, then verification evidence. Applying a
  proposal still requires explicit human approval; anything unproven
  stays a formal unknown.
- **Preflight severity**: each warning carries `severity` on the wire.
  `critical` is reserved for a contract declared breaking
  (compatibility `incompatible`) touched without an approved covering
  System Change; everything else is `warning`. Both render in the
  diff panel with evidence references and the required action.
  Severity is loudness; the gate verdict is what blocks. This gate
  replaced warning-only preflight after the 2026-12-29 comparative
  proof showed an agent reading past six warnings and renaming a
  contract field without declaring compatibility.

Honest limits: the gates are instructions in context and prompts, not
mechanical enforcement. There is no review UI recording severity
findings or completion evidence in this slice, no eval yet proving
models obey the gates, and no live-provider verification. The
comparative proof remains the next evidence step, and the upstream
creators are approached only after validation, with proof in hand.

## Update: remember, improve, scan, budget

The native loop now closes: plan, verify, remember, improve, each step
declared rather than implicit.

- **Remember**: a finished thread becomes a proposed session-summary
  knowledge record (task, decisions, evidence references, open
  unknowns) with provenance and confidence. It is a proposal; writing
  still requires explicit human approval through the same apply flow.
- **Improve**: a decision recorded in at least two approved session
  summaries becomes a proposed candidate rule with its sources and a
  formal unknown asking the owner to approve or reject. Repetition is
  a signal, not proof; candidates are never auto-applied.
- **Scan**: a deterministic scan of the files that instruct agents
  (agent docs, the agent contract, hook/config files) flags secrets in
  clear text, over-broad permissions, missing approval gates and
  injection-shaped instructions, with severity and path/line evidence.
  Findings are warnings in the SRP panel, never blocks, and secret
  values are never echoed.
- **Roles**: planner, reviewer and security are declared roles in the
  agent contract and context, with scopes; discovering a role is not
  authorization to act in it.
- **Context budget**: the injected `<srp>` block reports its own byte
  budget per section, gates first, and declares truncation in the
  block itself. Token economy is visible, never silent.

Honest limits: summaries and candidates are engine functions and
service methods, not yet a panel flow; the scan is pattern-based and
will miss novel phrasings; candidate rules measure repetition of
recorded decisions, not correctness; no live-client visual
verification or real-provider run yet.
