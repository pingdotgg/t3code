import type { BotDecision, BotDecisionId, BotId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { anchorBotDecisionsToRows, type BotTimelineAnchorRow } from "./botInlineDecisions.logic";

const makeDecision = (overrides: Partial<BotDecision>): BotDecision => ({
  id: "dec-1" as BotDecisionId,
  botId: "bot-1" as BotId,
  threadId: null,
  actionClass: "mcp:billing:create_ad_campaign",
  actionKind: "mcp_tool",
  title: "Spend $50 on Meta Ads",
  summary: "Test campaign",
  evidence: [],
  proposedActionJson: "{}",
  risk: "high",
  state: "pending",
  resolutionNote: null,
  createdAt: "2026-12-07T08:14:05.000Z",
  expiresAt: null,
  resolvedAt: null,
  ...overrides,
});

const makeUserRow = (id: string, createdAt: string): BotTimelineAnchorRow => ({
  id,
  kind: "message",
  createdAt,
  message: { role: "user" },
});

const makeAssistantRow = (id: string, createdAt: string): BotTimelineAnchorRow => ({
  id,
  kind: "message",
  createdAt,
  message: { role: "assistant" },
});

describe("anchorBotDecisionsToRows", () => {
  it("anchors an earlier turn's approval card to that turn instead of sticking to a later turn", () => {
    const rows: BotTimelineAnchorRow[] = [
      makeUserRow("u1", "2026-12-07T08:14:00.000Z"),
      makeAssistantRow("a1", "2026-12-07T08:14:12.000Z"),
      makeUserRow("u2", "2026-12-07T08:16:00.000Z"),
      makeAssistantRow("a2", "2026-12-07T08:16:15.000Z"),
    ];
    const metaAdsDecision = makeDecision({
      id: "dec-meta" as BotDecisionId,
      createdAt: "2026-12-07T08:14:05.000Z",
    });

    const result = anchorBotDecisionsToRows({
      rows,
      decisions: [metaAdsDecision],
      nowMs: Date.parse("2026-12-07T08:17:00.000Z"),
    });

    expect(result.byRowId.get("a1")?.map((d) => d.id)).toEqual(["dec-meta"]);
    expect(result.byRowId.get("a2")).toBeUndefined();
    expect(result.unanchored).toEqual([]);
  });

  it("ignores trailing working/thinking rows when picking a turn's anchor", () => {
    const rows: BotTimelineAnchorRow[] = [
      makeUserRow("u1", "2026-12-07T08:14:00.000Z"),
      makeAssistantRow("a1", "2026-12-07T08:14:12.000Z"),
      makeUserRow("u2", "2026-12-07T08:16:00.000Z"),
      { id: "work-2", kind: "working", createdAt: "2026-12-07T08:16:01.000Z" },
    ];
    const decision = makeDecision({
      id: "dec-turn2" as BotDecisionId,
      createdAt: "2026-12-07T08:16:02.000Z",
    });

    const result = anchorBotDecisionsToRows({
      rows,
      decisions: [decision],
      nowMs: Date.parse("2026-12-07T08:17:00.000Z"),
    });

    expect(result.byRowId.get("u2")?.map((d) => d.id)).toEqual(["dec-turn2"]);
    expect(result.byRowId.get("work-2")).toBeUndefined();
  });

  it("keeps settled receipts inline within the visible window and omits ancient settled history", () => {
    const rows: BotTimelineAnchorRow[] = [
      makeUserRow("u1", "2026-12-07T08:14:00.000Z"),
      makeAssistantRow("a1", "2026-12-07T08:14:12.000Z"),
    ];
    const recentSettled = makeDecision({
      id: "dec-settled" as BotDecisionId,
      state: "approved",
      createdAt: "2026-12-07T08:14:08.000Z",
      resolvedAt: "2026-12-07T08:15:00.000Z",
    });
    const oldSettled = makeDecision({
      id: "dec-old-settled" as BotDecisionId,
      state: "rejected",
      createdAt: "2026-12-06T01:00:00.000Z",
      resolvedAt: "2026-12-06T01:05:00.000Z",
    });
    const oldPending = makeDecision({
      id: "dec-old-pending" as BotDecisionId,
      state: "pending",
      createdAt: "2026-12-06T01:00:00.000Z",
    });

    const result = anchorBotDecisionsToRows({
      rows,
      decisions: [recentSettled, oldSettled, oldPending],
      nowMs: Date.parse("2026-12-07T08:17:00.000Z"),
    });

    expect(result.byRowId.get("a1")?.map((d) => d.id)).toEqual(["dec-settled"]);
    expect(result.unanchored.map((d) => d.id)).toEqual(["dec-old-pending"]);
  });

  it("anchors inside the assistant message row instead of after assistant-meta", () => {
    const rows: BotTimelineAnchorRow[] = [
      makeUserRow("u1", "2026-12-07T08:14:00.000Z"),
      makeAssistantRow("a1", "2026-12-07T08:14:12.000Z"),
      { id: "meta-1", kind: "assistant-meta", createdAt: "2026-12-07T08:14:12.000Z" },
      makeUserRow("u2", "2026-12-07T08:16:00.000Z"),
    ];
    const decision = makeDecision({
      id: "dec-in-reply" as BotDecisionId,
      createdAt: "2026-12-07T08:14:05.000Z",
    });

    const result = anchorBotDecisionsToRows({
      rows,
      decisions: [decision],
      nowMs: Date.parse("2026-12-07T08:17:00.000Z"),
    });

    expect(result.byRowId.get("a1")?.map((d) => d.id)).toEqual(["dec-in-reply"]);
    expect(result.byRowId.get("meta-1")).toBeUndefined();
  });

  it("places pending decisions in unanchored when the timeline has no rows yet", () => {
    const decision = makeDecision({ id: "dec-empty" as BotDecisionId });
    const result = anchorBotDecisionsToRows({
      rows: [],
      decisions: [decision],
      nowMs: Date.parse("2026-12-07T08:17:00.000Z"),
    });

    expect(result.byRowId.size).toBe(0);
    expect(result.unanchored.map((d) => d.id)).toEqual(["dec-empty"]);
  });
});
