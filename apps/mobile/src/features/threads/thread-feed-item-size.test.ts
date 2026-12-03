import { describe, expect, it } from "vite-plus/test";

import {
  estimateThreadFeedEntrySize,
  estimateThreadFeedMessageSize,
  resolveThreadFeedFixedItemSize,
} from "./thread-feed-item-size";
import type { ThreadFeedRow } from "./pending-thread-feed";

const BASE_METRICS = {
  fontSize: 16,
  lineHeight: 24,
  userBubbleHorizontalPadding: 12.25,
  assistantRowHorizontalPadding: 3.5,
  workRowHeight: 28,
} as const;

describe("thread-feed-item-size", () => {
  it("estimates taller heights at narrower split widths for wrapped prose", () => {
    const message = {
      role: "assistant" as const,
      text: "This is a realistic assistant response explaining how split view columns compute wrapping widths before native layout runs on iPad.",
      attachments: [],
    };
    const narrow = estimateThreadFeedMessageSize(message, {
      textWidth: 320,
      fontSize: 16,
      lineHeight: 24,
    });
    const wide = estimateThreadFeedMessageSize(message, {
      textWidth: 740,
      fontSize: 16,
      lineHeight: 24,
    });
    expect(narrow).toBeGreaterThan(wide);
  });

  it("strips link destinations instead of counting long URLs toward line wrapping", () => {
    const longUrl = `https://example.com/${"very-long-segment/".repeat(25)}doc.md`;
    const withLongLink = estimateThreadFeedMessageSize(
      { role: "assistant", text: `See [guide](${longUrl})`, attachments: [] },
      { textWidth: 360, fontSize: 16, lineHeight: 24 },
    );
    const plainShort = estimateThreadFeedMessageSize(
      { role: "assistant", text: "See guide", attachments: [] },
      { textWidth: 360, fontSize: 16, lineHeight: 24 },
    );
    // Pill bump is small; raw URL characters would have inflated by 6+ wrapped lines.
    expect(withLongLink - plainShort).toBeLessThan(32);
  });

  it("accounts for GFM tables, code blocks, headings, lists, and embedded images", () => {
    const markdown = [
      "## Summary",
      "",
      "- First bullet item",
      "- Second bullet item",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| one | two |",
      "| three | four |",
      "",
      "```ts",
      "const x = 1;",
      "const y = 2;",
      "```",
      "",
      "![shot](./shot.png)",
    ].join("\n");
    const size = estimateThreadFeedMessageSize(
      { role: "assistant", text: markdown, attachments: [] },
      { textWidth: 680, fontSize: 16, lineHeight: 24 },
    );
    expect(size).toBeGreaterThan(450);
    expect(size).toBeLessThan(900);
  });

  it("caps long user messages at the folded height", () => {
    const hugeUser = estimateThreadFeedMessageSize(
      {
        role: "user",
        text: Array.from({ length: 80 }, (_, i) => `Line ${i} of a long pasted prompt`).join("\n"),
        attachments: [],
      },
      { textWidth: 500, fontSize: 16, lineHeight: 24 },
    );
    expect(hugeUser).toBeLessThan(300);
  });

  it("estimates non-message entries and adds gap-control height when flagged", () => {
    const runFold = { type: "run-fold", id: "fold-1" } as unknown as ThreadFeedRow;
    const base = estimateThreadFeedEntrySize(runFold, { ...BASE_METRICS, contentWidth: 740 });
    const withGap = estimateThreadFeedEntrySize(
      runFold,
      { ...BASE_METRICS, contentWidth: 740 },
      { hasGapControl: true },
    );
    expect(base).toBe(resolveThreadFeedFixedItemSize("run-fold"));
    expect(withGap).toBe((base ?? 0) + 56);

    const htmlRender = { type: "html-render", id: "html-1" } as unknown as ThreadFeedRow;
    expect(
      estimateThreadFeedEntrySize(htmlRender, { ...BASE_METRICS, contentWidth: 740 }),
    ).toBeUndefined();
  });
});
