import { describe, expect, it } from "@effect/vitest";

import { KIND, publicKeyOf, signEvent } from "./nostr.ts";
import {
  makeThrottle,
  newestReceipts,
  PRESENCE_EXPIRY_SECONDS,
  parsePresence,
  parseReceipt,
  parseTyping,
  presenceDraft,
  presenceStatus,
  receiptDraft,
  TYPING_EXPIRY_SECONDS,
  typingDraft,
} from "./presence.ts";

const NOW = 1_765_000_000;
const KEY = new Uint8Array(32).fill(1);
const ME = publicKeyOf(KEY);
const sign = (draft: ReturnType<typeof presenceDraft>, at = NOW) =>
  signEvent(KEY, { ...draft, created_at: at });

describe("presenceStatus", () => {
  it("is dnd whenever Do Not Disturb is on, else online until ten idle minutes", () => {
    expect(presenceStatus({ dnd: true, away: true, lastActiveAt: NOW, now: NOW })).toBe("dnd");
    expect(presenceStatus({ dnd: false, away: false, lastActiveAt: NOW - 599, now: NOW })).toBe(
      "online",
    );
    expect(presenceStatus({ dnd: false, away: false, lastActiveAt: NOW - 600, now: NOW })).toBe(
      "away",
    );
    expect(presenceStatus({ dnd: false, away: false, lastActiveAt: null, now: NOW })).toBe("away");
    // Set away by hand, activity doesn't bring them back.
    expect(presenceStatus({ dnd: false, away: true, lastActiveAt: NOW, now: NOW })).toBe("away");
  });
});

describe("presence events", () => {
  it("round-trips a status with an expiration and drops a lapsed one", () => {
    const event = sign(presenceDraft("online", NOW));
    expect(event.kind).toBe(KIND.presence);
    expect(parsePresence(event, NOW)).toEqual({
      pubkey: ME,
      status: "online",
      expiresAt: NOW + PRESENCE_EXPIRY_SECONDS,
    });
    expect(parsePresence(event, NOW + PRESENCE_EXPIRY_SECONDS)).toBeNull();
  });

  it("never trusts a sender's clock past the expiry window", () => {
    // A sender a day ahead can't keep someone online for a day.
    const ahead = sign(presenceDraft("online", NOW + 86_400), NOW + 86_400);
    expect(parsePresence(ahead, NOW)?.expiresAt).toBe(NOW + PRESENCE_EXPIRY_SECONDS);
  });

  it("ends a status at once on offline and ignores unknown statuses", () => {
    expect(parsePresence(sign(presenceDraft("offline", NOW)), NOW)).toEqual({
      pubkey: ME,
      status: "offline",
      expiresAt: NOW,
    });
    const odd = signEvent(KEY, {
      kind: KIND.presence,
      created_at: NOW,
      tags: [["status", "busy"]],
      content: "",
    });
    expect(parsePresence(odd, NOW)).toBeNull();
  });
});

describe("typing events", () => {
  it("names one channel and lasts six seconds from arrival", () => {
    const event = signEvent(KEY, { ...typingDraft("general", NOW), created_at: NOW });
    expect(event.tags).toContainEqual(["h", "general"]);
    expect(parseTyping(event, NOW + 1)).toEqual({
      pubkey: ME,
      groupId: "general",
      expiresAt: NOW + 1 + TYPING_EXPIRY_SECONDS,
    });
    const late = signEvent(KEY, { ...typingDraft("general", NOW - 60), created_at: NOW - 60 });
    expect(parseTyping(late, NOW)).toBeNull();
  });
});

describe("read receipts", () => {
  const eventId = "a".repeat(64);
  const receipt = (at: number, readAt: number, id = eventId) =>
    signEvent(KEY, { ...receiptDraft("general", { eventId: id, at }), created_at: readAt });

  it("is addressable per channel and carries the read message and its time", () => {
    const event = receipt(NOW - 5, NOW);
    expect(event.kind).toBe(KIND.readReceipt);
    expect(event.tags).toEqual([
      ["d", "general"],
      ["h", "general"],
      ["e", eventId],
      ["at", String(NOW - 5)],
    ]);
    expect(parseReceipt(event)).toEqual({ pubkey: ME, eventId, at: NOW - 5, readAt: NOW });
  });

  it("keeps each author's newest receipt only", () => {
    const older = receipt(NOW - 10, NOW - 9, "b".repeat(64));
    const newer = receipt(NOW - 5, NOW);
    expect(newestReceipts([newer, older])).toEqual([parseReceipt(newer)]);
  });
});

describe("makeThrottle", () => {
  it("lets one event per key through each window", () => {
    const allow = makeThrottle(3);
    expect(allow("a", NOW)).toBe(true);
    expect(allow("a", NOW + 2)).toBe(false);
    expect(allow("b", NOW + 2)).toBe(true);
    expect(allow("a", NOW + 3)).toBe(true);
  });
});
