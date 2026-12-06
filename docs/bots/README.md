# LieuGroup Bot Platform (`t3bots`) docs

Fork-owned documentation for the Bot Platform built on `LieuGroup/t3code`. These docs stay outside
upstream `docs/internals/` so merges from `pingdotgg/t3code` never conflict on documentation.

Start with the [fork maintenance guide](../BOT_FORK_GUIDE.md) before changing code. Like upstream
[internal docs](../internals/01_architecture.md), pages here record durable boundaries,
decisions, and operating rules—not file catalogs, field lists, or PR logs.

## Reading order

- [00 · Vision and architecture](./00_vision_and_architecture.md) — product positioning, three-layer
  ownership, shipped foundation, and the Living Cockpit + Closed-Loop Conductor roadmap.
- [01 · Custom ACP harness](./01_custom_harness.md) — model vs. harness separation, when a
  standalone thin operator harness is justified, and the local ACP integration contract.
- [02 · Working rules and model routing](./02_working_rules_and_models.md) — repo rules,
  concurrency limits, provider/model selection (SWE 2.1, Pi localhost, Neon/Antigravity, Carbon
  advisor), and reasoning-effort policy.
- [Fork maintenance & CI guide](../BOT_FORK_GUIDE.md) — non-negotiable upstream-safety boundaries,
  `LILBOT-HOOK` discipline, merge procedure, and CI guardrails.
