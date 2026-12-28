// oxlint-disable effecttsgo/global-date -- Fixed local calendar dates keep tenure and clear-after assertions deterministic.
import type { TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";
import type { TeamRelayPersonStatus } from "@t3tools/contracts/teamRelayPeople";
import { describe, expect, it } from "vite-plus/test";

import { applyTeamRelayChatEvent, EMPTY_TEAM_RELAY_LIVE } from "./teamRelay.ts";
import { cardKeys, isSingleEmoji, personStatus, statusExpiry, tenure } from "./teamRelayPeople.ts";

const key = (n: number) => n.toString(16).repeat(64).slice(0, 64);
const BOB = key(2);
const BOB_LAPTOP = key(3);
const BOT = key(5);
const people: ReadonlyArray<TeamRelayChatPerson> = [
  { pubkey: BOB, displayName: "Bob" },
  { pubkey: BOB_LAPTOP, displayName: "Bob", sameAs: BOB },
  { pubkey: BOT, displayName: "Helper", bot: true },
];
const NOW = Date.parse("2026-12-15T12:00:00Z");
const status = (text: string, expiresAt: string | null = null): TeamRelayPersonStatus => ({
  emoji: "🗓️",
  text,
  expiresAt,
  dnd: false,
});

describe("personStatus", () => {
  it("prefers the newest relay status across a person's keys over the card's", () => {
    let live = EMPTY_TEAM_RELAY_LIVE;
    live = applyTeamRelayChatEvent(
      live,
      { _tag: "status", pubkey: BOB, status: status("Lunch"), at: 10 },
      NOW,
    );
    live = applyTeamRelayChatEvent(
      live,
      { _tag: "status", pubkey: BOB_LAPTOP, status: status("Commuting"), at: 20 },
      NOW,
    );
    // An older event arriving late doesn't replace a newer one from the same key.
    live = applyTeamRelayChatEvent(
      live,
      { _tag: "status", pubkey: BOB_LAPTOP, status: null, at: 15 },
      NOW,
    );
    expect(personStatus(BOB, people, { status: status("Card") }, live.statuses, NOW)?.text).toBe(
      "Commuting",
    );
  });

  it("treats a relay clear as newer than the card, and lapses expired statuses", () => {
    const cleared = applyTeamRelayChatEvent(
      EMPTY_TEAM_RELAY_LIVE,
      { _tag: "status", pubkey: BOB, status: null, at: 30 },
      NOW,
    );
    expect(personStatus(BOB, people, { status: status("Card") }, cleared.statuses, NOW)).toBeNull();
    const card = { status: status("Meeting", "2026-12-15T12:30:00Z") };
    expect(personStatus(BOB, people, card, undefined, NOW)?.text).toBe("Meeting");
    expect(personStatus(BOB, people, card, undefined, NOW + 31 * 60_000)).toBeNull();
  });
});

describe("cardKeys", () => {
  it("asks once per person and never for bots", () => {
    expect(cardKeys(people)).toEqual([BOB]);
  });
});

describe("tenure", () => {
  it("counts whole months, like Slack's start date", () => {
    expect(tenure("2024-02-06", new Date(2026, 11, 15))).toEqual({ years: 2, months: 10 });
    expect(tenure("2024-02-16", new Date(2026, 11, 15))).toEqual({ years: 2, months: 9 });
    expect(tenure("2027-01-01", new Date(2026, 11, 15))).toBeNull();
    expect(tenure(null, new Date(2026, 11, 15))).toBeNull();
  });
});

describe("statusExpiry", () => {
  const monday = new Date(2026, 11, 14, 9, 0);
  it("clears after a duration, at the end of today or of this week, or never", () => {
    expect(statusExpiry("30m", monday)).toBe(new Date(2026, 11, 14, 9, 30).toISOString());
    expect(statusExpiry("today", monday)).toBe(new Date(2026, 11, 14, 23, 59, 59).toISOString());
    expect(statusExpiry("week", monday)).toBe(new Date(2026, 11, 20, 23, 59, 59).toISOString());
    expect(statusExpiry("never", monday)).toBeNull();
  });
});

describe("isSingleEmoji", () => {
  it("takes one emoji with modifiers and refuses text", () => {
    expect(isSingleEmoji("🌴")).toBe(true);
    expect(isSingleEmoji("👩🏽‍💻")).toBe(true);
    expect(isSingleEmoji("hi")).toBe(false);
    expect(isSingleEmoji("")).toBe(false);
  });
});
