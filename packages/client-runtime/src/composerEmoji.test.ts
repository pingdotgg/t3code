import { describe, expect, it } from "vite-plus/test";

import { expandTypedEmojiAlias } from "./composerEmoji.ts";

function typeColon(draft: string) {
  const [before = "", after = ""] = draft.split("|");
  const next = expandTypedEmojiAlias(before + after, `${before}:${after}`);
  return next && `${next.text.slice(0, next.cursor)}|${next.text.slice(next.cursor)}`;
}

describe("expandTypedEmojiAlias", () => {
  it.each([
    [":smile|", "😄|"],
    ["ship it :+1| now", "ship it 👍| now"],
    ["🎉:tada|", "🎉🎉|"],
    ["你好:smile|", "你好😄|"],
    ["`code` :heart|", "`code` ❤️|"],
  ])("expands %s", (draft, expanded) => {
    expect(typeColon(draft)).toBe(expanded);
  });

  it.each([
    ["|"],
    [":not_an_emoji|"],
    ["at 10:100|"],
    ["std::x|"],
    ["`:smile|"],
    ["`:smile|`"],
    ["```yaml\n:smile|\n```"],
  ])("leaves %s", (draft) => {
    expect(typeColon(draft)).toBeNull();
  });

  it("leaves pasted text and deletions", () => {
    expect(expandTypedEmojiAlias("", ":smile:")).toBeNull();
    expect(expandTypedEmojiAlias(":smile:x", ":smile:")).toBeNull();
  });
});
