import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { toHtml } from "hast-util-to-html";
import { unified } from "unified";
import { expect, it } from "vite-plus/test";

import { markdownWithLiteralSingleTildes } from "./markdownChatTildes.ts";

// A parser that strikes `~one~`, as the mobile clients' native parser does.
const striking = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
const html = (markdown: string) => toHtml(striking.runSync(striking.parse(markdown)));

it("keeps single tildes as text for a parser that strikes them", () => {
  const reply = "1~3月的数据不完整，建议使用4~9月的数据进行对比。 ~~old~~";
  expect(html(reply)).toContain("<del>3月");
  expect(html(markdownWithLiteralSingleTildes(reply))).toBe(
    "<p>1~3月的数据不完整，建议使用4~9月的数据进行对比。 <del>old</del></p>",
  );
});

it.each([
  ["~one~ and ~/a (~/b.md)", "\\~one\\~ and \\~/a (\\~/b.md)"],
  ["com~apple~CloudDocs costs ~$70", "com\\~apple\\~CloudDocs costs \\~$70"],
  ["**10~20분** | [a~b](x~y) | ![c~d](e~f)", "**10\\~20분** | [a\\~b](x~y) | ![c~d](e~f)"],
  ["| a~b |\n| - |\n| c~d |", "| a\\~b |\n| - |\n| c\\~d |"],
  ["> quoted 1~3\n> and 4~9", "> quoted 1\\~3\n> and 4\\~9"],
  ["\uFEFFa~b", "\uFEFFa\\~b"],
  ["a\\\\~b", "a\\\\\\~b"],
])("escapes the single tildes of %j", (markdown, expected) => {
  expect(markdownWithLiteralSingleTildes(markdown)).toBe(expected);
});

it.each([
  "no tildes",
  "~~two~~ and ~~~ three",
  "already \\~escaped\\~",
  "`code~a~b` and ``more ~ code``",
  "```sh\ncd ~/a && ls ~/b\n```",
  "~~~\nfenced ~ with ~ tildes\n~~~",
  "    indented ~ code ~",
  "$a~b$ and $$c~d$$ and \\(e~f\\)",
  "https://example.com/~user and www.example.com/~user/~x",
  "<https://example.com/~a/~b> and (https://example.com/~c/~d)",
  "[label][a~b]\n\n[a~b]: https://example.com/~x",
  '<span title="a~b">x</span>',
])("leaves %j as written", (markdown) => {
  expect(markdownWithLiteralSingleTildes(markdown)).toBe(markdown);
});

it("escapes a long run of single tildes", () => {
  expect(markdownWithLiteralSingleTildes("a~".repeat(50_000))).toBe("a\\~".repeat(50_000));
});
