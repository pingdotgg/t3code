import type { Root, RootContent } from "mdast";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { type PluggableList, unified } from "unified";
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
  "**注意：**请先备份数据。",
  "这是**「重要」**的内容",
  "**重要。**次の手順へ進みます。",
  "~~旧方案。~~新方案",
  "请用***“粗斜体”***标注",
  "*（参考）*说明 https://example.com/a，然后继续",
  "- 第一项**（必填）**说明\n\n> 引用**“文字”**结束",
  "| 列 |\n| --- |\n| 值**（甲）**乙 |",
  "a**（注意）**b",
  "$x$ **注意。**请看",
  "**注意。**请看 `$x$`",
  "[**注意。**请][1]\n\n[1]: https://example.com",
  "$x$ **注意。**请看 $y$",
  "**注意〜**OK",
  "cafe\u0301**（note）**",
  "$_1$ 调用**foo_。**方法",
  "\\(x\\) **注意。**请看",
  "这是~~**「重要」**~~内容",
])("lets a CommonMark parser find the emphasis web finds in %s", (markdown) => {
  const styled = (source: string, plugins: PluggableList) => {
    const found: string[] = [];
    const visit = (node: Root | RootContent) => {
      if (node.type === "strong" || node.type === "emphasis" || node.type === "delete") {
        const text = source.slice(node.position!.start.offset, node.position!.end.offset);
        found.push(`${node.type} ${text.replaceAll("\u200B", "")}`);
      }
      if ("children" in node) node.children.forEach(visit);
    };
    visit(unified().use(remarkParse).use(remarkGfm).use(plugins).parse(source));
    return found;
  };
  const web = styled(markdown, [remarkCjkFriendly, remarkCjkFriendlyGfmStrikethrough]);
  expect(web).not.toEqual([]);
  expect(styled(markdown, [])).not.toEqual(web);
  expect(styled(markdownWithNativeAutolinks(markdown), [])).toEqual(web);
});

it.each([
  "**注意** 请",
  "`**注意。**请`",
  "```\n**注意。**请\n```",
  "3 * 4。*中",
  "**Note:**next",
  "$a**注意。**请$",
  "\\(a**注意。**请\\)",
  "[**注意。**请]\n\n[**注意。**请]: /a",
  "[注意](https://example.com/**注意。**请)",
  "**$x$**请",
  "$x^{**}$。**请",
  "$a https://x.com **重要。**请 b$",
  `前${"*".repeat(3000)}「重点」${"*".repeat(3000)}后`,
  "**_重要_**请",
  "*".repeat(200_000),
])("leaves %s as written", (markdown) => {
  expect(markdownWithNativeAutolinks(markdown)).toBe(markdown);
});

it("finds bold around a bare URL that CJK punctuation ends", () => {
  expect(markdownWithNativeAutolinks("**https://example.com/a。**请")).toBe(
    "**<https://example.com/a>。\u200B**请",
  );
});
