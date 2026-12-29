import { describe, expect, it } from "vite-plus/test";

import { threadArtifactHref } from "./threadArtifacts.ts";

describe("threadArtifacts", () => {
  it.each([
    ["https://claude.ai/code/artifact/a", "https://claude.ai/code/artifact/a"],
    ["http://claude.ai/code/artifact/a", null],
    ["javascript:alert(1)", null],
    ["not a url", null],
  ])("opens only https links: %s", (url, href) => {
    expect(threadArtifactHref(url)).toBe(href);
  });
});
