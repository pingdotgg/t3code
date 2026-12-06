import { describe, expect, it } from "vite-plus/test";

import { orderForkBotQuestions, recommendedFirst } from "./ForkBotQuestions.logic";

const question = (botId: string, threadId: string, createdAt: string) => ({
  environmentId: "env",
  botId,
  threadId,
  createdAt,
});

describe("orderForkBotQuestions", () => {
  it("puts due bots first by date, then follow-ups, then sidebar order", () => {
    const ordered = orderForkBotQuestions(
      [
        question("quiet", "t-quiet", "2026-12-05T01:00:00Z"),
        question("later-due", "t-later", "2026-12-05T02:00:00Z"),
        question("follow", "t-follow", "2026-12-05T03:00:00Z"),
        question("first", "t-first", "2026-12-05T04:00:00Z"),
        question("soon-due", "t-soon", "2026-12-05T05:00:00Z"),
      ],
      {
        dueByBot: new Map([
          ["env\nlater-due", 200],
          ["env\nsoon-due", 100],
        ]),
        sidebarOrder: ["env\nt-first", "env\nt-follow", "env\nt-quiet"],
        answeredBots: new Map([["env\nfollow", { header: "Venue" }]]),
      },
    );
    expect(ordered.map((entry) => [entry.botId, entry.followUpTo])).toEqual([
      ["soon-due", null],
      ["later-due", null],
      ["follow", "Venue"],
      ["first", null],
      ["quiet", null],
    ]);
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
