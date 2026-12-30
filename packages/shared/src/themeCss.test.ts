import { describe, expect, it } from "vite-plus/test";

import {
  themeCssLoadsRemoteFiles,
  themeCssValueFetches,
  themeCssWithoutDeclarations,
} from "./themeCss.ts";

describe("themeCssValueFetches", () => {
  it.each([
    ["background-image", 'url("https://example.com/a")', true],
    ["background-image", 'url("/api/thing")', true],
    ["background-image", 'image-set("https://example.com/a" 1x)', true],
    // An unparsed value keeps its escapes, so an escaped function name hides in it.
    ["--leak", "u\\72l(https://example.com/a)", true],
    // A no-break space before the scheme makes this a path on the app's own origin.
    ["background-image", 'url("\u00a0data:/../../probe")', true],
    ["background-image", 'url("data:image/png;base64,AA")', false],
    // The url( sits inside a string, so the address after that string is a real remote url().
    ["content", `"url('data:" url("https://evil.example/a") "'"`, true],
    ["--leak", '/* " */ url(https://evil.example/a) /* " */', true],
  ])("%s: %s", (_property, value, fetches) => {
    expect(themeCssValueFetches(value)).toBe(fetches);
  });
});

describe("themeCssLoadsRemoteFiles", () => {
  it.each([
    ['[data-chat-header]::after { content: "@import"; }', false],
    ['@import "x.css";', true],
    ['.a\\" {} @import "x.css"; .b\\" {}', true],
    [".a { background: url(https://example.invalid/x.png); }", true],
    // A browser ends the string at the end of its line, so the comment never starts there.
    ['a{x:" /* \n } b { background: url(https://evil.example/a) } /* */ }', true],
    ["a{x:'#/* \n } @import 'x.css'; /* */ }", true],
    ["/* it's fine */ a::after { content: \"it's\"; }", false],
  ])("%s", (css, loads) => {
    expect(themeCssLoadsRemoteFiles(css)).toBe(loads);
  });
});

describe("themeCssWithoutDeclarations", () => {
  it.each([
    [
      "a { mask: var(--none, url(https://e.com/k)); mask-size: auto; }",
      [" mask: var(--none, url(https://e.com/k))"],
    ],
    ["a { background: var(--none, url(data:image/png;base64,AA)); color: red }", []],
    // Brackets, strings, comments and url() addresses do not end a declaration.
    [
      'a { background: var(--none, { ; } "}" /* } */ [;] url(https://e.com/;}) url(x)); b: c }',
      [' background: var(--none, { ; } "}" /* } */ [;] url(https://e.com/;}) url(x))'],
    ],
  ])("%s", (css, candidates) => {
    const asked: string[] = [];
    expect(themeCssWithoutDeclarations(css, (candidate) => asked.push(candidate) < 0)).toBe(css);
    expect(asked).toEqual(candidates);
  });

  it("removes only the declarations that are refused", () => {
    expect(
      themeCssWithoutDeclarations(
        "a { mask: var(--none, url(https://e.com/k)); mask-size: auto } b { cursor: url(x) }",
        (candidate) => candidate.includes("mask"),
      ),
    ).toBe("a {; mask-size: auto } b { cursor: url(x) }");
  });
});
