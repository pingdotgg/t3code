import { expect, it } from "vite-plus/test";
import { searchableMessageSegments, searchablePlanSegments } from "./threadFindText.ts";

it("skips the footnotes label that only screen readers get", () => {
  const text = "Release notes are out.[^1]\n\n[^1]: Footnotes live here.";
  expect(searchableMessageSegments({ role: "assistant", text, streaming: false })).toEqual([
    "Release notes are out.1",
    "Footnotes live here. ↩",
  ]);
});

it("searches an alert marker that an insight callout shows as text", () => {
  const text = "★ Insight ─────\n[!NOTE]\nCache keys include the theme.\n─────";
  expect(searchableMessageSegments({ role: "assistant", text, streaming: false })).toEqual([
    "[!NOTE]",
    " Cache keys include the theme.",
  ]);
});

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

it("preserves leading spaces on quoted alert markers with inline content on the same line", () => {
  expect(
    searchableMessageSegments({
      role: "user",
      text: ">   [!TIP]*not alert*\n>   line 2",
      streaming: false,
    }),
  ).toEqual(["  [!TIP]not alert", "   line 2"]);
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

it("tells apart same-named files cited in a footnote's continuation paragraph", () => {
  const cite = (path: string) => `:codex-file-citation{path="${path}" line_range_start="3"}`;
  const text = `Edited ${cite("src/app.ts")}.[^1]\n\n[^1]: Summary\n\n    Also ${cite("lib/app.ts")}.`;
  expect(assistantSegments(text, "/work")).toEqual([
    "Edited app.ts · work/src · L3.1",
    "Summary",
    "Also app.ts · work/lib · L3. ↩",
  ]);
});

it("searches displayed prose and file-chip labels without hidden paths", () => {
  expect(
    assistantSegments("[important description](/tmp/actual.ts). `/tmp/inline-example.ts:42`"),
  ).toEqual(["important description. inline-example.ts · L42"]);
  expect(assistantSegments("[important\ndescription](/tmp/actual.ts)")).toEqual([
    "important description",
  ]);
  expect(
    assistantSegments(
      "[Download **the** packet](/home/user/reports/cases.zip). [Open `src/index.ts`](/work/cases.zip)",
      "/work",
    ),
  ).toEqual(["Download the packet. Open src/index.ts"]);
  expect(
    assistantSegments("[Get ![the manifest](./manifest.json)](/work/cases.zip)", "/work"),
  ).toEqual(["Get the manifest"]);
  const text = "See [first\nsecond](/tmp/actual.ts)";
  expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual([
    "See first",
    " second",
  ]);
  expect(assistantSegments("See <code>./src/index.ts:42</code>.", "/work")).toEqual([
    "See index.ts · L42.",
  ]);
  expect(
    assistantSegments(
      "[See <code>./src/index.ts:42</code>](https://example.com)\n\n<pre><code>./src/index.ts:42</code></pre>",
      "/work",
    ),
  ).toEqual(["See ./src/index.ts:42", "./src/index.ts:42"]);
  expect(assistantSegments("[main.ts](src/main.ts#L3C2)", "/workspace/repo")).toEqual([
    "main.ts · L3:C2",
  ]);
  expect(assistantSegments("[label](src/main.ts#L3C2)")).toEqual(["label"]);
  expect(
    assistantSegments(
      "[![a](https://example.com/a.png)](src/index.ts) [![b](https://example.com/b.png)](lib/index.ts)",
      "/workspace/repo",
    ),
  ).toEqual(["index.ts · repo/src index.ts · repo/lib"]);
  for (const text of [
    "[page.tsx](/repo/app/(a)/page.tsx) and [page.tsx](/repo/app/(b)/page.tsx)",
    String.raw`[page.tsx](/repo/app/\(a\)/page.tsx) and [page.tsx](/repo/app/\(b\)/page.tsx)`,
  ]) {
    expect(assistantSegments(text, "/repo")).toEqual(["page.tsx · app/(a) and page.tsx · app/(b)"]);
  }
  expect(
    assistantSegments(
      String.raw`[page.tsx](C:\repo\.a\page.tsx) and [page.tsx](C:\repo\.b\page.tsx)`,
      String.raw`C:\repo`,
    ),
  ).toEqual(["page.tsx · repo/.a and page.tsx · repo/.b"]);
  expect(
    assistantSegments(
      String.raw`[page.tsx](C:\repo\.a\x&amp;y\page.tsx) and [page.tsx](C:\repo\.b\x&amp;y\page.tsx)`,
      String.raw`C:\repo`,
    ),
  ).toEqual(["page.tsx · .a/x&y and page.tsx · .b/x&y"]);
  expect(
    assistantSegments(
      "[page.tsx](/repo/a&amp;b/page.tsx) and [page.tsx](/repo/c&amp;d/page.tsx)",
      "/repo",
    ),
  ).toEqual(["page.tsx · repo/a&b and page.tsx · repo/c&d"]);
  expect(
    assistantSegments(
      "[page.tsx](</repo/a&b)/page.tsx>) and [page.tsx](</repo/c&d)/page.tsx>)",
      "/repo",
    ),
  ).toEqual(["page.tsx · repo/a&b) and page.tsx · repo/c&d)"]);
  expect(
    assistantSegments(
      "[page.tsx](/repo/a&b>c/page.tsx) and [page.tsx](/repo/c&d>e/page.tsx)",
      "/repo",
    ),
  ).toEqual(["page.tsx · repo/a&b>c and page.tsx · repo/c&d>e"]);
  expect(
    assistantSegments(
      String.raw`[page.tsx](</repo/a\<b &amp;c/page.tsx>) and [page.tsx](</repo/d\<e &amp;f/page.tsx>)`,
      "/repo",
    ),
  ).toEqual(["page.tsx · repo/a<b &c and page.tsx · repo/d<e &f"]);
  expect(
    assistantSegments(
      '<a href="https://example.com">outer <a> [inner](https://other.com) tail</a> /tmp/demo-app/src/app.ts:42',
      "/tmp/demo-app",
    ),
  ).toEqual(["outer <a> inner tail app.ts · L42"]);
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
    text: "[src/notes.ts](src/notes.ts:42-64) and `test/notes.ts:42-64`",
    expected: ["notes.ts · repo/src · L42–64 and notes.ts · repo/test · L42–64"],
  },
  {
    source: "assistant",
    cwd: undefined,
    text: [
      "[notes.ts](file:///tmp/notes.ts#L42-64) [relative](src/notes.ts#L42-L64)",
      "[web](https://example.com/notes.ts#L42-L64) [notes.ts](/tmp/notes.ts#L64-L42)",
      "`port:42-64`",
      "\n```text\n/tmp/notes.ts:42-64\n```",
    ].join(" "),
    expected: ["notes.ts · L42–64 relative web notes.ts · L64 port:42-64", "/tmp/notes.ts:42-64\n"],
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
    role: "user",
    text: 'Fix <Button\nvariant="outline"> and <Button variant="ghost">',
    expected: ["Fix <Button", ' variant="outline"> and <Button variant="ghost">'],
  },
  {
    role: "user",
    text: '- Fix <Button\n  variant="outline"> click',
    expected: ["Fix <Button", ' variant="outline"> click'],
  },
  {
    role: "user",
    text: 'Fix <Button\nvariant="outline">\n===',
    expected: ["Fix <Button", ' variant="outline">'],
  },
  {
    role: "user",
    text: "- <div>\n    hello\n  </div>\n\n  <!-- next -->",
    expected: [" <div>", "   hello", " </div>", " <!-- next --> "],
  },
  {
    role: "user",
    text: "<div>\nhello\n</div>\n\n<!-- note\nline2 -->",
    expected: ["<div> hello </div> <!-- note line2 -->"],
  },
  {
    role: "assistant",
    text: 'Fix <Button\nvariant="outline"> and <Button variant="ghost">',
    expected: ["Fix  and "],
  },
] as const)("splits $role HTML where rendered lines break: $text", ({ role, text, expected }) => {
  expect(searchableMessageSegments({ role, text, streaming: false })).toEqual(expected);
});

// regression: #56165 find labels `~/` chips from the host's home, as chat shows them
it("labels home-relative chips against the host's home folder", () => {
  expect(
    searchableMessageSegments(
      { role: "assistant", text: "`~/docs/notes.md` `/tmp/docs/notes.md`", streaming: false },
      "/home/acme/alice/repo",
      [],
      undefined,
      undefined,
      "/home/acme/alice",
    ),
  ).toEqual(["notes.md · alice/docs notes.md · tmp/docs"]);
});

it("searches skill chip labels inside table cells as the chat renders them", () => {
  const text = "| $design |\n| --- |\n| Use $design |";
  expect(
    searchableMessageSegments({ role: "assistant", text, streaming: false }, undefined, [
      { name: "design", displayName: "Design" },
    ]),
  ).toEqual(["Design", "Use Design"]);
});

it.each([
  "- Cache the result\n★ Insight ─────\nThe cache is warm.\n─────",
  "1. Cache the result\n   ★ Insight ─────\n   The cache is warm.\n   ─────",
])("hides insight fences that follow a list item: %j", (text) => {
  expect(searchableMessageSegments({ role: "assistant", text, streaming: false })).toEqual([
    "Cache the result",
    "The cache is warm.",
  ]);
});

it("joins soft line breaks when an insight appears only inside a code block", () => {
  const text = "```text\n`★ Insight ─────`\n```\n\nWrapped\nprose.";
  expect(searchableMessageSegments({ role: "assistant", text, streaming: false })).toEqual([
    "`★ Insight ─────`\n",
    "Wrapped prose.",
  ]);
});

it("matches plain-text paragraph and line-break splitting across user and assistant messages", () => {
  expect(searchableMessageSegments({ role: "user", text: "", streaming: false })).toEqual([]);
  expect(
    searchableMessageSegments({
      role: "user",
      text: "\nFirst line\nSecond line\n\n\nNext paragraph: 10:30\n",
      streaming: false,
    }),
  ).toEqual(["First line", " Second line", "Next paragraph: 10:30"]);
  expect(
    searchableMessageSegments({
      role: "user",
      text: "\r\nFirst line\r\nSecond line\r\n\r\n\r\nNext paragraph: 10:30\r\n",
      streaming: false,
    }),
  ).toEqual(["First line", " Second line", "Next paragraph: 10:30"]);
  expect(
    searchableMessageSegments({
      role: "assistant",
      text: "First line\nSecond line\n\nNext paragraph.",
      streaming: false,
    }),
  ).toEqual(["First line Second line", "Next paragraph."]);
  expect(
    searchableMessageSegments(
      {
        role: "assistant",
        text: "Use $design now",
        streaming: false,
      },
      undefined,
      [{ name: "design", displayName: "Design" }],
    ),
  ).toEqual(["Use Design now"]);
  expect(
    searchableMessageSegments({
      role: "assistant",
      text: "First\n\t\nSecond\n\n1.\tItem",
      streaming: false,
    }),
  ).toEqual(["First", "Second", "Item"]);
});

it.each([
  ["Read `x` then\n`y_z` too", ["Read x then", " y_z too"], ["Read x then y_z too"]],
  ["Use `a``b` here", ["Use a``b here"], ["Use a``b here"]],
  ["`a`_b_`c`", ["abc"], ["abc"]],
])("renders identifiers and code spans in %j as chat shows them", (text, user, assistant) => {
  expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual(user);
  expect(searchableMessageSegments({ role: "assistant", text, streaming: false })).toEqual(
    assistant,
  );
});

it.each([
  [
    "[info] build [ok]\n[warn] slow",
    ["[info] build [ok]", " [warn] slow"],
    ["[info] build [ok] [warn] slow"],
  ],
  ["See [docs](x) now", ["See docs now"], ["See docs now"]],
  ["See [docs] now\n\n[docs]: x", ["See docs now"], ["See docs now"]],
  ['Try :codex-followup[Run]{prompt="retry"}', ["Try Run"], ["Try Run"]],
])(
  "keeps literal brackets in %j and still parses links and directives",
  (text, user, assistant) => {
    expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual(user);
    expect(searchableMessageSegments({ role: "assistant", text, streaming: false })).toEqual(
      assistant,
    );
  },
);

it.each([
  ["+12 ms\n-3 ms", ["+12 ms", " -3 ms"], ["+12 ms -3 ms"]],
  ["- 1 item\n+ 2 item", ["1 item", "2 item"], ["1 item", "2 item"]],
  ["-1\n---", ["-1"], ["-1"]],
  ["Total\n-\n5", ["Total", "5"], ["Total", "5"]],
])(
  "keeps signed numbers in %j as text and still parses list and heading markers",
  (text, user, assistant) => {
    expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual(user);
    expect(searchableMessageSegments({ role: "assistant", text, streaming: false })).toEqual(
      assistant,
    );
  },
);

it.each([
  [
    "err: a -> b\nwarn: c | d && e",
    ["err: a -> b", " warn: c | d && e"],
    ["err: a -> b warn: c | d && e"],
  ],
  ["a|b\n-|-\n1|2", ["a", "b", "1", "2"], ["a", "b", "1", "2"]],
  ["a | b\n| --- | --- |\n| 1 | 2 |", ["a", "b", "1", "2"], ["a", "b", "1", "2"]],
  ["a\n> quote", ["a", "quote"], ["a", "quote"]],
  ["a &amp; b", ["a & b"], ["a & b"]],
])(
  "keeps shell operators in %j as text and still parses tables, quotes and entities",
  (text, user, assistant) => {
    expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual(user);
    expect(searchableMessageSegments({ role: "assistant", text, streaming: false })).toEqual(
      assistant,
    );
  },
);

it("skips the hidden delimiter row of a one-column table without pipes", () => {
  expect(
    searchableMessageSegments({ role: "assistant", text: "Name\n:-\nAda", streaming: false }),
  ).toEqual(["Name", "Ada"]);
});

it("keeps inline and prose drive paths as written on a host that cannot open them", () => {
  const message = {
    role: "assistant",
    text: "Open `C:\\work\\app.ts:42`, C:\\work\\.t3\\a.md and `src/app.ts`.",
    streaming: false,
  } as const;
  expect(searchableMessageSegments(message, "/work", [], undefined, false)).toEqual([
    "Open C:\\work\\app.ts:42, C:\\work\\.t3\\a.md and app.ts.",
  ]);
  expect(searchableMessageSegments(message, "/work", [], undefined, true)).toEqual([
    "Open app.ts · C:/work · L42, a.md and app.ts · work/src.",
  ]);
});

it("disambiguates same-named file chips from bare prose paths, reference links, and raw HTML", () => {
  expect(
    assistantSegments(
      "Check /Users/me/repo/web/index.ts and /Users/me/repo/server/index.ts",
      "/Users/me/repo",
    ),
  ).toEqual(["Check index.ts · repo/web and index.ts · repo/server"]);
  expect(
    searchableMessageSegments(
      {
        role: "user",
        text: "Check /Users/me/repo/web/index.ts and /Users/me/repo/server/index.ts",
        streaming: false,
      },
      "/Users/me/repo",
    ),
  ).toEqual(["Check index.ts · repo/web and index.ts · repo/server"]);
  expect(
    searchablePlanSegments(
      "# Plan\nCheck /Users/me/repo/web/index.ts and /Users/me/repo/server/index.ts",
      "/Users/me/repo",
    ),
  ).toEqual(["Plan", "Check index.ts · repo/web and index.ts · repo/server"]);
  expect(
    searchableMessageSegments(
      {
        role: "assistant",
        text: "See C:\\repo\\web\\index.ts and C:\\repo\\server\\index.ts",
        streaming: false,
      },
      "C:\\repo",
      [],
      undefined,
      true,
    ),
  ).toEqual(["See index.ts · repo/web and index.ts · repo/server"]);
  expect(
    searchableMessageSegments(
      {
        role: "assistant",
        text: "See C:\\repo\\web\\index.ts and `src/index.ts`",
        streaming: false,
      },
      "/repo",
      [],
      undefined,
      false,
    ),
  ).toEqual(["See C:\\repo\\web\\index.ts and index.ts"]);
  expect(
    assistantSegments(
      "[index.ts][1] and [index.ts][2]\n\n[1]: /repo/web/index.ts\n[2]: /repo/server/index.ts",
      "/repo",
    ),
  ).toEqual(["index.ts · repo/web and index.ts · repo/server"]);
  expect(
    assistantSegments("See <code>src/index.ts</code> and <code>lib/index.ts</code>", "/repo"),
  ).toEqual(["See index.ts · repo/src and index.ts · repo/lib"]);
  expect(
    assistantSegments(
      "<pre><b><code>src/index.ts</code></b></pre>\n\n<code>lib/index.ts</code>",
      "/repo",
    ),
  ).toEqual(["index.ts · repo/src", "index.ts · repo/lib"]);
  expect(assistantSegments("```\nsrc/index.ts\n```\n\n`lib/index.ts`", "/repo")).toEqual([
    "src/index.ts\n",
    "index.ts",
  ]);
  expect(
    assistantSegments(
      'See <a href="/repo/web/index.ts">index.ts</a> and <a href="/repo/server/index.ts">index.ts</a>',
      "/repo",
    ),
  ).toEqual(["See index.ts · repo/web and index.ts · repo/server"]);
  expect(assistantSegments("See `src/index.ts` and <code>lib/index.ts</code>", "/repo")).toEqual([
    "See index.ts · repo/src and index.ts · repo/lib",
  ]);
  // Media images and linked non-media images do not render as file chips and must not add suffixes.
  expect(
    assistantSegments("![shot](/repo/web/app.png) and [app.png](/repo/server/app.png)", "/repo"),
  ).toEqual([" and app.png"]);
  expect(
    assistantSegments(
      "[![a](/repo/web/index.ts)](/repo/other.ts) and [index.ts](/repo/server/index.ts)",
      "/repo",
    ),
  ).toEqual(["other.ts and index.ts"]);
  expect(
    searchableMessageSegments(
      {
        role: "assistant",
        text: '<picture><source media="(prefers-color-scheme: dark)" srcset="/repo/dark/index.ts"><img src="/repo/light/index.ts"></picture> and [index.ts](/repo/server/index.ts)',
        streaming: false,
      },
      "/repo",
      [],
      "dark",
    ),
  ).toEqual(["index.ts · repo/dark and index.ts · repo/server"]);
});
