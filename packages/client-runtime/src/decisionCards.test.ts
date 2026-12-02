import { describe, expect, it } from "vite-plus/test";

import {
  extractAssistantMessageDecisionCards,
  formatDecisionCardReply,
  resolveThreadDecisionCards,
  type DecisionCardThreadMessage,
} from "./decisionCards.ts";

const marker = (json: string) => `<!-- simplycode:decision ${json} -->`;
const closeMarker = (json: string) => `<!-- simplycode:decision-close ${json} -->`;
const cardJson = JSON.stringify({
  id: "c1",
  title: "Continue?",
  options: [
    { id: "approve", label: "Approve", reply: "Approve", tone: "positive" },
    { id: "deny", label: "Deny", reply: "Deny", tone: "destructive" },
  ],
});

describe("extractAssistantMessageDecisionCards", () => {
  it("returns strict identity cleanText when no markers exist", () => {
    const raw = "just a normal message\nwith lines\n";
    const out = extractAssistantMessageDecisionCards(raw);
    expect(out.hasCards).toBe(false);
    expect(out.cards).toEqual([]);
    expect(Object.is(out.cleanText, raw)).toBe(true);
  });

  it("parses a valid card and strips only the marker", () => {
    const raw = `before ${marker(cardJson)} after\n`;
    const out = extractAssistantMessageDecisionCards(raw);
    expect(out.hasCards).toBe(true);
    expect(out.cards.length).toBe(1);
    expect(out.cards[0]).toMatchObject({ id: "c1", title: "Continue?", kind: "decision" });
    expect(out.cards[0]!.options.length).toBe(2);
    expect(out.cleanText).toBe("before  after\n");
  });

  it("ignores markers inside fenced code blocks", () => {
    const raw = "```\n" + marker(cardJson) + "\n```\n";
    const out = extractAssistantMessageDecisionCards(raw);
    expect(out.hasCards).toBe(false);
    expect(Object.is(out.cleanText, raw)).toBe(true);
    const tilde = "~~~\n" + marker(cardJson) + "\n~~~\n";
    expect(extractAssistantMessageDecisionCards(tilde).hasCards).toBe(false);
  });

  it("ignores markers inside inline code and blockquotes", () => {
    const inline = "`" + marker(cardJson) + "`\n";
    expect(extractAssistantMessageDecisionCards(inline).hasCards).toBe(false);
    const quote = "> " + marker(cardJson) + "\n";
    expect(extractAssistantMessageDecisionCards(quote).hasCards).toBe(false);
  });

  it("ignores invalid json, missing id/title, and incomplete comments", () => {
    for (const raw of [
      marker("not json") + "\n",
      marker(JSON.stringify({ title: "No id" })) + "\n",
      marker(JSON.stringify({ id: "x" })) + "\n",
      "<!-- simplycode:decision " + JSON.stringify({ id: "x", title: "y" }) + "\n",
      marker(JSON.stringify({ id: "x", title: "y", options: [] })) + "\n",
      marker(JSON.stringify({ id: "bad id!", title: "y" })) + "\n",
    ]) {
      const out = extractAssistantMessageDecisionCards(raw);
      expect(out.hasCards).toBe(false);
      expect(Object.is(out.cleanText, raw)).toBe(true);
    }
  });

  it("parses multiple cards and duplicate ids keep the last definition", () => {
    const first = JSON.stringify({ id: "c1", title: "First" });
    const second = JSON.stringify({ id: "c2", title: "Second" });
    const dupe = JSON.stringify({ id: "c1", title: "Updated" });
    const raw = `${marker(first)} mid ${marker(dupe)} end ${marker(second)}\n`;
    const out = extractAssistantMessageDecisionCards(raw);
    expect(out.hasCards).toBe(true);
    expect(out.cards.length).toBe(2);
    expect(out.cards.find((card) => card.id === "c1")!.title).toBe("Updated");
    expect(out.cleanText).toBe(" mid  end \n");
  });

  it("defaults options to approve/deny and parses pr-review fields", () => {
    const json = JSON.stringify({
      id: "pr1",
      title: "Review PR",
      kind: "pr-review",
      pullRequestNumber: 42,
      allowFreeform: true,
      body: "Please review",
    });
    const out = extractAssistantMessageDecisionCards(marker(json));
    const card = out.cards[0]!;
    expect(card.kind).toBe("pr-review");
    expect(card.pullRequestNumber).toBe(42);
    expect(card.allowFreeform).toBe(true);
    expect(card.body).toBe("Please review");
    expect(card.options.map((option) => option.id)).toEqual(["approve", "deny"]);
  });
});

describe("formatDecisionCardReply", () => {
  it("embeds the card tag", () => {
    expect(formatDecisionCardReply("c1", "Approve")).toBe("[card:c1] Approve");
  });
});

const msg = (
  id: string,
  role: "assistant" | "user",
  text: string,
  streaming = false,
): DecisionCardThreadMessage => ({ id, role, text, streaming });

describe("resolveThreadDecisionCards", () => {
  const cardMsg = (id = "a1") => msg(id, "assistant", `look ${marker(cardJson)}`);

  it("resolves open -> answered via explicit card tag user reply", () => {
    const out = resolveThreadDecisionCards({
      messages: [cardMsg(), msg("u1", "user", "[card:c1] Approve")],
    });
    const resolved = out.get("a1")![0]!;
    expect(resolved.resolution).toMatchObject({ status: "answered", optionId: "approve" });
  });

  it("rejects when the matched option is destructive", () => {
    const out = resolveThreadDecisionCards({
      messages: [cardMsg(), msg("u1", "user", "[card:c1] Deny")],
    });
    expect(out.get("a1")![0]!.resolution.status).toBe("rejected");
  });

  it("vague ok/yes replies never resolve a card", () => {
    for (const text of ["ok", "yes", "sure, go ahead"]) {
      const out = resolveThreadDecisionCards({
        messages: [cardMsg(), msg("u1", "user", text)],
      });
      expect(out.get("a1")![0]!.resolution.status).toBe("open");
    }
  });

  it("exact option reply text match resolves without a tag", () => {
    const out = resolveThreadDecisionCards({
      messages: [cardMsg(), msg("u1", "user", "Approve")],
    });
    expect(out.get("a1")![0]!.resolution.status).toBe("answered");
  });

  it("closed via decision-close with reason", () => {
    const out = resolveThreadDecisionCards({
      messages: [
        cardMsg(),
        msg("a2", "assistant", closeMarker(JSON.stringify({ id: "c1", reason: "outdated" }))),
      ],
    });
    expect(out.get("a1")![0]!.resolution).toMatchObject({ status: "closed", reason: "outdated" });
  });

  it("superseded when a later assistant message reuses the id", () => {
    const out = resolveThreadDecisionCards({
      messages: [cardMsg(), cardMsg("a2")],
    });
    expect(out.get("a1")![0]!.resolution).toMatchObject({
      status: "superseded",
      byMessageId: "a2",
    });
    expect(out.get("a2")![0]!.resolution.status).toBe("open");
  });

  it("unknown-truncated when history truncated and unresolved", () => {
    const out = resolveThreadDecisionCards({
      messages: [cardMsg()],
      historyTruncated: true,
    });
    expect(out.get("a1")![0]!.resolution.status).toBe("unknown-truncated");
    const notTruncated = resolveThreadDecisionCards({ messages: [cardMsg()] });
    expect(notTruncated.get("a1")![0]!.resolution.status).toBe("open");
  });

  it("ignores streaming assistant messages and earlier user messages", () => {
    const out = resolveThreadDecisionCards({
      messages: [
        msg("u0", "user", "[card:c1] Approve"),
        cardMsg(),
        msg("a9", "assistant", marker(cardJson), true),
      ],
    });
    expect(out.get("a1")![0]!.resolution.status).toBe("open");
    expect(out.has("a9")).toBe(false);
  });

  it("matches pr-review cards only against already-loaded pull requests", () => {
    const prJson = JSON.stringify({
      id: "prc",
      title: "Review",
      kind: "pr-review",
      pullRequestNumber: 7,
    });
    const messages = [msg("a1", "assistant", marker(prJson))];
    const without = resolveThreadDecisionCards({ messages });
    expect(without.get("a1")![0]!.matchedPullRequest).toBeNull();
    const withPr = resolveThreadDecisionCards({
      messages,
      pullRequests: [{ projectId: "p", repository: "o/r", number: 7, url: "https://x/7" } as never],
    });
    expect(withPr.get("a1")![0]!.matchedPullRequest).toMatchObject({ number: 7 });
    const otherPr = resolveThreadDecisionCards({
      messages,
      pullRequests: [{ projectId: "p", repository: "o/r", number: 8, url: "https://x/8" } as never],
    });
    expect(otherPr.get("a1")![0]!.matchedPullRequest).toBeNull();
  });
});
