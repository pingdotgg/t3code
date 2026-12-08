import { describe, expect, it } from "vite-plus/test";

import { matchComposerBrowserItem } from "./composerBrowserMention";

function match(query: string, label = "브라우저") {
  return matchComposerBrowserItem({ query, label, description: "" }).map((item) => item.label);
}

describe("matchComposerBrowserItem", () => {
  it("offers the browser by an English or localized name prefix", () => {
    expect(match("브라")).toEqual(["브라우저"]);
    expect(match("Brow")).toEqual(["브라우저"]);
    expect(match("browser", "Browser")).toEqual(["Browser"]);
  });

  it("stays out of bare @ and of unrelated queries", () => {
    expect(match("")).toEqual([]);
    expect(match("rowser")).toEqual([]);
    expect(match("슬랙")).toEqual([]);
  });
});
