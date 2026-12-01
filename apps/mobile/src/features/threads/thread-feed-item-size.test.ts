import { describe, expect, it } from "vite-plus/test";

import { estimateThreadFeedMessageSize } from "./thread-feed-item-size";

const metrics = { textWidth: 320, fontSize: 16, lineHeight: 23 };
const assistant = (text: string) =>
  estimateThreadFeedMessageSize({ role: "assistant", text, attachments: [] }, metrics);

describe("estimateThreadFeedMessageSize", () => {
  it("grows with wrapped lines and code rows", () => {
    const short = assistant("Done.");
    const paragraph = assistant("word ".repeat(200));
    const code = assistant(["```ts", ...Array.from({ length: 30 }, () => "x"), "```"].join("\n"));
    expect(paragraph - short).toBeGreaterThan(metrics.lineHeight * 20);
    expect(code - short).toBeGreaterThanOrEqual(30 * 22);
  });

  it("caps long user messages at the folded height", () => {
    const user = (text: string) =>
      estimateThreadFeedMessageSize({ role: "user", text, attachments: [] }, metrics);
    expect(user("line\n".repeat(400))).toBe(user("line\n".repeat(800)));
  });
});
