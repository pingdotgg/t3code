import { unified } from "unified";
import { expect, it, vi } from "vite-plus/test";

import { createNativeAutolinker, markdownWithNativeAutolinks } from "./markdownNativeAutolinks.ts";

it("reparses only what a streaming reply added after its last finished paragraph", () => {
  const reply = (topic: string) =>
    Array.from(
      { length: 12 },
      (_, n) =>
        `## ${topic} ${n}\n\nOpen [PR #${n}](https://github.com/org/repo/pull/${n}) or ` +
        `<https://example.com/${n}>, then run \`curl https://api.example.com/${n}\`:\n\n` +
        `\`\`\`sh\ncurl -fsS https://api.example.com/v1/items/${n}\n\`\`\`\n\n` +
        `- Check https://status.example.com/${n} before retrying.\n- Then continue.\n\n`,
    ).join("");
  // Two replies streaming side by side, each delta interleaved with the other's.
  const replies = [reply("Step"), reply("Stage")];
  using parse = vi.spyOn(Object.getPrototypeOf(unified()) as ReturnType<typeof unified>, "parse");
  for (let end = 40; end < replies[0]!.length + 40; end += 40) {
    for (const text of replies) markdownWithNativeAutolinks(text.slice(0, end));
  }
  const parsed = parse.mock.calls.reduce((sum, [file]) => sum + String(file).length, 0);
  expect(parsed, "characters reparsed while streaming").toBeLessThan(
    (replies[0]!.length + replies[1]!.length) * 6,
  );
});

it("streams to the same output as rewriting each snapshot whole", () => {
  const reply = [
    "Intro https://a.dev/x_ and [PR](https://x.dev/partial\n\n",
    "## Heading https://h.dev\n\n",
    'Text with a < sign\n\nhttps://lt.dev and <img src="https://img.dev\n\n',
    'https://after.dev">\n\n<div>\n\nhttps://inhtml.dev\n\n</div>\n\n',
    "```sh\ncurl https://fenced.dev\n\nhttps://still.fenced\n```\n\n",
    "- item https://list.dev\n\n  more https://list2.dev\n\n",
    "| a |\n|---|\n| https://t.dev |\n\nMath $x https://m.dev$ end\n\n",
    "Korean (https://p.dev/)을 **(https://q.dev)**에서\n\n",
    "[late] https://r.dev\n\n[late]: https://def.dev\n\nCJK https://c.dev，后\n\n",
    "CRLF https://cr.dev\r\n\r\nend https://e.dev\n\n",
  ].join("");
  const other = "Another reply https://other.dev\n\nmore https://other2.dev\n\n";
  const streamed = createNativeAutolinker();
  for (let end = 0; end <= reply.length; end++) {
    const prefix = reply.slice(0, end);
    const inputs = [prefix];
    if (end % 7 === 0) inputs.push(`${prefix.slice(0, end >> 1)}edit https://edit.dev\n\n`);
    if (end % 25 === 0) inputs.push(other.slice(0, end % other.length));
    for (const input of inputs) {
      expect(streamed(input), input).toBe(createNativeAutolinker()(input));
    }
  }
});

it.each([
  ["(http://127.0.0.1:8789/)을 열어", "(<http://127.0.0.1:8789/>)을 열어"],
  ["**(http://a.dev)**에서", "**(<http://a.dev>)**에서"],
  ["(http://a.dev/x_(y))를", "(<http://a.dev/x_(y)>)를"],
  ["(http://a.dev/x_)를", "(<http://a.dev/x_>)를"],
  // Korean may be part of a URL, so only a `)` the URL has no `(` for ends it.
  ["http://a.dev/wiki/A_(b)의", "<http://a.dev/wiki/A_(b)의>"],
  ["(http://a.dev/한글)을", "(<http://a.dev/한글)을>"],
])("ends a bare URL before an unmatched paren that runs into Korean: %s", (markdown, expected) => {
  expect(markdownWithNativeAutolinks(markdown)).toBe(expected);
});

it("leaves a bare URL md4c cannot take in brackets as written", () => {
  for (const url of ["https://a.dev/abc\\x", "https://a.dev/한글\\x"]) {
    expect(markdownWithNativeAutolinks(url)).toBe(url);
  }
});
