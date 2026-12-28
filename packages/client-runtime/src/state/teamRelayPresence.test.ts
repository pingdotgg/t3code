import type {
  TeamRelayChatEvent,
  TeamRelayChatMessage,
  TeamRelayChatPerson,
} from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";

import { applyTeamRelayChatEvent, EMPTY_TEAM_RELAY_LIVE } from "./teamRelay.ts";
import {
  personPresence,
  readReceiptSummary,
  receiptsOf,
  typingPeople,
} from "./teamRelayPresence.ts";

const key = (n: number) => n.toString(16).repeat(64).slice(0, 64);
const ME = key(1);
const BOB = key(2);
const BOB_LAPTOP = key(3);
const ADA = key(4);
const BOT = key(5);
const people: ReadonlyArray<TeamRelayChatPerson> = [
  { pubkey: ME, displayName: "Me" },
  { pubkey: BOB, displayName: "Bob" },
  { pubkey: BOB_LAPTOP, displayName: "Bob", sameAs: BOB },
  { pubkey: ADA, displayName: "Ada" },
  { pubkey: BOT, displayName: "Helper", bot: true },
];
const T0 = 1_765_000_000_000;

const message = (id: number, author: string, createdAt: number): TeamRelayChatMessage => ({
  id: key(id + 10),
  author,
  createdAt,
  content: "hi",
  edited: false,
  attachments: [],
});

const reduce = (events: ReadonlyArray<[TeamRelayChatEvent, number]>) =>
  events.reduce(
    (state, [event, now]) => applyTeamRelayChatEvent(state, event, now),
    EMPTY_TEAM_RELAY_LIVE,
  );

describe("live presence", () => {
  it("lapses a status by arrival time and shows a person's strongest across keys", () => {
    const live = reduce([
      [{ _tag: "presence", pubkey: BOB, status: "away", expiresIn: 150 }, T0],
      [{ _tag: "presence", pubkey: BOB_LAPTOP, status: "online", expiresIn: 150 }, T0],
    ]);
    expect(personPresence(BOB, people, live.presence, T0)).toBe("online");
    expect(personPresence(BOB_LAPTOP, people, live.presence, T0 + 149_000)).toBe("online");
    expect(personPresence(BOB, people, live.presence, T0 + 150_000)).toBe("offline");
    expect(personPresence(ADA, people, live.presence, T0)).toBe("offline");
  });

  it("ranks Do Not Disturb above online, ends a status on offline, and keeps bots online", () => {
    const live = reduce([
      [{ _tag: "presence", pubkey: BOB, status: "online", expiresIn: 150 }, T0],
      [{ _tag: "presence", pubkey: BOB_LAPTOP, status: "dnd", expiresIn: 150 }, T0],
      [{ _tag: "presence", pubkey: ADA, status: "online", expiresIn: 150 }, T0],
      [{ _tag: "presence", pubkey: ADA, status: "offline", expiresIn: 0 }, T0 + 1],
    ]);
    expect(personPresence(BOB, people, live.presence, T0)).toBe("dnd");
    expect(personPresence(ADA, people, live.presence, T0 + 1)).toBe("offline");
    expect(personPresence(BOT, people, undefined, T0)).toBe("online");
  });
});

describe("typing", () => {
  it("lists typers for six seconds, once per person, never me, and clears on their message", () => {
    let live = reduce([
      [{ _tag: "typing", key: "g:a", pubkey: BOB, expiresIn: 6 }, T0],
      [{ _tag: "typing", key: "g:a", pubkey: BOB_LAPTOP, expiresIn: 6 }, T0],
      [{ _tag: "typing", key: "g:a", pubkey: ADA, expiresIn: 6 }, T0 + 1000],
      [{ _tag: "typing", key: "g:a", pubkey: ME, expiresIn: 6 }, T0],
    ]);
    expect(typingPeople(live.typing, people, ME, T0 + 1000)).toEqual([BOB, ADA]);
    expect(typingPeople(live.typing, people, ME, T0 + 6500)).toEqual([ADA]);
    live = applyTeamRelayChatEvent(
      live,
      { _tag: "message", key: "g:a", message: message(1, ADA, 1) },
      T0 + 2000,
    );
    expect(typingPeople(live.typing, people, ME, T0 + 2000)).toEqual([BOB]);
  });
});

describe("readReceiptSummary", () => {
  const mine = message(1, ME, 100);
  const later = message(2, BOB, 110);
  const receipt = (pubkey: string, at: number, readAt: number) => ({
    pubkey,
    eventId: key(99),
    at,
    readAt,
  });

  it("says Seen with the time in a DM once the other person read my last message", () => {
    const base = { me: ME, people, members: [ME, BOB], kind: "dm" as const };
    expect(readReceiptSummary({ ...base, messages: [mine], receipts: [] })).toBeNull();
    // A receipt at the same second counts: the cursor reads everything at or before it.
    expect(
      readReceiptSummary({
        ...base,
        messages: [mine, later],
        receipts: [receipt(BOB_LAPTOP, 100, 105)],
      }),
    ).toEqual({ messageId: mine.id, seenBy: [BOB], everyone: true, seenAt: 105 });
    expect(
      readReceiptSummary({ ...base, messages: [mine], receipts: [receipt(BOB, 99, 105)] }),
    ).toBeNull();
  });

  it("counts readers in a group DM and a channel, Seen only when everyone has", () => {
    const group = { me: ME, people, members: [ME, BOB, ADA], messages: [mine] };
    expect(
      readReceiptSummary({ ...group, kind: "dm", receipts: [receipt(BOB, 100, 101)] }),
    ).toEqual({ messageId: mine.id, seenBy: [BOB], everyone: false, seenAt: 101 });
    expect(
      readReceiptSummary({
        ...group,
        kind: "dm",
        receipts: [receipt(BOB, 100, 101), receipt(ADA, 120, 130)],
      }),
    ).toEqual({ messageId: mine.id, seenBy: [BOB, ADA], everyone: true, seenAt: 130 });
    expect(
      readReceiptSummary({
        ...group,
        kind: "channel",
        receipts: [receipt(BOB, 100, 101), receipt(ME, 200, 200)],
      }),
    ).toEqual({ messageId: mine.id, seenBy: [BOB], everyone: false, seenAt: 101 });
  });

  it("never says Seen in a channel, even once everyone has read it", () => {
    expect(
      readReceiptSummary({
        me: ME,
        people,
        members: [ME, BOB],
        messages: [mine],
        kind: "channel",
        receipts: [receipt(BOB, 100, 101)],
      }),
    ).toEqual({ messageId: mine.id, seenBy: [BOB], everyone: false, seenAt: 101 });
  });

  it("lets a live receipt replace the one from history", () => {
    const merged = receiptsOf(
      [{ messages: [], activity: [], hasMore: false, receipts: [receipt(BOB, 90, 91)] }],
      reduce([[{ _tag: "receipt", key: "g:a", receipt: receipt(BOB, 100, 102) }, T0]]),
    );
    expect(merged).toEqual([receipt(BOB, 100, 102)]);
  });
});
