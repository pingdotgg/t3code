import {
  BotDecisionId,
  BotId,
  BotStateKey,
  ThreadId,
  type BotCockpitAppSnapshot,
  type BotDecision,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCockpitStateMessage,
  COCKPIT_BRIDGE_MAX_ID_CHARS,
  COCKPIT_BRIDGE_MAX_PAYLOAD_BYTES,
  COCKPIT_BRIDGE_MAX_PROMPT_CHARS,
  injectCockpitCsp,
  parseCockpitBridgeMessage,
} from "./botCockpitBridge";

const makeSnapshot = (overrides: Partial<BotCockpitAppSnapshot> = {}): BotCockpitAppSnapshot => ({
  botId: BotId.make("bot-1"),
  hasApp: true,
  entryHtml: "<!doctype html><html><body>Cockpit</body></html>",
  versionHash: "a1b2c3d4",
  updatedAt: "2026-12-06T08:00:00.000Z",
  assets: [],
  state: [
    {
      botId: BotId.make("bot-1"),
      key: BotStateKey.make("metrics.mrr"),
      valueJson: '{"usd":4200,"delta":120}',
      updatedBy: "bot",
      updatedAt: "2026-12-06T08:00:00.000Z",
    },
    {
      botId: BotId.make("bot-1"),
      key: BotStateKey.make("status.note"),
      valueJson: '"healthy"',
      updatedBy: "system",
      updatedAt: "2026-12-06T08:00:00.000Z",
    },
  ],
  ...overrides,
});

const makeDecision = (overrides: Partial<BotDecision> = {}): BotDecision => ({
  id: BotDecisionId.make("dec-1"),
  botId: BotId.make("bot-1"),
  threadId: ThreadId.make("thread-secret-internal"),
  actionClass: "github.merge_pr",
  actionKind: "merge_pr",
  title: "Merge onboarding fix PR #42",
  summary: "All CI checks passed and preview matches spec.",
  evidence: ["CI green on commit abc123", "Preview verified on mobile"],
  proposedActionJson: '{"prNumber":42,"strategy":"squash"}',
  risk: "low",
  state: "pending",
  resolutionNote: null,
  createdAt: "2026-12-06T07:55:00.000Z",
  expiresAt: null,
  resolvedAt: null,
  ...overrides,
});

describe("parseCockpitBridgeMessage", () => {
  it("parses valid host-bound messages", () => {
    expect(parseCockpitBridgeMessage({ type: "t3bot:ready" })).toEqual({
      type: "t3bot:ready",
    });

    expect(
      parseCockpitBridgeMessage({
        type: "t3bot:sendPrompt",
        prompt: "  Summarize today's funnel metrics  ",
      }),
    ).toEqual({
      type: "t3bot:sendPrompt",
      prompt: "Summarize today's funnel metrics",
    });

    expect(parseCockpitBridgeMessage({ type: "t3bot:triggerRun" })).toEqual({
      type: "t3bot:triggerRun",
    });

    expect(
      parseCockpitBridgeMessage({
        type: "t3bot:triggerRun",
        triggerId: " trig-daily ",
      }),
    ).toEqual({
      type: "t3bot:triggerRun",
      triggerId: "trig-daily",
    });
  });

  it("rejects decision-resolution and policy-mutation messages from untrusted cockpit iframes", () => {
    expect(
      parseCockpitBridgeMessage({
        type: "t3bot:resolveDecision",
        decisionId: "dec-1",
        resolution: "approve_auto",
      }),
    ).toBeNull();

    expect(
      parseCockpitBridgeMessage({
        type: "t3bot:resolveDecision",
        decisionId: "dec-1",
        resolution: "approve",
      }),
    ).toBeNull();
  });

  it("rejects malformed, non-plain, unknown, and extra-property messages", () => {
    expect(parseCockpitBridgeMessage(null)).toBeNull();
    expect(parseCockpitBridgeMessage(undefined)).toBeNull();
    expect(parseCockpitBridgeMessage("t3bot:ready")).toBeNull();
    expect(parseCockpitBridgeMessage(["t3bot:ready"])).toBeNull();
    expect(parseCockpitBridgeMessage(new Date(0))).toBeNull();
    expect(parseCockpitBridgeMessage({ type: "t3bot:unknown" })).toBeNull();
    expect(parseCockpitBridgeMessage({ type: "t3bot:ready", token: "secret" })).toBeNull();
    expect(
      parseCockpitBridgeMessage({ type: "t3bot:sendPrompt", prompt: "hi", extra: 1 }),
    ).toBeNull();
    expect(parseCockpitBridgeMessage({ type: "t3bot:sendPrompt", prompt: "   " })).toBeNull();
    expect(parseCockpitBridgeMessage({ type: "t3bot:sendPrompt", prompt: 42 })).toBeNull();
    expect(parseCockpitBridgeMessage({ type: "t3bot:triggerRun", triggerId: "" })).toBeNull();
    expect(parseCockpitBridgeMessage({ type: "t3bot:triggerRun", triggerId: 123 })).toBeNull();
  });

  it("rejects oversized prompts, ids, and multi-byte payloads", () => {
    expect(
      parseCockpitBridgeMessage({
        type: "t3bot:sendPrompt",
        prompt: "a".repeat(COCKPIT_BRIDGE_MAX_PROMPT_CHARS + 1),
      }),
    ).toBeNull();

    // 3-byte BMP char stays under the UTF-16 char limit while exceeding the 16 KiB UTF-8 byte cap.
    const multiBytePrompt = "漢".repeat(Math.ceil(COCKPIT_BRIDGE_MAX_PAYLOAD_BYTES / 3) + 1);
    expect(multiBytePrompt.length).toBeLessThanOrEqual(COCKPIT_BRIDGE_MAX_PROMPT_CHARS);
    expect(
      parseCockpitBridgeMessage({
        type: "t3bot:sendPrompt",
        prompt: multiBytePrompt,
      }),
    ).toBeNull();

    expect(
      parseCockpitBridgeMessage({
        type: "t3bot:triggerRun",
        triggerId: "t".repeat(COCKPIT_BRIDGE_MAX_ID_CHARS + 1),
      }),
    ).toBeNull();
  });
});

describe("injectCockpitCsp", () => {
  it("prepends an air-gapped CSP after doctype and strips BOM", () => {
    const wrapped = injectCockpitCsp("\uFEFF<!doctype html><html><script>1</script></html>");
    expect(wrapped.startsWith('<!doctype html>\n<meta http-equiv="Content-Security-Policy"')).toBe(
      true,
    );
    expect(wrapped).toContain("connect-src 'none'");
    expect(wrapped).toContain("base-uri 'none'");
    expect(wrapped.indexOf("Content-Security-Policy")).toBeLessThan(wrapped.indexOf("<script>"));
  });

  it("prepends CSP even when doctype is omitted", () => {
    const wrapped = injectCockpitCsp("<div>Hi</div>");
    expect(wrapped.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(wrapped).toContain("<div>Hi</div>");
  });
});

describe("buildCockpitStateMessage", () => {
  it("serializes parsed state entries and bot-scoped decisions without execution thread ids", () => {
    const ownDecision = makeDecision();
    const otherBotDecision = makeDecision({
      id: BotDecisionId.make("dec-other"),
      botId: BotId.make("bot-2"),
      title: "Should not leak",
    });

    const message = buildCockpitStateMessage(makeSnapshot(), [ownDecision, otherBotDecision]);

    expect(message).toEqual({
      type: "t3bot:state",
      botId: BotId.make("bot-1"),
      versionHash: "a1b2c3d4",
      state: {
        "metrics.mrr": { usd: 4200, delta: 120 },
        "status.note": "healthy",
      },
      decisions: [
        {
          id: BotDecisionId.make("dec-1"),
          actionClass: "github.merge_pr",
          actionKind: "merge_pr",
          title: "Merge onboarding fix PR #42",
          summary: "All CI checks passed and preview matches spec.",
          evidence: ["CI green on commit abc123", "Preview verified on mobile"],
          proposedAction: { prNumber: 42, strategy: "squash" },
          proposedActionJson: '{"prNumber":42,"strategy":"squash"}',
          risk: "low",
          state: "pending",
          resolutionNote: null,
          createdAt: "2026-12-06T07:55:00.000Z",
          expiresAt: null,
          resolvedAt: null,
        },
      ],
    });
    expect("threadId" in (message.decisions[0] ?? {})).toBe(false);
  });

  it("falls back to raw strings when state or proposedAction JSON is invalid", () => {
    const snapshot = makeSnapshot({
      state: [
        {
          botId: BotId.make("bot-1"),
          key: BotStateKey.make("raw.value"),
          valueJson: "{not-valid-json",
          updatedBy: "bot",
          updatedAt: "2026-12-06T08:00:00.000Z",
        },
      ],
    });
    const decision = makeDecision({ proposedActionJson: "plain-text-action" });

    const message = buildCockpitStateMessage(snapshot, [decision]);

    expect(message.state["raw.value"]).toBe("{not-valid-json");
    expect(message.decisions[0]?.proposedAction).toBe("plain-text-action");
  });
});
