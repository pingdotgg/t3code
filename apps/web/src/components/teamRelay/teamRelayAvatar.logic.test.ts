import type { TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";

import {
  AVATAR_FILLS,
  avatarFill,
  distinctPeople,
  initialsFor,
  personKey,
  personPicture,
  presenceOf,
} from "./teamRelayAvatar.logic";

const SAMIR = "b8".repeat(32);
const SAMIR_PHONE = "b9".repeat(32);
const PRIYA = "b1".repeat(32);
const PRIYA_LAPTOP = "c1".repeat(32);
const STRANGER = "ee".repeat(32);

const PEOPLE: ReadonlyArray<TeamRelayChatPerson> = [
  { pubkey: SAMIR, displayName: "Samir Haddad" },
  { pubkey: SAMIR_PHONE, displayName: "Samir Haddad", sameAs: SAMIR },
  { pubkey: PRIYA, displayName: "Priya Raman" },
  {
    pubkey: PRIYA_LAPTOP,
    displayName: "Priya Raman",
    sameAs: PRIYA,
    picture: "https://example.com/priya.png",
  },
];

describe("avatar identity", () => {
  it("gives every key of one person the same fill and identity", () => {
    expect(personKey(SAMIR_PHONE, PEOPLE)).toBe(SAMIR);
    expect(avatarFill(SAMIR_PHONE, PEOPLE)).toBe(avatarFill(SAMIR, PEOPLE));
    expect(AVATAR_FILLS).toContain(avatarFill(SAMIR, PEOPLE));
  });

  it("keeps unknown keys on their own identity", () => {
    expect(personKey(STRANGER, PEOPLE)).toBe(STRANGER);
    expect(personPicture(STRANGER, PEOPLE)).toBeUndefined();
  });

  it("finds a person's picture on any of their keys", () => {
    expect(personPicture(PRIYA, PEOPLE)).toBe("https://example.com/priya.png");
    expect(personPicture(PRIYA_LAPTOP, PEOPLE)).toBe("https://example.com/priya.png");
    expect(personPicture(SAMIR_PHONE, PEOPLE)).toBeUndefined();
  });

  it("prefers the main key's picture", () => {
    const people = [
      { pubkey: PRIYA, displayName: "Priya", picture: "https://example.com/main.png" },
      { ...PEOPLE[3]! },
    ];
    expect(personPicture(PRIYA_LAPTOP, people)).toBe("https://example.com/main.png");
  });

  it("spreads keys that differ in one byte across fills", () => {
    const fills = new Set(
      [0xb1, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6].map((seed) =>
        avatarFill(seed.toString(16).repeat(32), []),
      ),
    );
    expect(fills.size).toBeGreaterThan(2);
  });

  it("counts each person once across their keys", () => {
    expect(distinctPeople([SAMIR_PHONE, PRIYA, SAMIR, PRIYA_LAPTOP], PEOPLE)).toEqual([
      SAMIR,
      PRIYA,
    ]);
  });
});

describe("initialsFor", () => {
  it("uses the first and last word", () => {
    expect(initialsFor("Samir Haddad")).toBe("SH");
    expect(initialsFor("  maya  van der okafor ")).toBe("MO");
  });

  it("uses two letters of a single word and a placeholder for no name", () => {
    expect(initialsFor("cher")).toBe("CH");
    expect(initialsFor("   ")).toBe("?");
  });

  it("keeps multi-unit characters whole", () => {
    expect(initialsFor("Émile 😀")).toBe("É😀");
  });
});

describe("presenceOf", () => {
  it("shows bots online and people with the quiet ring, on every key of theirs", () => {
    const BOT = "d1".repeat(32);
    const people = [...PEOPLE, { pubkey: BOT, displayName: "Release Bot", bot: true as const }];
    expect(presenceOf(BOT, people)).toBe("online");
    expect(presenceOf(SAMIR_PHONE, people)).toBe("offline");
    expect(presenceOf(STRANGER, people)).toBe("offline");
  });
});
