import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  type BoardFileCard,
  type BoardFileV2,
  type BoardObservation,
  reconcileBoard,
} from "./boardReconcile.ts";

const NOW = "2026-12-03T12:00:00.000Z";
const EARLIER = "2026-12-01T09:00:00.000Z";
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const before = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - ms));

const card = (fields: Partial<BoardFileCard> = {}): BoardFileCard => ({
  movedAt: EARLIER,
  movedItselfFrom: null,
  returnTo: null,
  closedAt: null,
  outcome: null,
  pairOpen: false,
  ...fields,
});

const board = (fields: Partial<BoardFileV2> = {}): BoardFileV2 => ({
  version: 2,
  revision: 4,
  seeded: true,
  lanes: { parked: [], later: [], next: [], now: [], done: [] },
  cards: {},
  known: {},
  expect: {},
  ...fields,
});

const lanes = (fields: Partial<BoardFileV2["lanes"]>): BoardFileV2["lanes"] => ({
  parked: [],
  later: [],
  next: [],
  now: [],
  done: [],
  ...fields,
});

const offered = { firstSeenAt: EARLIER, offered: true };

const open = (
  slug: string,
  fields: { startedFromChat?: boolean; pairOpen?: boolean } = {},
): BoardObservation["open"][number] => ({
  slug,
  startedFromChat: fields.startedFromChat ?? false,
  pairOpen: fields.pairOpen ?? false,
});

const observe = (fields: Partial<Omit<BoardObservation, "now">> = {}): BoardObservation => ({
  now: NOW,
  open: [],
  closed: [],
  ...fields,
});

describe("reconcileBoard", () => {
  it("treats a slug that names an inherited object property like any other", () => {
    const result = reconcileBoard(
      board(),
      observe({ open: [open("constructor", { startedFromChat: true })] }),
    );
    expect(result?.lanes).toStrictEqual(lanes({ next: ["constructor"] }));
    expect(Object.entries(result?.known ?? {})).toStrictEqual([
      ["constructor", { firstSeenAt: NOW, offered: true }],
    ]);
  });

  describe("a chat starting an initiative", () => {
    it("puts a new chat-started initiative at the top of Next with no moved-itself mark", () => {
      const file = board({
        lanes: lanes({ next: ["beta"] }),
        cards: { beta: card() },
        known: { beta: offered },
      });
      expect(
        reconcileBoard(
          file,
          observe({ open: [open("alpha", { startedFromChat: true }), open("beta")] }),
        ),
      ).toStrictEqual(
        board({
          lanes: lanes({ next: ["alpha", "beta"] }),
          cards: { alpha: card({ movedAt: NOW }), beta: card() },
          known: { beta: offered, alpha: { firstSeenAt: NOW, offered: true } },
        }),
      );
    });

    it("records an initiative not started from a chat as seen but adds no card", () => {
      expect(reconcileBoard(board(), observe({ open: [open("alpha")] }))).toStrictEqual(
        board({ known: { alpha: { firstSeenAt: NOW, offered: false } } }),
      );
    });

    it("adds the card once its chat appears within 24 hours of the slug", () => {
      const firstSeenAt = before(23 * HOUR);
      const file = board({ known: { alpha: { firstSeenAt, offered: false } } });
      expect(
        reconcileBoard(file, observe({ open: [open("alpha", { startedFromChat: true })] })),
      ).toStrictEqual(
        board({
          lanes: lanes({ next: ["alpha"] }),
          cards: { alpha: card({ movedAt: NOW }) },
          known: { alpha: { firstSeenAt, offered: true } },
        }),
      );
    });

    it.each([
      ["25 hours", 25 * HOUR],
      ["exactly 24 hours", 24 * HOUR],
    ])("adds nothing when the slug was first seen %s ago", (_label, age) => {
      const file = board({ known: { alpha: { firstSeenAt: before(age), offered: false } } });
      expect(
        reconcileBoard(file, observe({ open: [open("alpha", { startedFromChat: true })] })),
      ).toBeNull();
    });

    it("does not bring back a card the person already removed", () => {
      const file = board({ known: { alpha: offered } });
      expect(
        reconcileBoard(file, observe({ open: [open("alpha", { startedFromChat: true })] })),
      ).toBeNull();
    });

    it("records the observed pair on a card it adds rather than moving it on to Now", () => {
      const result = reconcileBoard(
        board(),
        observe({ open: [open("alpha", { startedFromChat: true, pairOpen: true })] }),
      );
      expect(result?.lanes).toStrictEqual(lanes({ next: ["alpha"] }));
      expect(result?.cards.alpha).toStrictEqual(card({ movedAt: NOW, pairOpen: true }));
    });
  });

  describe("a pair starting", () => {
    it.each(["parked", "later", "next"] as const)(
      "moves a %s card to the top of Now, marked as moved itself from it",
      (lane) => {
        const file = board({
          lanes: lanes({ [lane]: ["alpha"], now: ["beta"] }),
          cards: { alpha: card({ pairOpen: false }), beta: card({ pairOpen: true }) },
          known: { alpha: offered, beta: offered },
        });
        expect(
          reconcileBoard(
            file,
            observe({
              open: [open("alpha", { pairOpen: true }), open("beta", { pairOpen: true })],
            }),
          ),
        ).toStrictEqual(
          board({
            lanes: lanes({ now: ["alpha", "beta"] }),
            cards: {
              alpha: card({ movedAt: NOW, movedItselfFrom: lane, pairOpen: true }),
              beta: card({ pairOpen: true }),
            },
            known: { alpha: offered, beta: offered },
          }),
        );
      },
    );

    it("never moves a card whose pair was not yet observed", () => {
      const file = board({
        lanes: lanes({ later: ["alpha"] }),
        cards: { alpha: card({ pairOpen: null }) },
        known: { alpha: offered },
      });
      expect(
        reconcileBoard(file, observe({ open: [open("alpha", { pairOpen: true })] })),
      ).toStrictEqual(
        board({
          lanes: lanes({ later: ["alpha"] }),
          cards: { alpha: card({ pairOpen: true }) },
          known: { alpha: offered },
        }),
      );
    });

    it("records a pair that is not open as false and leaves the card where it is", () => {
      const file = board({
        lanes: lanes({ next: ["alpha"] }),
        cards: { alpha: card({ pairOpen: null }) },
        known: { alpha: offered },
      });
      expect(reconcileBoard(file, observe({ open: [open("alpha")] }))).toStrictEqual(
        board({
          lanes: lanes({ next: ["alpha"] }),
          cards: { alpha: card({ pairOpen: false }) },
          known: { alpha: offered },
        }),
      );
    });

    it.each([
      ["left out of the runs read", "unlisted", true, true],
      ["never listed", "unlisted", null, false],
      ["not read at all", "unread", null, null],
      ["unreadable after being open", "unread", true, true],
    ] as const)("records a pair %s without inventing a stop", (_name, seen, stored, kept) => {
      const file = board({
        lanes: lanes({ later: ["alpha"] }),
        cards: { alpha: card({ pairOpen: stored }) },
        known: { alpha: offered },
      });
      const result = reconcileBoard(
        file,
        observe({ open: [{ slug: "alpha", startedFromChat: false, pairOpen: seen }] }),
      );
      expect((result ?? file).cards.alpha?.pairOpen).toBe(kept);
    });

    it("moves nothing for a pair that was already open, or one that closed", () => {
      const file = board({
        lanes: lanes({ next: ["alpha", "beta"] }),
        cards: { alpha: card({ pairOpen: true }), beta: card({ pairOpen: true }) },
        known: { alpha: offered, beta: offered },
      });
      expect(
        reconcileBoard(
          file,
          observe({ open: [open("alpha", { pairOpen: true }), open("beta", { pairOpen: false })] }),
        ),
      ).toStrictEqual(
        board({
          lanes: lanes({ next: ["alpha", "beta"] }),
          cards: { alpha: card({ pairOpen: true }), beta: card({ pairOpen: false }) },
          known: { alpha: offered, beta: offered },
        }),
      );
    });

    it("does not mark a card already in Now", () => {
      const file = board({
        lanes: lanes({ now: ["alpha"] }),
        cards: { alpha: card({ pairOpen: false }) },
        known: { alpha: offered },
      });
      const result = reconcileBoard(file, observe({ open: [open("alpha", { pairOpen: true })] }));
      expect(result?.lanes).toStrictEqual(lanes({ now: ["alpha"] }));
      expect(result?.cards.alpha).toStrictEqual(card({ pairOpen: true }));
    });
  });

  describe("a close or drop", () => {
    it.each([
      ["closed", "verified"],
      ["dropped", "dropped"],
    ] as const)("moves a %s card to the top of Done, marked as moved itself", (_label, outcome) => {
      const file = board({
        lanes: lanes({ later: ["alpha"], done: ["omega"] }),
        cards: {
          alpha: card(),
          omega: card({ returnTo: "now", closedAt: before(HOUR), outcome: "verified" }),
        },
        known: { alpha: offered, omega: offered },
      });
      const closedAt = before(10 * MINUTE);
      expect(
        reconcileBoard(file, observe({ closed: [{ slug: "alpha", outcome, closedAt }] })),
      ).toStrictEqual(
        board({
          lanes: lanes({ done: ["alpha", "omega"] }),
          cards: {
            alpha: card({
              movedAt: NOW,
              movedItselfFrom: "later",
              returnTo: "later",
              closedAt,
              outcome,
            }),
            omega: card({ returnTo: "now", closedAt: before(HOUR), outcome: "verified" }),
          },
          known: { alpha: offered, omega: offered },
        }),
      );
    });

    it("moves a close the Board started without a mark, and uses up its expectation", () => {
      const closedAt = before(MINUTE);
      const file = board({
        lanes: lanes({ now: ["alpha"] }),
        cards: { alpha: card() },
        known: { alpha: offered },
        expect: { alpha: { kind: "close", at: before(5 * MINUTE) } },
      });
      expect(
        reconcileBoard(
          file,
          observe({ closed: [{ slug: "alpha", outcome: "unverified", closedAt }] }),
        ),
      ).toStrictEqual(
        board({
          lanes: lanes({ done: ["alpha"] }),
          cards: {
            alpha: card({ movedAt: NOW, returnTo: "now", closedAt, outcome: "unverified" }),
          },
          known: { alpha: offered },
        }),
      );
    });

    it("keeps an expectation exactly 15 minutes old", () => {
      const file = board({
        lanes: lanes({ now: ["alpha"] }),
        cards: { alpha: card() },
        known: { alpha: offered },
        expect: { alpha: { kind: "close", at: before(15 * MINUTE) } },
      });
      const result = reconcileBoard(
        file,
        observe({ closed: [{ slug: "alpha", outcome: "verified", closedAt: NOW }] }),
      );
      expect(result?.cards.alpha?.movedItselfFrom).toBeNull();
      expect(result?.expect).toStrictEqual({});
    });

    it.each([
      ["older than 15 minutes", { kind: "close", at: before(16 * MINUTE) }],
      ["for a reopen", { kind: "reopen", at: before(MINUTE) }],
    ] as const)("marks the move when the expectation is %s", (_label, expectation) => {
      const file = board({
        lanes: lanes({ now: ["alpha"] }),
        cards: { alpha: card() },
        known: { alpha: offered },
        expect: { alpha: expectation },
      });
      const result = reconcileBoard(
        file,
        observe({ closed: [{ slug: "alpha", outcome: "verified", closedAt: NOW }] }),
      );
      expect(result?.cards.alpha?.movedItselfFrom).toBe("now");
    });

    it("drops an expired expectation even when nothing else changes", () => {
      const file = board({ expect: { alpha: { kind: "close", at: before(16 * MINUTE) } } });
      expect(reconcileBoard(file, observe())).toStrictEqual(board());
    });

    it("leaves a Done card alone when its closure is seen again", () => {
      const file = board({
        lanes: lanes({ done: ["alpha"] }),
        cards: { alpha: card({ returnTo: "next", closedAt: before(HOUR), outcome: "dropped" }) },
        known: { alpha: offered },
      });
      expect(
        reconcileBoard(
          file,
          observe({ closed: [{ slug: "alpha", outcome: "verified", closedAt: NOW }] }),
        ),
      ).toBeNull();
    });

    it("adds no card for a closed initiative that is not on the board", () => {
      expect(
        reconcileBoard(
          board(),
          observe({ closed: [{ slug: "alpha", outcome: "verified", closedAt: NOW }] }),
        ),
      ).toBeNull();
    });
  });

  describe("a reopen", () => {
    const closedCard = (returnTo: BoardFileCard["returnTo"]) =>
      card({ returnTo, closedAt: before(HOUR), outcome: "verified", movedItselfFrom: "later" });

    it("moves a Done card back to the top of the lane it left, marked as moved itself from Done", () => {
      const file = board({
        lanes: lanes({ later: ["beta"], done: ["alpha"] }),
        cards: { alpha: closedCard("later"), beta: card() },
        known: { alpha: offered, beta: offered },
      });
      expect(reconcileBoard(file, observe({ open: [open("alpha")] }))).toStrictEqual(
        board({
          lanes: lanes({ later: ["alpha", "beta"] }),
          cards: { alpha: card({ movedAt: NOW, movedItselfFrom: "done" }), beta: card() },
          known: { alpha: offered, beta: offered },
        }),
      );
    });

    it("returns a card with no known lane to Next", () => {
      const file = board({
        lanes: lanes({ done: ["alpha"] }),
        cards: { alpha: closedCard(null) },
        known: { alpha: offered },
      });
      expect(reconcileBoard(file, observe({ open: [open("alpha")] }))?.lanes).toStrictEqual(
        lanes({ next: ["alpha"] }),
      );
    });

    it("leaves no mark on a reopen the Board started", () => {
      const file = board({
        lanes: lanes({ done: ["alpha"] }),
        cards: { alpha: closedCard("parked") },
        known: { alpha: offered },
        expect: { alpha: { kind: "reopen", at: before(MINUTE) } },
      });
      expect(reconcileBoard(file, observe({ open: [open("alpha")] }))).toStrictEqual(
        board({
          lanes: lanes({ parked: ["alpha"] }),
          cards: { alpha: card({ movedAt: NOW }) },
          known: { alpha: offered },
        }),
      );
    });
  });

  it("leaves every card where it is when its initiative is missing from the live read", () => {
    const file = board({
      lanes: lanes({ now: ["alpha"], done: ["omega"] }),
      cards: {
        alpha: card({ pairOpen: true }),
        omega: card({ returnTo: "next", closedAt: before(HOUR), outcome: "verified" }),
      },
      known: { alpha: offered, omega: offered },
    });
    expect(reconcileBoard(file, observe({ open: [open("other")] }))).toStrictEqual({
      ...file,
      known: { ...file.known, other: { firstSeenAt: NOW, offered: false } },
    });
    expect(reconcileBoard(file, observe())).toBeNull();
  });

  describe("Done cards leaving", () => {
    const doneFile = (closedAt: string) =>
      board({
        lanes: lanes({ done: ["alpha"] }),
        cards: { alpha: card({ returnTo: "now", closedAt, outcome: "verified" }) },
        known: { alpha: { firstSeenAt: EARLIER, offered: false } },
      });

    it("removes a card closed 8 days ago and keeps its initiative offered", () => {
      expect(reconcileBoard(doneFile(before(8 * 24 * HOUR)), observe())).toStrictEqual(
        board({ known: { alpha: { firstSeenAt: EARLIER, offered: true } } }),
      );
    });

    it.each([
      ["exactly 7 days", 7 * 24 * HOUR],
      ["6 days", 6 * 24 * HOUR],
    ])("keeps a card closed %s ago", (_label, age) => {
      expect(reconcileBoard(doneFile(before(age)), observe())).toBeNull();
    });
  });

  describe("the first pass over an unseeded file", () => {
    it("adopts what is open, drops closed cards, and moves nothing", () => {
      const file = board({
        seeded: false,
        lanes: lanes({ now: ["alpha"], next: ["beta", "gamma"], later: ["lost"] }),
        cards: {
          alpha: card({ pairOpen: null }),
          beta: card({ pairOpen: null }),
          gamma: card({ pairOpen: null }),
          lost: card({ pairOpen: null }),
        },
      });
      expect(
        reconcileBoard(
          file,
          observe({
            open: [
              open("alpha", { pairOpen: true }),
              open("beta", { pairOpen: true }),
              open("delta", { startedFromChat: true }),
            ],
            closed: [{ slug: "gamma", outcome: "verified", closedAt: before(HOUR) }],
          }),
        ),
      ).toStrictEqual(
        board({
          seeded: true,
          lanes: lanes({ now: ["alpha"], next: ["beta"], later: ["lost"] }),
          cards: {
            alpha: card({ pairOpen: true }),
            beta: card({ pairOpen: true }),
            lost: card({ pairOpen: null }),
          },
          known: {
            alpha: { firstSeenAt: NOW, offered: true },
            beta: { firstSeenAt: NOW, offered: true },
            delta: { firstSeenAt: NOW, offered: true },
          },
        }),
      );
    });

    it("marks a fresh file seeded even when nothing is open", () => {
      expect(reconcileBoard(board({ seeded: false }), observe())).toStrictEqual(board());
    });
  });
});
