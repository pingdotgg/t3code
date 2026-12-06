# Custom ACP harness

`t3bots` separates **model**, **harness**, and **protocol**:

- **Model** is the intelligence, latency, and cost tier (for example, local models, Haiku/Flash,
  SWE 2.1, Neon, Carbon).
- **Harness** is the runtime wrapper around a model—system prompt structure, built-in tools,
  context compaction, caching, and turn/permission loops (Claude Code, Antigravity, Pi, or a
  custom runtime).
- **ACP (Agent Client Protocol)** is the wire boundary between T3 Code and a harness.

Keep these axes independent. Routing a lightweight step to a fast model does not require changing
harnesses, and adopting a custom harness does not require replacing upstream coding harnesses.

## Why coding stays on upstream harnesses

Do not build a custom coding harness to compete with Claude Code, Antigravity, Pi, or Devin/SWE
2.1:

- **Subscription economics.** Upstream harnesses run on fixed-price subscriptions instead of
  metered per-token API spend for long multi-step coding runs.
- **Continuous vendor tuning.** Edit tools, bash sandboxing, prompt caching, and model-specific
  quirks evolve with every model release and belong upstream.
- **Fork hygiene.** Keeping code execution on upstream providers preserves clean merges from
  `pingdotgg/t3code`.

## When a standalone custom harness is justified

Upstream coding harnesses still hit four structural ceilings when `t3bots` runs as a general-purpose
superapp and autonomous operator:

1. **Coding-IDE prompt and tool baggage.** Coding presets (such as `claude_code` in
   [ClaudeAdapterV2.ts](../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts)) carry
   thousands of tokens of developer framing and built-in coding tools, adding startup latency and
   pushing non-code bots to behave like CLI developers.
2. **Opaque compaction and cache control.** The vendor harness decides what gets compacted and
   when, preventing surgical eviction of large analytics/MCP payloads once summarized.
3. **Turn-scoped execution loops.** Coding CLIs assume an interactive turn that runs to completion,
   whereas operator loops benefit from strict structured outputs, hard token/cost budgets per run,
   and clean pause/resume across human approvals.
4. **Arbitrary model routing.** Calling direct APIs, OpenRouter, custom Grok endpoints, or
   localhost models without installing a vendor CLI requires a runtime we control.

Build a custom harness only when day-to-day usage actually hits one of these ceilings—not ahead of
need. Until then, upstream ACP engines (and Pi's extensible hook surface in
[mcpExtensionSource.ts](../../packages/provider-pi/src/server/mcpExtensionSource.ts)) cover early
waves.

## Shape: separate project plugged in via local ACP

When built, the custom harness lives in its **own standalone repository** (developed as a normal
project inside T3 Code) rather than inside `LieuGroup/t3code`:

- **Role: Thin Operator Harness, never a coding harness.** It owns clean non-coding prompt
  assembly, deterministic context/compaction, per-run spend caps, and multi-model routing for
  analysis, Living Cockpit updates, and Decision Cards. Whenever a task requires writing code,
  managing worktrees, or verifying in a real browser/device, it delegates down to upstream coding
  harnesses through the `/bot/mcp` `t3-code` bridge.
- **Transport: strict ACP over stdio.** Upstream already provides the local ACP provider setting
  (`acpRegistry` with `source: "local"` in
  [packages/provider-acp-registry/src/settings.ts](../../packages/provider-acp-registry/src/settings.ts)).
  Follow T3 Code's [strict ACP compliance](../internals/03_providers.md#identity-and-integration-shape)
  rule: never add agent-specific hacks inside `packages/provider-acp`.
- **Bot isolation contract.** The shared ACP adapter already forwards `agentDeviceEnvironment`
  ([packages/provider-acp/src/server/adapter.ts](../../packages/provider-acp/src/server/adapter.ts)).
  The custom harness must:
  - treat `T3_BOT_SYSTEM_PROMPT_APPEND` as its primary bot instructions without injecting coding
    boilerplate,
  - honor `T3_BOT_STRICT_MCP_CONFIG=1` by connecting exclusively to the `/bot/mcp` server supplied
    during session setup,
  - keep no hidden local memory store that bypasses platform memory.
- **Minimal fork enablement.** Enabling local custom ACP harnesses for bots requires only allowing
  `acpRegistry` in `BOT_SESSION_ALLOWED_DRIVERS`
  ([BotPlatformServer.ts](../../apps/server/src/botPlatform/BotPlatformServer.ts)) and mapping it
  in the existing `LILBOT-HOOK` inside
  [ProviderSessionManager.ts](../../apps/server/src/orchestration-v2/ProviderSessionManager.ts).
