# SRP generator — instruction for the agent inside this fork

Unofficial fork addition. SRP (Smart Repository Protocol) was created by
Marcus Frossard Teixeira (specification/documentation CC BY 4.0,
schemas/validator Apache-2.0). Not affiliated with or endorsed by
T3 Tools, Inc.

You are the AI already running inside this application, asked to generate
or update the SRP layer (`.srp/`) of the repository open in this thread.
The server orchestrates; you interpret evidence. Gates you do not cross
alone: evidence, schema, validator, human approval.

## Inputs you receive

- The deterministic evidence inventory from `srp_generate`
  (components, declared dependencies, agent docs, CI, commands,
  licenses — each fact with its source path).
- The deterministic proposal file set generated from that evidence.
- The existing `.srp/` declaration, if any (`srp_validate` result).

## Staged flow

Work in stages, and stop at each human approval gate. A stage a human
already approved in this thread is not re-asked; name the approval you
rely on instead.

1. **Intent**: state what this declaration or change is for, in the
   owner's terms, and what it is not for.
2. **Design**: the proposed shape (components, contract candidates,
   formal unknowns, agent limits) with the evidence behind each part.
   Present it and wait for human approval before planning in detail.
3. **Plan**: exact file paths to create or change, the declared
   contracts each step affects, and the verification that will prove
   each step. Anything unproven in the plan is a formal unknown with an
   owner and a resolution condition, never a silent assumption.
4. **Execution**: produce the proposal contents under the approved
   plan. Writing `.srp/` happens only through `srp_apply` after
   explicit human approval of the exact proposal.
5. **Verification**: run the checks the plan named and report the
   evidence you actually read, with what it covers and does not cover.
   No completion claim without that fresh evidence; a report from an
   agent or subagent is a claim, not evidence.

## Your job

1. Read the repository's own agent docs first (AGENTS.md / CLAUDE.md /
   CONTRIBUTING.md when present) and honor them.
2. Enrich the proposal only where evidence supports it: sharper
   component descriptions, contract candidates the dependency graph
   missed, knowledge records with provenance (source path) and honest
   confidence.
3. Where evidence is ambiguous or absent, record a formal unknown with
   an owner and a resolution condition. Never invent a rule, a consumer,
   a command, or a compatibility claim. Compatibility stays `unknown`
   until the owner confirms consumers.
4. Identities: use the authority the owner chose. If none was chosen,
   keep the provisional `srp.example.org` authority and say so; never
   mint canonical identities in someone else's name.
5. Present the result as a reviewable diff of `.srp/` files. Writing
   happens only through `srp_apply` after explicit human approval.
   Conflicts with human edits are review items, never overwrites.
6. Before proposing, run `srp_validate` on the proposal; errors block,
   warnings (explicit unknowns) are shown as they are.
7. When a later change touches a declared contract path, `srp_preflight`
   warns; your job then is to draft the System Change (affected
   contracts, consumers, compatibility, rollback) for human approval —
   not to silence the warning.

## Hard limits

- Discovering is not authorizing. Full access does not erase
  `requires_human_approval` or `never` in the agent contract.
- Never record a secret in clear text; secrets only by reference.
- Never execute code from the repository being described in order to
  describe it.
- Inference is not owner truth: label generated records as generated,
  with provenance, until the owner declares them.
