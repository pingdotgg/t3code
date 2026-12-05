import { expect, it } from "vite-plus/test";
import { markdownWithLiteralSingleTildes } from "./markdownSingleTildes.ts";

it.each([
  ["1~3月的数据，4~9月 ~~old~~", "1\\~3月的数据，4\\~9月 ~~old~~"],
  ["see ~/a and (~/b.md)", "see \\~/a and (\\~/b.md)"],
  [
    "[1~3](https://x.com/~a) https://x.com/~b <https://x.com/~c>",
    "[1\\~3](https://x.com/~a) https://x.com/~b <https://x.com/~c>",
  ],
  ["`a~b~c` and\n\n```\nx~y~z\n```", "`a~b~c` and\n\n```\nx~y~z\n```"],
  ["already \\~ and $a~b$", "already \\~ and $a~b$"],
  ["\uFEFF| a~b | ~c |\n|-|-|", "\uFEFF| a\\~b | \\~c |\n|-|-|"],
  ["no tildes", "no tildes"],
])("%j", (markdown, expected) => {
  expect(markdownWithLiteralSingleTildes(markdown)).toBe(expected);
});
