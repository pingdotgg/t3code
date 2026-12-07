import type { LanGroupMember, LanGroupMemberId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  activeMentionQuery,
  carryPickedMentions,
  filterMentionCandidates,
  insertMention,
  mentionCandidates,
  mentionSpansToSend,
  mentionsToSend,
  messageSegments,
  type PickedMention,
} from "./mentions";
import { inertRanges } from "./LanGroupMarkdown";

const member = (id: string, name: string, ai: boolean): LanGroupMember => ({
  id: id as LanGroupMemberId,
  name,
  role: "member",
  client: "desktop",
  online: true,
  joinedAt: "2026-12-04T00:00:00.000Z",
  ai: ai ? { status: "idle" } : null,
});

const LI = "li" as LanGroupMemberId;
const SAM_2 = "sam-2" as LanGroupMemberId;
const members = [member("zhang", "Zhang San", false), member("li", "Li", true)];
const candidates = mentionCandidates(members);
const byLabel = (label: string) => candidates.find((candidate) => candidate.label === label)!;

describe("mentionCandidates", () => {
  it("lists people, then the group AI, then each member's AI", () => {
    expect(candidates.map((candidate) => candidate.label)).toEqual([
      "Zhang San",
      "Li",
      "Group AI",
      "Li's AI",
    ]);
  });
});

describe("activeMentionQuery", () => {
  it("finds the @ the caret is typing after, but not an address or a finished word", () => {
    expect(activeMentionQuery("ask @Gro", 8)).toEqual({ start: 4, query: "Gro" });
    expect(activeMentionQuery("可以@张", 4)).toEqual({ start: 2, query: "张" });
    expect(activeMentionQuery("@", 1)).toEqual({ start: 0, query: "" });
    expect(activeMentionQuery("mail me@host", 12)).toBeNull();
    expect(activeMentionQuery("@Li done", 8)).toBeNull();
  });
});

describe("filterMentionCandidates", () => {
  it("matches labels ignoring case and spaces, prefix matches first", () => {
    expect(filterMentionCandidates(candidates, "ai").map((c) => c.label)).toEqual([
      "Group AI",
      "Li's AI",
    ]);
    expect(filterMentionCandidates(candidates, "li").map((c) => c.label)).toEqual([
      "Li",
      "Li's AI",
    ]);
    expect(filterMentionCandidates(candidates, "zhangs").map((c) => c.label)).toEqual([
      "Zhang San",
    ]);
  });
});

describe("picked mentions", () => {
  it("sends the target that was picked, even when two share a name", () => {
    const sams = mentionCandidates([member("sam-1", "Sam", false), member("sam-2", "Sam", false)]);
    const inserted = insertMention("ask @Sa", { start: 4, end: 7 }, sams[1]!);
    expect(inserted.text).toBe("ask @Sam ");
    expect(mentionsToSend([inserted.picked], inserted.text)).toEqual([
      { type: "member", memberId: SAM_2 },
    ]);
  });

  it("moves with edits around a mention and drops one whose text was changed", () => {
    const first = insertMention("@", { start: 0, end: 1 }, byLabel("Li"));
    const second = insertMention(`${first.text}and @`, { start: 8, end: 9 }, byLabel("Group AI"));
    expect(second.text).toBe("@Li and @Group AI ");
    let picked = carryPickedMentions([first.picked], first.text, second.text);
    picked = [...picked, second.picked];
    expect(mentionsToSend(picked, second.text)).toEqual([
      { type: "member", memberId: LI },
      { type: "group-ai" },
    ]);

    // Typing in front shifts both.
    const prefixed = `Hi ${second.text}`;
    picked = carryPickedMentions(picked, second.text, prefixed);
    expect(mentionsToSend(picked, prefixed)).toHaveLength(2);

    // Editing inside the first one drops it.
    const edited = prefixed.replace("@Li", "@Lu");
    picked = carryPickedMentions(picked, prefixed, edited);
    expect(mentionsToSend(picked, edited)).toEqual([{ type: "group-ai" }]);

    // Letters glued onto the end make another word, so it is not sent.
    const glued = edited.replace("@Group AI ", "@Group AIx ");
    expect(mentionsToSend(carryPickedMentions(picked, edited, glued), glued)).toEqual([]);
  });
});

describe("messageSegments", () => {
  it("chips only the mentions the message carries, at word boundaries in any script", () => {
    expect(messageSegments("@Li can @Group AI help?", [{ type: "group-ai" }], candidates)).toEqual([
      { type: "text", start: 0, text: "@Li can " },
      { type: "mention", start: 8, text: "@Group AI", keys: ["group-ai"] },
      { type: "text", start: 17, text: " help?" },
    ]);
    const wang = mentionCandidates([member("wang", "小王", false)]);
    const mentionsWang = [{ type: "member" as const, memberId: "wang" as LanGroupMemberId }];
    expect(messageSegments("@小王八", mentionsWang, wang)).toEqual([
      { type: "text", start: 0, text: "@小王八" },
    ]);
    expect(messageSegments("@小王，你看", mentionsWang, wang)[0]).toEqual({
      type: "mention",
      start: 0,
      text: "@小王",
      keys: ["member:wang"],
    });
  });
});

describe("mentionSpansToSend", () => {
  it("places each live mention in the sent text, and skips those in code or links", () => {
    let text = "  ";
    const picked: Array<PickedMention> = [];
    for (const label of ["Li's AI", "Zhang San"]) {
      const inserted = insertMention(
        `${text}@`,
        { start: text.length, end: text.length + 1 },
        byLabel(label),
      );
      text = `${inserted.text}fix it, then `;
      picked.push(inserted.picked);
    }
    const coded = insertMention(
      `${text}\`@`,
      { start: text.length + 1, end: text.length + 2 },
      byLabel("Li"),
    );
    text = `${coded.text}\``;
    picked.push(coded.picked);
    const inert = inertRanges(text);
    expect(mentionsToSend(picked, text, inert)).toEqual([
      { type: "member-ai", memberId: LI },
      { type: "member", memberId: "zhang" },
    ]);
    const spans = mentionSpansToSend(picked, text, inert, 2);
    const sent = text.trim();
    expect(spans.map((span) => sent.slice(span.start, span.end))).toEqual([
      "@Li's AI",
      "@Zhang San",
    ]);
  });
});
