import { describe, expect, it } from "vite-plus/test";

import { buildForkBotCards, pickerNamesItem, recommendedFirst } from "./ForkBotQuestions.logic";

const picker = (botId: string, threadId: string, createdAt: string, question = "Which one?") => ({
  environmentId: "env",
  botId,
  threadId,
  createdAt,
  questions: [{ header: "Pick", question }],
});

const item = (
  botId: string,
  threadId: string,
  id: string,
  extra: { kind?: "decide" | "do"; due?: string } = {},
) => ({
  environmentId: "env",
  botId,
  threadId,
  item: { id, kind: extra.kind ?? "decide", summary: `${id} summary`, due: extra.due },
});

const order = (cards: ReturnType<typeof buildForkBotCards>) =>
  cards.map((card) =>
    card.kind === "picker"
      ? `picker:${card.botId}`
      : `item:${(card as { item: { id: string } }).item.id}`,
  );

describe("buildForkBotCards", () => {
  it("orders each card by its own due date, then follow-ups, then sidebar order", () => {
    const cards = buildForkBotCards(
      [
        picker("quiet", "t-quiet", "2026-12-05T01:00:00Z"),
        picker("ads", "t-ads", "2026-12-05T02:00:00Z", "ADS-3: ship the new creative?"),
        picker("follow", "t-follow", "2026-12-05T03:00:00Z"),
        picker("first", "t-first", "2026-12-05T04:00:00Z"),
      ],
      [
        // Names the ads picker, so its due date ranks that card and it gets no card of its own.
        item("ads", "t-ads", "ADS-3", { due: "2026-12-10T12:00:00Z" }),
        // A due item of the quiet bot does not lift the quiet bot's undated picker.
        item("quiet", "t-quiet", "Q-1", { due: "2026-12-09T12:00:00Z" }),
        item("first", "t-first", "F-2"),
        item("first", "t-first", "F-3", { kind: "do", due: "2026-12-01T12:00:00Z" }),
      ],
      {
        sidebarOrder: ["env\nt-first", "env\nt-follow", "env\nt-quiet", "env\nt-ads"],
        answeredBots: new Map([["env\nfollow", { header: "Venue" }]]),
        answeredItems: new Set(),
      },
    );
    expect(order(cards)).toEqual([
      "item:Q-1",
      "picker:ads",
      "picker:follow",
      "item:F-2",
      "picker:first",
      "picker:quiet",
    ]);
  });

  it("drops an answered item and matches ids whole", () => {
    const cards = buildForkBotCards(
      [picker("ads", "t-ads", "2026-12-05T02:00:00Z", "ADS-30 budget?")],
      [item("ads", "t-ads", "ADS-3"), item("ads", "t-ads", "ADS-4")],
      {
        sidebarOrder: [],
        answeredBots: new Map(),
        answeredItems: new Set(["env\nt-ads\nADS-4"]),
      },
    );
    expect(order(cards)).toEqual(["item:ADS-3", "picker:ads"]);
    expect(pickerNamesItem(picker("a", "t", "", "Decide ADS-3."), "ADS-3")).toBe(true);
  });
});

describe("recommendedFirst", () => {
  it("moves the recommended option to the top and keeps the rest in order", () => {
    expect(
      recommendedFirst([{ label: "A" }, { label: "B" }, { label: "C (Recommended)" }]).map(
        (option) => option.label,
      ),
    ).toEqual(["C (Recommended)", "A", "B"]);
  });
});
