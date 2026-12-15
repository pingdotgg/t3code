import { expect, it } from "vite-plus/test";

import { parseVimrc } from "./vimrc";

it("reports invalid settings and mappings on their original lines", () => {
  const source = [
    '" a comment',
    "inoremap jk <esc>",
    "set nosuchoption",
    "colorscheme desert",
    "set langmap",
    "nnoremap :foo bar",
    "unmap nonexistent",
    "nunmap i",
    "set tw=80",
  ].join("\n");
  expect(parseVimrc(source).problems).toEqual([
    { line: 3, kind: "unknown-option", subject: "nosuchoption" },
    { line: 4, kind: "unsupported", subject: "colorscheme" },
    { line: 5, kind: "invalid-option-value", subject: "langmap" },
    { line: 6, kind: "unsupported", subject: ":foo" },
    { line: 7, kind: "no-such-mapping", subject: "nonexistent" },
    { line: 8, kind: "no-such-mapping", subject: "i" },
    { line: 9, kind: "unsupported", subject: "tw=80" },
  ]);
});
