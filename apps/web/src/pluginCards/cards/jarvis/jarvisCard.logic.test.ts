import { ThreadId, type JarvisCard, type PluginCard } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isLeadProposal,
  jarvisActionId,
  jarvisCardView,
  jarvisEffectKey,
  jarvisKindKey,
  jarvisOutcomeNeedsFollowUp,
  jarvisPrimaryKey,
  jarvisReceipt,
  suggestedOptionIndex,
  type JarvisLocalState,
  type JarvisProposalCard,
} from "./jarvisCard.logic";

const threadId = ThreadId.make("thread-jarvis");
const HASH_A = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const HASH_B = "60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752";

const idle: JarvisLocalState = { pending: null, heldCancel: false };

function proposal(card: Partial<JarvisCard> & Pick<JarvisCard, "id">): JarvisProposalCard {
  const full: JarvisCard = {
    threadId,
    kind: "retry-pipeline",
    title: "Retry pipeline 4567",
    source: "group/app",
    ask: "Retry failed pipeline 4567.",
    context: null,
    options: [],
    effectText: "glab ci retry 4567",
    effectHash: HASH_A,
    state: "proposed",
    reason: null,
    proposedAt: "2026-12-01T08:02:11.120Z",
    decidedAt: null,
    settledAt: null,
    expiresAt: null,
    outcome: null,
    ...card,
  };
  return {
    id: `jarvis.proposal:${full.id}`,
    threadId,
    kind: "jarvis.proposal",
    placement: { type: "time", at: full.proposedAt },
    updatedAt: full.proposedAt,
    actions:
      full.state === "proposed"
        ? [
            { id: `confirm:${full.effectHash}`, label: "Post reply", type: "command" },
            { id: `cancel:${full.effectHash}`, label: "Let it go", type: "command" },
          ]
        : [],
    data: { card: full },
  };
}

const retryPipeline = proposal({ id: "card-retry" });

const reviewReplySucceeded = proposal({
  id: "card-review",
  kind: "review-reply",
  title: "Reply to Dana on !46852",
  source: "group/project!46852",
  effectText: "Owners decide, per MOBILE-14426.",
  state: "succeeded",
  decidedAt: "2026-12-01T09:05:00.000Z",
  settledAt: "2026-12-01T09:05:40.000Z",
  outcome: {
    status: "succeeded",
    detail: null,
    receiptUrl: "https://gitlab.example.com/group/project/-/merge_requests/46852#note_1",
  },
});

const sessionReply = proposal({
  id: "card-session",
  kind: "reply",
  title: "Answer for remote config bundle",
  source: "example-mobile · remote config bundle",
  options: [
    { label: "Wait for next start", description: null, suggested: false },
    { label: "Retry on next foreground", description: null, suggested: true },
    { label: "Retry once, then wait", description: null, suggested: false },
  ],
  effectText: "Retry on next foreground",
});

function settled(
  state: "failed" | "ambiguous" | "refused" | "cancelled" | "stale" | "succeeded",
  detail: string | null,
  times: { decidedAt?: string | null; settledAt?: string | null } = {},
) {
  return proposal({
    id: `card-${state}`,
    state,
    decidedAt: times.decidedAt ?? null,
    settledAt: times.settledAt ?? null,
    outcome: { status: state, detail, receiptUrl: null },
  });
}

describe("jarvisActionId", () => {
  it("finds the actions by id prefix whatever their labels say", () => {
    expect(jarvisActionId(retryPipeline, "confirm")).toBe(`confirm:${HASH_A}`);
    expect(jarvisActionId(retryPipeline, "cancel")).toBe(`cancel:${HASH_A}`);
  });

  it("returns null once the card carries no actions", () => {
    expect(jarvisActionId(reviewReplySucceeded, "confirm")).toBeNull();
    expect(jarvisActionId(reviewReplySucceeded, "cancel")).toBeNull();
  });

  it("does not take an id that only contains the prefix later on", () => {
    const card = {
      ...retryPipeline,
      actions: [{ id: `reconfirm:${HASH_A}`, label: "Confirm", type: "command" as const }],
    };
    expect(jarvisActionId(card, "confirm")).toBeNull();
  });
});

describe("jarvisCardView", () => {
  it.each([
    ["nothing pending", idle, "decide"],
    ["a confirm pending", { pending: "confirm", heldCancel: false }, "queued"],
    ["a held cancel", { pending: null, heldCancel: true }, "receipt"],
    ["a cancel being sent", { pending: "cancel", heldCancel: false }, "receipt"],
  ] as const)("shows a proposed card with %s as %s", (_label, local, view) => {
    expect(jarvisCardView(retryPipeline, local)).toBe(view);
  });

  it("shows an executing card as sending, even with a confirm still pending", () => {
    const executing = proposal({ id: "card-exec", state: "executing" });
    expect(jarvisCardView(executing, idle)).toBe("sending");
    expect(jarvisCardView(executing, { pending: "confirm", heldCancel: false })).toBe("sending");
  });

  it.each(["succeeded", "failed", "ambiguous", "refused", "cancelled", "stale"] as const)(
    "folds a %s card to its receipt",
    (state) => {
      expect(jarvisCardView(settled(state, null), idle)).toBe("receipt");
      expect(jarvisCardView(settled(state, null), { pending: "confirm", heldCancel: false })).toBe(
        "receipt",
      );
    },
  );
});

describe("jarvisOutcomeNeedsFollowUp", () => {
  it.each([
    ["failed", true],
    ["ambiguous", true],
    ["succeeded", false],
    ["cancelled", false],
    ["stale", false],
    ["refused", false],
  ] as const)("for a %s card is %s", (state, expected) => {
    expect(jarvisOutcomeNeedsFollowUp(settled(state, null))).toBe(expected);
  });
});

describe("jarvisReceipt", () => {
  it("is null while the card still asks for a decision or is delivering", () => {
    expect(jarvisReceipt(retryPipeline, idle)).toBeNull();
    expect(jarvisReceipt(retryPipeline, { pending: "confirm", heldCancel: false })).toBeNull();
    expect(jarvisReceipt(proposal({ id: "x", state: "executing" }), idle)).toBeNull();
  });

  it("reads a succeeded review reply as posted to its source with a View thread link", () => {
    expect(jarvisReceipt(reviewReplySucceeded, idle)).toEqual({
      tone: "success",
      statusLabelKey: "posted",
      linkLabelKey: "view-thread",
      title: "Reply to Dana on !46852",
      source: "group/project!46852",
      url: "https://gitlab.example.com/group/project/-/merge_requests/46852#note_1",
      time: "2026-12-01T09:05:40.000Z",
      detail: null,
    });
  });

  it("reads any other succeeded kind as delivered with a View link when there is a url", () => {
    const delivered = proposal({
      id: "card-delivered",
      state: "succeeded",
      outcome: { status: "succeeded", detail: null, receiptUrl: "https://ci.example.com/4567" },
    });
    expect(jarvisReceipt(delivered, idle)).toMatchObject({
      tone: "success",
      statusLabelKey: "delivered",
      linkLabelKey: "view",
      url: "https://ci.example.com/4567",
    });
  });

  it("has no link when the outcome carries no receipt url", () => {
    const receipt = jarvisReceipt(settled("succeeded", null), idle);
    expect(receipt?.statusLabelKey).toBe("delivered");
    expect(receipt?.url).toBeNull();
    expect(receipt?.linkLabelKey).toBeNull();
  });

  it.each([
    ["https", "https://ci.example.com/4567"],
    ["http", "http://ci.example.com/4567"],
  ])("keeps a %s receipt url as the link", (_scheme, receiptUrl) => {
    const receipt = jarvisReceipt(
      proposal({
        id: "card-url",
        state: "succeeded",
        outcome: { status: "succeeded", detail: null, receiptUrl },
      }),
      idle,
    );
    expect(receipt?.url).toBe(receiptUrl);
    expect(receipt?.linkLabelKey).toBe("view");
  });

  it.each([
    ["a javascript url", "javascript:alert(1)"],
    ["a data url", "data:text/html,x"],
    ["an ftp url", "ftp://host.example.com/x"],
    ["a relative path", "/group/project/-/merge_requests/1"],
    ["an empty string", ""],
    ["a malformed string", "https://"],
    ["a url with a user and password", "https://alex:pw@host.example.com/x"],
    ["a url with only a user", "https://alex@host.example.com/x"],
  ])("drops %s so no link renders", (_name, receiptUrl) => {
    const receipt = jarvisReceipt(
      proposal({
        id: "card-url",
        state: "succeeded",
        outcome: { status: "succeeded", detail: null, receiptUrl },
      }),
      idle,
    );
    expect(receipt?.statusLabelKey).toBe("delivered");
    expect(receipt?.url).toBeNull();
    expect(receipt?.linkLabelKey).toBeNull();
  });

  it.each([
    ["failed", "destructive", "failed", "Exit status 1."],
    ["ambiguous", "warning", "unknown", "The request timed out."],
    ["refused", "warning", "refused", "The thread has a new note since I proposed this."],
    ["cancelled", "muted", "let-go", null],
    ["stale", "muted", "expired", "The session moved on."],
  ] as const)(
    "reads a %s card with tone %s as %s and keeps the detail",
    (state, tone, key, detail) => {
      expect(jarvisReceipt(settled(state, detail), idle)).toMatchObject({
        tone,
        statusLabelKey: key,
        detail,
        linkLabelKey: null,
      });
    },
  );

  it("reads a held cancel on a proposed card as let go", () => {
    expect(jarvisReceipt(sessionReply, { pending: null, heldCancel: true })).toMatchObject({
      tone: "muted",
      statusLabelKey: "let-go",
      title: "Answer for remote config bundle",
      url: null,
    });
  });

  it("times the receipt by settledAt, then decidedAt, then proposedAt", () => {
    expect(
      jarvisReceipt(
        settled("failed", null, {
          decidedAt: "2026-12-01T09:00:00.000Z",
          settledAt: "2026-12-01T09:01:00.000Z",
        }),
        idle,
      )?.time,
    ).toBe("2026-12-01T09:01:00.000Z");
    expect(
      jarvisReceipt(settled("failed", null, { decidedAt: "2026-12-01T09:00:00.000Z" }), idle)?.time,
    ).toBe("2026-12-01T09:00:00.000Z");
    expect(jarvisReceipt(settled("failed", null), idle)?.time).toBe("2026-12-01T08:02:11.120Z");
  });
});

describe("suggestedOptionIndex", () => {
  it("finds the suggested option wherever it sits", () => {
    expect(suggestedOptionIndex(sessionReply)).toBe(1);
  });

  it("is null without options or without a suggested one", () => {
    expect(suggestedOptionIndex(retryPipeline)).toBeNull();
    const none = proposal({
      id: "card-none",
      options: [{ label: "A", description: null, suggested: false }],
    });
    expect(suggestedOptionIndex(none)).toBeNull();
  });
});

describe("isLeadProposal", () => {
  const older = proposal({ id: "b-older", proposedAt: "2026-12-01T08:00:00.000Z" });
  const newer = proposal({
    id: "a-newer",
    proposedAt: "2026-12-01T09:00:00.000Z",
    effectHash: HASH_B,
  });

  it("leads with the oldest proposed card only", () => {
    const cards: PluginCard[] = [newer, older];
    expect(isLeadProposal(older, cards)).toBe(true);
    expect(isLeadProposal(newer, cards)).toBe(false);
  });

  it("compares instants, not strings, when precision differs", () => {
    const coarse = proposal({ id: "coarse", proposedAt: "2026-12-01T08:00:01Z" });
    const fine = proposal({ id: "fine", proposedAt: "2026-12-01T08:00:00.900Z" });
    expect(isLeadProposal(fine, [coarse, fine])).toBe(true);
    expect(isLeadProposal(coarse, [coarse, fine])).toBe(false);
  });

  it("breaks a tie on the time by card id", () => {
    const first = proposal({ id: "a", proposedAt: "2026-12-01T08:00:00.000Z" });
    const second = proposal({ id: "b", proposedAt: "2026-12-01T08:00:00.000Z" });
    expect(isLeadProposal(first, [second, first])).toBe(true);
    expect(isLeadProposal(second, [second, first])).toBe(false);
  });

  it("skips older cards that are no longer proposed", () => {
    const oldSettled = proposal({
      id: "old-settled",
      proposedAt: "2026-12-01T07:00:00.000Z",
      state: "succeeded",
    });
    expect(isLeadProposal(newer, [oldSettled, newer])).toBe(true);
  });

  it("never leads with a card that is no longer proposed", () => {
    const oldSettled = proposal({
      id: "old-settled",
      proposedAt: "2026-12-01T07:00:00.000Z",
      state: "executing",
    });
    expect(isLeadProposal(oldSettled, [oldSettled])).toBe(false);
  });

  it("leads when the thread snapshot has not arrived yet", () => {
    expect(isLeadProposal(newer, [])).toBe(true);
  });
});

describe("kind display", () => {
  it.each([
    ["review-reply", "review-reply", "post-reply", "your-reply"],
    ["reply", "reply", "send-answer", "what-runs"],
    ["continue", "continue", "confirm", "what-runs"],
    ["stop", "stop", "confirm", "what-runs"],
    ["jump", "jump", "confirm", "what-runs"],
    ["retry-pipeline", "retry-pipeline", "retry", "what-runs"],
    ["assign-reviewer", "fallback", "confirm", "what-runs"],
    ["", "fallback", "confirm", "what-runs"],
  ] as const)("labels kind %j", (kind, typeKey, primaryKey, effectKey) => {
    expect(jarvisKindKey(kind)).toBe(typeKey);
    expect(jarvisPrimaryKey(kind)).toBe(primaryKey);
    expect(jarvisEffectKey(kind)).toBe(effectKey);
  });
});
