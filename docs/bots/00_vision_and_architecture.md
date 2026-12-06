# Vision and architecture

`t3bots` is LieuGroup's personal superapp layer on top of T3 Code: a local-first operating system
for working with AI agents across both engineering and non-engineering work.

Cloud-VM bot products (such as Grok Bot) own sandboxed, always-on SaaS automation, but they lock
work into one vendor's model pool and stay blind to local hardware, desktop apps, and private data.
`t3bots` intentionally avoids duplicating that lane. Its advantage is sitting directly on the
user's execution plane—local machines, linked SSH/Tailscale peers, Git worktrees, real browsers,
iOS/Android devices, desktop MCP servers, and bring-your-own subscriptions across multiple ACP
engines—while owning the Web, Desktop, and Mobile UI.

## Three-layer ownership

Keep these boundaries strict so upstream T3 Code stays easy to merge:

1. **Upstream T3 Code (`apps/*`, `packages/provider-*`, `packages/client-runtime`).** Owns the
   multi-surface app shell, `OrchestrationV2`, worktrees, preview browser, device control,
   scheduled tasks/webhooks, peer links, and upstream provider/ACP adapters.
2. **Fork Bot Platform (`packages/bot-*`, `apps/server/src/botPlatform`, `botPlatform` contracts).**
   Owns bot identity, continuous sessions, platform memory and playbooks, the lazy `/bot/mcp`
   gateway, OAuth/static credentials, ambient workspace awareness, and the superapp UX (Living
   Cockpits, Decision Cards, closed-loop triggers). Touches upstream only at thin, marked
   `LILBOT-HOOK` call sites; see [BOT_FORK_GUIDE.md](../BOT_FORK_GUIDE.md).
3. **Standalone custom harness (separate repo, optional).** Any custom operator runtime lives
   outside this repository as a standard local ACP agent rather than a fork-maintained provider
   driver. See [01 · Custom ACP harness](./01_custom_harness.md).

## Shipped foundation

The platform already establishes the core invariants that later superapp layers build on:

- **Engines are execution only.** Isolation, prompt assembly, and MCP scoping live in
  [BotPlatformShared.ts](../../packages/bot-core/src/server/BotPlatformShared.ts) and
  [ProviderSessionManager.ts](../../apps/server/src/orchestration-v2/ProviderSessionManager.ts).
  Active engines are Claude Code, Antigravity (ACP), and Pi; switching engines preserves bot
  identity, memory, and service access.
- **Three-layer session model.** A durable bot owns one continuous main conversation (rotated
  in-place with fresh-context dividers in
  [BotPlatformServer.ts](../../apps/server/src/botPlatform/BotPlatformServer.ts)), optional `side`
  sessions for isolated assignments, and hidden `review` sessions.
- **Platform-owned, cache-safe memory.** Curated facts live in SQLite + FTS5
  ([BotMemoryService.ts](../../packages/bot-core/src/memory/BotMemoryService.ts)) with prefix-safe
  turn-1 packets, turn deltas, and an asynchronous post-chat reviewer.
- **Lazy `/bot/mcp` gateway and in-chat auth.** Connected external services are discovered and
  called on demand ([BotSystemMcp.ts](../../packages/bot-core/src/mcp/BotSystemMcp.ts)) without
  busting prompt caches or leaking secrets into contracts, prompts, or client payloads. OAuth flows
  surface as stateful in-chat cards ([BotSignInCard.tsx](../../apps/web/src/components/bots/BotSignInCard.tsx)).
- **Ambient workspace awareness and T3 bridge.** Bots with app access receive compact
  `<t3_workspace>` delta snapshots and call scoped T3 Code tools via
  [BotT3AppBridge.ts](../../apps/server/src/botPlatform/BotT3AppBridge.ts) (`off` | `read` |
  `work`, plus opt-in browser and device toggles).
- **Self-analytics usage log.** Bot lifecycle, cockpit, decision, loop, and MCP tool events land in
  the `bot_usage_events` SQLite table plus a `<stateDir>/bot-usage-events.jsonl` NDJSON mirror
  (`0600`, scrubbed metadata only — no prompts, secrets, or raw tool arguments) via
  [BotUsageLogService.ts](../../packages/bot-core/src/telemetry/BotUsageLogService.ts). Query with
  `botPlatform.usage.list` / `botPlatform.usage.summary`, or analyze the JSONL directly with
  Python/DuckDB.

## Next architecture: Living Cockpit + Closed-Loop Conductor

Chat is effective for stating intent, but poor for inspecting live state, approving real-world side
effects, or running multi-week product loops. Evolution beyond v1 combines two complementary layers
into a single model:

### 1. Living Cockpit (front of glass)

Instead of burying reports, metrics, drafts, and job status in scrolling chat logs, each bot or
product owns a live interactive view rendered inside a dedicated **Cockpit** tab on Web and Mobile:

- Backed by a small platform-managed KV/state table (`bot_state`) and bot-authored view files inside
  the bot's workspace (`<workspace>/app/`).
- Rendered inside a sandboxed iframe/WebView with an air-gapped CSP and a narrow user-activated
  bridge back to `botPlatform` (`readState`, `sendPrompt`, `triggerRun`). Decision Cards and
  policy mutations stay strictly in trusted host chrome—never exposed over iframe `postMessage`.
- Chat stays alongside the Cockpit as the steering lane rather than the entire interface.

### 2. Closed-Loop Conductor (back of glass)

To support products that start high-touch and graduate into autonomous compounding
(`Observe data ↔ Decide experiment/feature ↔ Build & verify in local worktree ↔ Ship & measure`),
bots move from passive pull-only chat to event-driven ownership:

- **Triggers and worker callbacks.** Wire upstream
  [scheduled tasks and webhooks](../../packages/contracts/src/scheduledTask.ts) plus worker-thread
  completion/failure/approval milestones back into the owning bot session, lighting up the existing
  `unread` state ([BotRegistryService.ts](../../packages/bot-core/src/registry/BotRegistryService.ts))
  and mobile notifications only when human input or review matters.
- **Decision and Approval Cards.** Generalize the `BotSignInCard` pattern into structured action
  cards (`bot_decisions`) with evidence, proposed action, risk level, and one-tap responses
  (`Approve`, `Tweak`, `Reject`, `Approve & auto-allow this class`). External side-effect tools
  default to draft-then-approve because non-code actions have no `git revert`.
- **Autonomy Ladder.** Each bot or product tracks an explicit operating posture rather than
  all-or-nothing automation:
  - **Co-Build (Prototype / Week 0–1):** High founder involvement; agents build fast and confirm
    structural choices.
  - **Co-Pilot (Post-launch / Weeks 1–4):** Agents run recurring analysis and propose ranked
    experiments or fixes as Decision Cards; the founder approves direction in minutes per day.
  - **Autopilot (Week 5+):** Approved classes of changes run end-to-end inside guardrails
    (cadence/spend caps, mandatory test + browser/device verification, protected domains such as
    billing/auth, automatic rollback/alert on metric regression).
- **Playbooks alongside facts.** Keep `bot_memory_facts` short and curated for preferences and
  context; store durable SOPs, decision guardrails, and product briefs as structured workspace docs
  or playbooks so repeated loops stay consistent.
- **Role-based routing.** Separate routine observation/triage from heavy implementation so each
  phase uses the cheapest model and strongest harness suited to the step without vendor lock-in.
