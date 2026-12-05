import { expect, it } from "vite-plus/test";
import { searchableMessageSegments, searchablePlanSegments } from "./threadFindText.ts";

it("excludes review attachments rendered as context chips", () => {
  const text = [
    "Before **review**",
    '<review_comment sectionId="turn:2" sectionTitle="Turn 2" filePath="hidden.ts" startIndex="3" endIndex="14" rangeLabel="L4">',
    "Keep **this literal** comment.",
    "```diff",
    "+ hidden patch content",
    "```",
    "</review_comment>",
    "After review",
  ].join("\n");
  expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual([
    "Before review",
    " After review",
  ]);
});

it("excludes structured context chips without joining text across them", () => {
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text: "before[hidden label](t3-context://v1/terminal/terminal_1)after",
      context: { version: 1, records: [] },
    }),
  ).toEqual(["before", "after"]);
});

const assistantSegments = (text: string, cwd?: string) =>
  searchableMessageSegments({ role: "assistant", text, streaming: false }, cwd);

it("searches displayed prose and file-chip labels without hidden paths", () => {
  expect(
    assistantSegments("[important description](/tmp/actual.ts). `/tmp/inline-example.ts:42`"),
  ).toEqual(["important description actual.ts. inline-example.ts · L42"]);
  expect(assistantSegments("See <code>./src/index.ts:42</code>.", "/work")).toEqual([
    "See index.ts · L42.",
  ]);
  expect(
    assistantSegments(
      "[See <code>./src/index.ts:42</code>](https://example.com)\n\n<pre><code>./src/index.ts:42</code></pre>",
      "/work",
    ),
  ).toEqual(["See ./src/index.ts:42", "./src/index.ts:42"]);
  expect(assistantSegments("[label](src/main.ts#L3C2)", "/workspace/repo")).toEqual([
    "label main.ts · L3:C2",
  ]);
  expect(assistantSegments("[label](src/main.ts#L3C2)")).toEqual(["label"]);
  expect(
    assistantSegments(
      "[![a](https://example.com/a.png)](src/index.ts) [![b](https://example.com/b.png)](lib/index.ts)",
      "/workspace/repo",
    ),
  ).toEqual(["index.ts · repo/src index.ts · repo/lib"]);
  for (const text of [
    "[a](/repo/app/(a)/page.tsx) and [b](/repo/app/(b)/page.tsx)",
    String.raw`[a](/repo/app/\(a\)/page.tsx) and [b](/repo/app/\(b\)/page.tsx)`,
  ]) {
    expect(assistantSegments(text, "/repo")).toEqual([
      "a page.tsx · app/(a) and b page.tsx · app/(b)",
    ]);
  }
  expect(
    assistantSegments(
      String.raw`[a](C:\repo\.a\page.tsx) and [b](C:\repo\.b\page.tsx)`,
      String.raw`C:\repo`,
    ),
  ).toEqual(["a page.tsx · repo/.a and b page.tsx · repo/.b"]);
  expect(
    assistantSegments(
      String.raw`[a](C:\repo\.a\x&amp;y\page.tsx) and [b](C:\repo\.b\x&amp;y\page.tsx)`,
      String.raw`C:\repo`,
    ),
  ).toEqual(["a page.tsx · .a/x&y and b page.tsx · .b/x&y"]);
  expect(
    assistantSegments("[a](/repo/a&amp;b/page.tsx) and [b](/repo/c&amp;d/page.tsx)", "/repo"),
  ).toEqual(["a page.tsx · repo/a&b and b page.tsx · repo/c&d"]);
  expect(
    assistantSegments("[a](</repo/a&b)/page.tsx>) and [b](</repo/c&d)/page.tsx>)", "/repo"),
  ).toEqual(["a page.tsx · repo/a&b) and b page.tsx · repo/c&d)"]);
  expect(
    assistantSegments("[a](/repo/a&b>c/page.tsx) and [b](/repo/c&d>e/page.tsx)", "/repo"),
  ).toEqual(["a page.tsx · repo/a&b>c and b page.tsx · repo/c&d>e"]);
  expect(
    assistantSegments(
      String.raw`[a](</repo/a\<b &amp;c/page.tsx>) and [b](</repo/d\<e &amp;f/page.tsx>)`,
      "/repo",
    ),
  ).toEqual(["a page.tsx · repo/a<b &c and b page.tsx · repo/d<e &f"]);
});

it.each([
  {
    source: "assistant",
    cwd: undefined,
    text: "**已返回总部工作。**据美联社报道 and ~~删除。~~后续",
    expected: ["已返回总部工作。据美联社报道 and 删除。后续"],
  },
  {
    source: "user",
    cwd: "/workspace/repo",
    text: "See [src/notes.ts](src/notes.ts#L42-L64) and [src/notes.ts](src/notes.ts#L42-L70)",
    expected: ["See notes.ts · L42–64 and notes.ts · L42–70"],
  },
  {
    source: "assistant",
    cwd: "/workspace/repo",
    text: "[Read notes](src/notes.ts:42-64) and `test/notes.ts:42-64`",
    expected: ["Read notes notes.ts · repo/src · L42–64 and notes.ts · repo/test · L42–64"],
  },
  {
    source: "assistant",
    cwd: undefined,
    text: [
      "[notes.ts](file:///tmp/notes.ts#L42-64) [relative](src/notes.ts#L42-L64)",
      "[web](https://example.com/notes.ts#L42-L64) [reverse](/tmp/notes.ts#L64-L42)",
      "`port:42-64`",
      "\n```text\n/tmp/notes.ts:42-64\n```",
    ].join(" "),
    expected: [
      "notes.ts · L42–64 relative web reverse notes.ts · L64 port:42-64",
      "/tmp/notes.ts:42-64\n",
    ],
  },
  {
    source: "plan",
    cwd: String.raw`\\server\share\repo`,
    text: "[notes.ts](file://server/share/repo/notes.ts#L42-L64) [other](file://other/share/notes.ts#L42-L64)",
    expected: ["Proposed plan", "notes.ts · L42–64 other"],
  },
] as const)(
  "indexes the displayed file range in $source text",
  ({ source, cwd, text, expected }) => {
    const segments =
      source === "plan"
        ? searchablePlanSegments(text, cwd)
        : searchableMessageSegments({ role: source, text, streaming: false }, cwd);
    expect(segments).toEqual(expected);
  },
);

it.each([
  {
    name: "paragraph inline HTML",
    role: "user",
    text: 'Fix <Button\nvariant="outline"> and <Button variant="ghost">',
    expected: ["Fix <Button", ' variant="outline"> and <Button variant="ghost">'],
  },
  {
    name: "tight list item inline HTML",
    role: "user",
    text: '- Fix <Button\n  variant="outline"> click',
    expected: ["Fix <Button", ' variant="outline"> click'],
  },
  {
    name: "blockquote and emphasis inline HTML",
    role: "user",
    text: '> **Fix <Button\n> variant="outline">**',
    expected: ["Fix <Button", ' variant="outline">'],
  },
  {
    name: "inline HTML comment and edge newlines",
    role: "user",
    text: "Before<!-- note\nline2 --> and <!--\nmid\n-->After",
    expected: ["Before<!-- note", " line2 --> and <!--", " mid", " -->After"],
  },
  {
    name: "inline HTML CRLF, CR, trailing spaces, and extra continuation indentation",
    role: "user",
    text: 'Fix <Button  \r\n    variant="outline"> and <Icon\t\r\tsize="sm">',
    expected: ["Fix <Button", ' variant="outline"> and <Icon', ' size="sm">'],
  },
  {
    name: "HTML block inside a list item",
    role: "user",
    text: "- <div>\n    hello\n  </div>\n\n  <!-- next -->",
    expected: [" <div>", "   hello", " </div>", " <!-- next --> "],
  },
  {
    name: "HTML block after tight list item text",
    role: "user",
    text: "- text\n  <div>\n  hello\n  </div>",
    expected: ["text", " <div>", " hello", " </div> "],
  },
  {
    name: "tight list item inline HTML between blocks",
    role: "user",
    text: '- ```\n  code\n  ```\n  <Button\n      variant="outline">\n  - nested',
    expected: ["code\n", " <Button", ' variant="outline"> ', "nested"],
  },
  {
    name: "tight list item inline HTML between HTML blocks",
    role: "user",
    text: '- <!-- c -->\n  <Button\n      variant="outline">\n  <div>\n  x\n  </div>',
    expected: [" <!-- c -->", " <Button", ' variant="outline">', " <div>", " x", " </div> "],
  },
  {
    name: "inline code and link trailing spaces preserved before list item HTML block",
    role: "user",
    text: "- `code `\n  <div>\n  hi\n  </div>\n- [link ](https://x.test)\n  <div>\n  hi\n  </div>\n- hello &#32;\n  <div>\n  hi\n  </div>",
    expected: [
      "code ",
      " <div>",
      " hi",
      " </div> ",
      "link ",
      " <div>",
      " hi",
      " </div> ",
      "hello",
      " <div>",
      " hi",
      " </div> ",
    ],
  },
  {
    name: "footnote list item HTML blocks stay unbroken while footnote paragraphs split",
    role: "user",
    text: 'Ref[^1][^2][^3]\n\n[^1]: <div>\n    hello\n    </div>\n\n[^2]: <div>a</div>\n\n    <div>b</div>\n\n[^3]: Fix <Button\n    variant="outline">',
    expected: [
      "Ref123",
      "Footnotes",
      " <div> hello </div> ↩ ",
      " <div>a</div> <div>b</div> ↩ ",
      "Fix <Button",
      ' variant="outline"> ↩',
    ],
  },
  {
    name: "over-indented list items recovered as prose keep unbroken siblings while recovered paragraphs split",
    role: "user",
    text: '-      foo\n  bar\n-      text\n  <div>\n  hello\n  </div>\n-      <Button\n      variant="outline">\n-      outer\n      -      inner\n        <div>\n        x\n        </div>\n-      hello\n       -      foo hello\n         </div>',
    expected: [
      "foo bar",
      "text <div> hello </div> ",
      "<Button",
      ' variant="outline">',
      "outer ",
      "inner <div> x </div> ",
      "hello ",
      "foo hello </div> ",
    ],
  },
  {
    name: "root HTML blocks stay unbroken",
    role: "user",
    text: "<div>\nhello\n</div>\n\n<!-- note\nline2 -->",
    expected: ["<div> hello </div> <!-- note line2 -->"],
  },
  {
    name: "blockquote HTML block and setext heading inline HTML stay unbroken",
    role: "user",
    text: '> <div>\n> hello\n> </div>\n\nFix <Button\nvariant="outline">\n---',
    expected: [" <div> hello </div> ", 'Fix <Button variant="outline">'],
  },
  {
    name: "fenced code block keeps literal newlines",
    role: "user",
    text: '```html\n<Button\nvariant="outline">\n```',
    expected: ['<Button\nvariant="outline">\n'],
  },
  {
    name: "assistant inline HTML stays parsed as HTML",
    role: "assistant",
    text: 'Fix <Button\nvariant="outline"> and <Button variant="ghost">',
    expected: ["Fix  and "],
  },
] as const)(
  "splits multi-line user HTML where rendered lines break ($name)",
  ({ role, text, expected }) => {
    expect(searchableMessageSegments({ role, text, streaming: false })).toEqual(expected);
  },
);
