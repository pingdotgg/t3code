import { expect, it } from "vite-plus/test";

import {
  computeBreakableLinkLayout,
  MAX_SLASH_BREAK_OPPORTUNITIES,
} from "./MarkdownExternalLink.logic";

it("caps slash break points on slash-heavy links", () => {
  const url = `https://github.com/${"a/".repeat(8_000)}end`;
  expect(computeBreakableLinkLayout(url).slashBreaks).toHaveLength(MAX_SLASH_BREAK_OPPORTUNITIES);
});
