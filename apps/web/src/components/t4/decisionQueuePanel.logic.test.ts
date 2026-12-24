import { type DecisionItem, DecisionItemId } from "@t3tools/contracts/decisionQueue";
import { describe, expect, it } from "vite-plus/test";

import {
  ALL_FILTER_VALUE,
  collectDistinctAgents,
  collectDistinctCompanies,
  filterDecisions,
  groupDecisions,
  isOwnerReviewHeldReply,
  PERSONAL_COMPANY_KEY,
} from "./decisionQueuePanel.logic";

const SAMPLE_DECISIONS: ReadonlyArray<DecisionItem> = [
  {
    id: DecisionItemId.make("dec-reply-1"),
    kind: "agent-reply-review",
    status: "pending",
    companyId: "acme",
    actorAgent: "muse-bot",
    sourceThreadId: null,
    targetKind: "agent-reply",
    targetId: "muse-bot",
    targetLabel: "Muse External Reply",
    summary: "Reply to enterprise prospect",
    proposedAction: "Send external reply",
    payloadPreview: "Draft response preview",
    payloadHash: "a".repeat(64),
    privateContent: "Owner-only draft: offer 20% discount",
    decisionNote: null,
    decidedBy: null,
    createdAt: "2026-12-12T10:00:00.000Z",
    decidedAt: null,
    executedAt: null,
  },
  {
    id: DecisionItemId.make("dec-web-2"),
    kind: "website-action",
    status: "pending",
    companyId: null,
    actorAgent: "claude-ops",
    sourceThreadId: null,
    targetKind: "website",
    targetId: "billing.example.com",
    targetLabel: "Billing Portal",
    summary: "Submit renewal form",
    proposedAction: "Click Confirm Renewal",
    payloadPreview: "plan=annual total=$240",
    payloadHash: "b".repeat(64),
    decisionNote: null,
    decidedBy: null,
    createdAt: "2026-12-12T09:30:00.000Z",
    decidedAt: null,
    executedAt: null,
  },
  {
    id: DecisionItemId.make("dec-exec-3"),
    kind: "release-approval",
    status: "executed",
    companyId: "acme",
    actorAgent: "release-bot",
    sourceThreadId: null,
    targetKind: "release",
    targetId: "v2.0.0",
    targetLabel: "Production v2.0.0",
    summary: "Deploy v2.0.0",
    proposedAction: "Promote release",
    payloadPreview: "tag=v2.0.0",
    payloadHash: "c".repeat(64),
    decisionNote: "Approved for launch",
    decidedBy: "owner",
    createdAt: "2026-12-12T08:00:00.000Z",
    decidedAt: "2026-12-12T08:05:00.000Z",
    executedAt: "2026-12-12T08:06:00.000Z",
  },
];

describe("decisionQueuePanel logic", () => {
  it("filters pending decisions by company, kind, and agent", () => {
    const pendingOnly = filterDecisions(SAMPLE_DECISIONS, {
      companyKey: ALL_FILTER_VALUE,
      kind: ALL_FILTER_VALUE,
      actorAgent: ALL_FILTER_VALUE,
      includeResolved: false,
    });
    expect(pendingOnly.map((item) => item.id)).toEqual(["dec-reply-1", "dec-web-2"]);

    const personalOnly = filterDecisions(SAMPLE_DECISIONS, {
      companyKey: PERSONAL_COMPANY_KEY,
      kind: ALL_FILTER_VALUE,
      actorAgent: ALL_FILTER_VALUE,
      includeResolved: false,
    });
    expect(personalOnly.map((item) => item.id)).toEqual(["dec-web-2"]);

    const byAgent = filterDecisions(SAMPLE_DECISIONS, {
      companyKey: ALL_FILTER_VALUE,
      kind: "agent-reply-review",
      actorAgent: "muse-bot",
      includeResolved: false,
    });
    expect(byAgent.map((item) => item.id)).toEqual(["dec-reply-1"]);

    const withResolved = filterDecisions(SAMPLE_DECISIONS, {
      companyKey: ALL_FILTER_VALUE,
      kind: ALL_FILTER_VALUE,
      actorAgent: ALL_FILTER_VALUE,
      includeResolved: true,
    });
    expect(withResolved.map((item) => item.id)).toEqual(["dec-reply-1", "dec-web-2", "dec-exec-3"]);
  });

  it("groups decisions by company, kind, and agent", () => {
    const pending = SAMPLE_DECISIONS.slice(0, 2);

    const byCompany = groupDecisions(pending, "company", { acme: "Acme Corp" });
    expect(byCompany.map((group) => group.label)).toEqual(["Acme Corp", "Personal"]);

    const byKind = groupDecisions(pending, "kind");
    expect(byKind.map((group) => group.label)).toEqual(["Agent reply review", "Website action"]);

    const byAgent = groupDecisions(pending, "agent");
    expect(byAgent.map((group) => group.label)).toEqual(["claude-ops", "muse-bot"]);
  });

  it("collects distinct companies, agents, and identifies owner-review held replies", () => {
    expect(collectDistinctCompanies(SAMPLE_DECISIONS, { acme: "Acme Corp" })).toEqual([
      { key: "acme", label: "Acme Corp" },
      { key: PERSONAL_COMPANY_KEY, label: "Personal" },
    ]);
    expect(collectDistinctAgents(SAMPLE_DECISIONS)).toEqual([
      "claude-ops",
      "muse-bot",
      "release-bot",
    ]);
    expect(isOwnerReviewHeldReply(SAMPLE_DECISIONS[0]!)).toBe(true);
    expect(isOwnerReviewHeldReply(SAMPLE_DECISIONS[1]!)).toBe(false);
  });
});
