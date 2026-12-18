import { describe, expect, it } from "vite-plus/test";

import { asksEvan, readableSlackText } from "./slackAsk.logic";

describe("asksEvan", () => {
  it("keeps a question that names Evan", () => {
    expect(asksEvan("Evan, can you look at this?")).toBe(true);
  });

  it("drops a question that does not name Evan", () => {
    expect(asksEvan("Can you look at this?")).toBe(false);
  });

  it("does not treat a link query as a question", () => {
    expect(asksEvan("Evan see https://example.com/a?q=1")).toBe(false);
  });
});

describe("readableSlackText", () => {
  it("names Evan and leaves the token out of the text", () => {
    expect(readableSlackText("<@U1|Evan> please", "U1")).toBe("@evan please");
  });
});
