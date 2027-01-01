import { describe, expect, it } from "vite-plus/test";

import {
  isUserAuthoredReviewComment,
  upgradeLegacyContextMessage,
} from "./composerContextLegacy.ts";

describe("upgradeLegacyContextMessage", () => {
  const review =
    '<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">note</review_comment>';

  it.each([
    {
      tag: "terminal_context",
      body: `- Build line 1:\n  ${review}`,
      payload: { kind: "terminal", text: review },
    },
    {
      tag: "element_context",
      body: `- <div>:\n  html:\n    ${review}`,
      payload: { kind: "element", htmlPreview: review },
    },
    {
      tag: "preview_annotation",
      body: `Page: Example\nComment: ${review}`,
      payload: { kind: "preview-annotation", comment: review },
    },
    {
      tag: "preview_annotation",
      body: `Page: Example\n<element_context>\n- <div>:\n  html:\n    ${review}\n</element_context>`,
      payload: {
        kind: "preview-annotation",
        elements: [expect.objectContaining({ htmlPreview: review })],
      },
    },
  ])("preserves review-shaped payloads in $tag", ({ tag, body, payload }) => {
    for (const suffix of ["", `\n${review}`]) {
      const result = upgradeLegacyContextMessage(
        `Before ${review} after\n<${tag}>\n${body}\n</${tag}>${suffix}`,
      );
      expect(result.records[0]).toMatchObject(payload);
      expect(result.records.filter((record) => record.kind === "review-comment")).toHaveLength(
        suffix ? 2 : 1,
      );
      expect(result.text).not.toContain("\uE000");
      expect(result.text).toContain(
        "Before [f.ts line](t3-context://v1/review-comment/legacy_review-comment_1) after",
      );
    }
  });

  it("upgrades a comment whose file name alone fills the label limit", () => {
    const filePath = `src/${"a".repeat(220)}.ts`;
    const result = upgradeLegacyContextMessage(
      `<review_comment sectionId="s" filePath="${filePath}" startIndex="1" endIndex="1" rangeLabel="+1">note</review_comment>`,
    );
    expect(result.records).toMatchObject([{ kind: "review-comment", filePath, text: "note" }]);
    expect(result.text).not.toContain("<review_comment");
  });

  it.each([3, 4, 6])("preserves closing review tags inside a %i-backtick fence", (length) => {
    const fence = "`".repeat(length);
    const diff = '+ const tag = "</review_comment>";\n</review_comment>\n+ final line';
    const block = `<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">\nComment\n${fence}diff\n${diff}\n${fence}\n</review_comment>`;
    const result = upgradeLegacyContextMessage(`Before ${block} between ${review} after`);
    expect(result.text).toBe(
      "Before [f.ts line](t3-context://v1/review-comment/legacy_review-comment_1) between [f.ts line](t3-context://v1/review-comment/legacy_review-comment_2) after",
    );
    expect(result.records).toHaveLength(2);
    expect(result.records[0]).toMatchObject({ text: "Comment", diff, fenceLanguage: "diff" });
  });

  it("keeps whitespace in review comment file paths and section ids", () => {
    const text =
      '<review_comment sectionId="file:foo.txt " filePath="foo.txt " startIndex="1" endIndex="1">note</review_comment>';
    expect(upgradeLegacyContextMessage(text).records[0]).toMatchObject({
      filePath: "foo.txt ",
      sectionId: "file:foo.txt ",
    });
  });

  it("does not close a review fence at a shorter backtick run", () => {
    const diff = "```\n</review_comment>\n+ remaining source";
    const text = `<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">\nNote\n\`\`\`\`diff\n${diff}\n\`\`\`\`\n</review_comment>`;
    expect(upgradeLegacyContextMessage(text).records[0]).toMatchObject({ text: "Note", diff });
  });

  it("preserves a review with an unterminated fence", () => {
    const text =
      '<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">\nNote\n```diff\n+ source\n</review_comment>';
    expect(upgradeLegacyContextMessage(text)).toEqual({ text, records: [] });
  });

  it.each([
    `- ${"x".repeat(256)} line 1:\n  output`,
    `- Build line 1:\n  ${"x".repeat(64_001)}`,
    "- Build lines 9-1:\n  output",
    Array.from({ length: 201 }, () => "- Build line 1:\n  output").join("\n"),
  ])("keeps terminal source when conversion exceeds the wire contract", (body) => {
    const text = `Prompt\n<terminal_context>\n${body}\n</terminal_context>`;
    expect(upgradeLegacyContextMessage(text)).toEqual({ text, records: [] });
  });

  it.each(["email@build:7", "@build:7foo", "@build:7.foo"])(
    "does not replace terminal labels embedded in %s",
    (prompt) => {
      const upgraded = upgradeLegacyContextMessage(
        `${prompt}\n<terminal_context>\n- Build line 7:\n  output\n</terminal_context>`,
      );
      expect(upgraded.text).toBe(
        `${prompt}\n\n[Build line 7](t3-context://v1/terminal/legacy_terminal_1)`,
      );
    },
  );

  it.each(["terminal_context", "element_context"])(
    "preserves malformed trailing %s blocks as text",
    (tag) => {
      for (const body of ["partial output", "- Unrecognized header:\n  partial output"]) {
        const text = `message\n<${tag}>\n${body}\n</${tag}>`;
        expect(upgradeLegacyContextMessage(text)).toEqual({ text, records: [] });
      }
    },
  );

  it.each(["terminal_context", "element_context"])(
    "preserves partially parsed %s blocks",
    (tag) => {
      const entry =
        tag === "terminal_context"
          ? "- Build line 7:\n  output"
          : "- <button>:\n  html:\n    <button>Pay</button>";
      for (const body of [
        `unexpected prefix\n${entry}`,
        `${entry}\nunexpected suffix`,
        `${entry}\nunexpected middle\n${entry}`,
        `  orphaned body\n${entry}`,
      ]) {
        const text = `Prompt\n<${tag}>\n${body}\n</${tag}>`;
        expect(upgradeLegacyContextMessage(text)).toEqual({ text, records: [] });
      }
    },
  );

  it.each(["x".repeat(16_001), `note\n\`\`\`diff\n${"+x".repeat(16_001)}\n\`\`\``])(
    "preserves oversized legacy reviews instead of creating dangling references",
    (body) => {
      const text = `<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">${body}</review_comment>`;
      expect(upgradeLegacyContextMessage(text)).toEqual({ text, records: [] });
    },
  );

  it("preserves literal review tokens even beside real review blocks", () => {
    const review =
      '<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">note</review_comment>';
    const upgraded = upgradeLegacyContextMessage(
      `Literal \uE0000\uE000 before ${review} after \uE0007\uE000`,
    );
    expect(upgraded.text).toBe(
      "Literal \uE0000\uE000 before [f.ts line](t3-context://v1/review-comment/legacy_review-comment_1) after \uE0007\uE000",
    );
    expect(upgraded.records).toHaveLength(1);
    const unmatched =
      "Literal \uE0000\uE000 <review_comment>invalid</review_comment> \uE00099\uE000";
    expect(upgradeLegacyContextMessage(unmatched)).toEqual({ text: unmatched, records: [] });
  });

  it("matches complete terminal line ranges rather than numeric prefixes", () => {
    const upgraded = upgradeLegacyContextMessage(
      [
        "Compare @terminal:10 and @terminal:1-2 with @terminal:1",
        "<terminal_context>",
        "- Terminal line 1:",
        "  1 | one",
        "- Terminal line 10:",
        "  10 | ten",
        "- Terminal lines 1-2:",
        "  1 | one",
        "  2 | two",
        "</terminal_context>",
      ].join("\n"),
    );
    expect(upgraded.text).toBe(
      "Compare [Terminal line 10](t3-context://v1/terminal/legacy_terminal_2) and [Terminal lines 1-2](t3-context://v1/terminal/legacy_terminal_3) with [Terminal line 1](t3-context://v1/terminal/legacy_terminal_1)",
    );
  });

  it("preserves Markdown hard breaks while removing legacy context", () => {
    const text = [
      "Line with hard break  ",
      "next",
      "",
      "<terminal_context>",
      "- Build line 7:",
      "  7 | done",
      "</terminal_context>",
    ].join("\n");

    expect(upgradeLegacyContextMessage(text).text).toContain("Line with hard break  \nnext");
  });

  it("binds U+FFFC placeholders to trailing terminal entries in order", () => {
    const text = [
      "Look at ￼ and ￼ please",
      "",
      "<terminal_context>",
      "- Terminal 1 lines 509-510:",
      "  509 | error: boom",
      "  510 |   at main.ts:1",
      "",
      "- Build line 7:",
      "  7 | done",
      "</terminal_context>",
    ].join("\n");
    const upgraded = upgradeLegacyContextMessage(text);
    expect(upgraded.text).toBe(
      "Look at [Terminal 1 lines 509-510](t3-context://v1/terminal/legacy_terminal_1) and [Build line 7](t3-context://v1/terminal/legacy_terminal_2) please",
    );
    expect(upgraded.records).toEqual([
      {
        version: 1,
        contextId: "legacy_terminal_1",
        kind: "terminal",
        label: "Terminal 1 lines 509-510",
        terminalId: "terminal-1",
        terminalLabel: "Terminal 1",
        lineStart: 509,
        lineEnd: 510,
        text: "error: boom\n  at main.ts:1",
      },
      {
        version: 1,
        contextId: "legacy_terminal_2",
        kind: "terminal",
        label: "Build line 7",
        terminalId: "build",
        terminalLabel: "Build",
        lineStart: 7,
        lineEnd: 7,
        text: "done",
      },
    ]);
  });

  it("appends references for terminal entries without placeholders and drops extra placeholders", () => {
    const text = "￼ and ￼\n\n<terminal_context>\n- T line 1:\n  1 | x\n</terminal_context>";
    expect(upgradeLegacyContextMessage(text).text).toBe(
      "[T line 1](t3-context://v1/terminal/legacy_terminal_1) and",
    );
    const noPlaceholder = "hi\n\n<terminal_context>\n- T line 1:\n  1 | x\n</terminal_context>";
    expect(upgradeLegacyContextMessage(noPlaceholder).text).toBe(
      "hi\n\n[T line 1](t3-context://v1/terminal/legacy_terminal_1)",
    );
  });

  it("keeps a URL query intact when placing a later terminal chip", () => {
    const url = "https://example.com/?q=@shell:4&x=1";
    const block = "<terminal_context>\n- shell line 4:\n  okay\n</terminal_context>";
    expect(upgradeLegacyContextMessage(`See ${url} and @shell:4\n\n${block}`).text).toBe(
      `See ${url} and [shell line 4](t3-context://v1/terminal/legacy_terminal_1)`,
    );
  });

  it("ignores path, URL, and colon-prefixed neighbors around inline terminal labels", () => {
    const block = (range: string) =>
      `\n\n<terminal_context>\n- shell ${range}:\n  okay\n</terminal_context>`;
    const ref = (range: string) => `[shell ${range}](t3-context://v1/terminal/legacy_terminal_1)`;
    for (const text of [
      "src/@shell:4",
      "C:\\repo\\@shell:4",
      "https://example.com/@shell:4",
      "foo:@shell:4",
      "@shell:4/path",
      "@shell:4\\path",
    ]) {
      expect(upgradeLegacyContextMessage(`${text}${block("line 4")}`).text).toBe(
        `${text}\n\n${ref("line 4")}`,
      );
    }
    expect(
      upgradeLegacyContextMessage(`See src/@shell:4 and @shell:4${block("line 4")}`).text,
    ).toBe(`See src/@shell:4 and ${ref("line 4")}`);
    for (const [text, range, expected] of [
      ["See @shell:4: it crashed", "line 4", `See ${ref("line 4")}: it crashed`],
      ["(@shell:4)", "line 4", `(${ref("line 4")})`],
      ["Check @shell:4-8, please", "lines 4-8", `Check ${ref("lines 4-8")}, please`],
      ["Check @shell:4.", "line 4", `Check ${ref("line 4")}.`],
      ["Check @shell:4;", "line 4", `Check ${ref("line 4")};`],
      ["Compare before=@shell:4+1", "line 4", `Compare before=${ref("line 4")}+1`],
      [
        "[docs](https://example.com),@shell:4",
        "line 4",
        `[docs](https://example.com),${ref("line 4")}`,
      ],
    ]) {
      expect(upgradeLegacyContextMessage(`${text}${block(range!)}`).text).toBe(expected);
    }
  });

  it("upgrades a trailing element block into element records", () => {
    const text = [
      "fix this",
      "",
      "<element_context>",
      "- <Button> (Button.tsx:12):",
      "  url: http://localhost:3000/checkout",
      "  selector: #pay",
      "  source: src/Button.tsx:12:3",
      "  html:",
      '    <button id="pay">Pay</button>',
      "  styles:",
      "    color: red;",
      "</element_context>",
    ].join("\n");
    const upgraded = upgradeLegacyContextMessage(text);
    expect(upgraded.text).toBe("fix this\n\n[<Button>](t3-context://v1/element/legacy_element_1)");
    expect(upgraded.records).toEqual([
      {
        version: 1,
        contextId: "legacy_element_1",
        kind: "element",
        label: "<Button>",
        pageUrl: "http://localhost:3000/checkout",
        pageTitle: null,
        tagName: "button",
        selector: "#pay",
        htmlPreview: '<button id="pay">Pay</button>',
        componentName: "Button",
        source: { functionName: null, fileName: "src/Button.tsx", lineNumber: 12, columnNumber: 3 },
        styles: "color: red;",
      },
    ]);
  });

  it("keeps every line of a multiline legacy annotation comment", () => {
    const text = [
      "<preview_annotation>",
      "Preview annotation:",
      "Id: ann_2",
      "Page: Checkout",
      "Comment: First instruction",
      "Second instruction",
      "Targets: 1 selected element.",
      "</preview_annotation>",
    ].join("\n");
    const upgraded = upgradeLegacyContextMessage(text);
    expect(upgraded.records[0]).toMatchObject({
      kind: "preview-annotation",
      comment: "First instruction\nSecond instruction",
    });
  });

  it("keeps markup inside a legacy annotation comment", () => {
    const text = [
      "<preview_annotation>",
      "Preview annotation:",
      "Comment: Change this",
      "<div>keep me</div>",
      "and this too",
      "</preview_annotation>",
    ].join("\n");
    expect(upgradeLegacyContextMessage(text).records[0]).toMatchObject({
      comment: "Change this\n<div>keep me</div>\nand this too",
    });
  });

  it("upgrades trailing preview annotation blocks", () => {
    const text = [
      "bigger",
      "",
      "<preview_annotation>",
      "Preview annotation:",
      "Id: ann_1",
      "Page: Checkout",
      "Comment: Make it bigger",
      "Targets: 1 selected element.",
      "Requested visual changes:",
      "- font-size: 12px → 20px",
      "The attached screenshot is the annotated preview crop.",
      "<element_context>",
      "- <button>:",
      "  url: http://localhost:3000/",
      "  selector: #pay",
      "  source: src/Pay.tsx:12:3",
      "  html:",
      "    <button>Pay</button>",
      "</element_context>",
      "</preview_annotation>",
    ].join("\n");
    const upgraded = upgradeLegacyContextMessage(text);
    expect(upgraded.text).toBe(
      "bigger\n\n[Checkout](t3-context://v1/preview-annotation/legacy_preview-annotation_1)",
    );
    expect(upgraded.records).toEqual([
      {
        version: 1,
        contextId: "legacy_preview-annotation_1",
        kind: "preview-annotation",
        label: "Checkout",
        annotationId: "ann_1",
        pageUrl: "http://localhost:3000/",
        pageTitle: "Checkout",
        comment: "Make it bigger",
        targetSummary: "1 selected element.",
        styleChanges: ["font-size: 12px → 20px"],
        elements: [
          {
            pageUrl: "http://localhost:3000/",
            pageTitle: null,
            tagName: "button",
            selector: "#pay",
            htmlPreview: "<button>Pay</button>",
            componentName: null,
            source: {
              functionName: null,
              fileName: "src/Pay.tsx",
              lineNumber: 12,
              columnNumber: 3,
            },
            styles: "",
          },
        ],
      },
    ]);
  });

  it("keeps a literal preview opening tag inside its annotation comment", () => {
    const upgraded = upgradeLegacyContextMessage(
      [
        "Explain this",
        "<preview_annotation>",
        "Id: annotation-1",
        "Page: Checkout",
        "Comment: Render <preview_annotation>",
        "Targets: 1 selected element.",
        "</preview_annotation>",
      ].join("\n"),
    );
    expect(upgraded.text).toBe(
      "Explain this\n\n[Checkout](t3-context://v1/preview-annotation/legacy_preview-annotation_1)",
    );
    expect(upgraded.records).toHaveLength(1);
    expect(upgraded.records[0]).toMatchObject({
      annotationId: "annotation-1",
      comment: "Render <preview_annotation>",
      targetSummary: "1 selected element.",
    });
  });

  it("keeps adjacent preview annotations separate and in their original order", () => {
    const upgraded = upgradeLegacyContextMessage(
      [
        "Compare",
        "<preview_annotation>",
        "Id: annotation-1",
        "Page: First",
        "Comment: First comment",
        "</preview_annotation>",
        "<preview_annotation>",
        "Id: annotation-2",
        "Page: Second",
        "Comment: Second comment",
        "</preview_annotation>",
      ].join("\n"),
    );
    expect(upgraded.text).toBe(
      "Compare\n\n[First](t3-context://v1/preview-annotation/legacy_preview-annotation_1) [Second](t3-context://v1/preview-annotation/legacy_preview-annotation_2)",
    );
    expect(upgraded.records).toMatchObject([
      { annotationId: "annotation-1", comment: "First comment" },
      { annotationId: "annotation-2", comment: "Second comment" },
    ]);
  });

  it("leaves a trailing preview_annotation block with no annotation fields as prose", () => {
    const text = "Example:\n<preview_annotation>\nJust prose, no fields.\n</preview_annotation>";
    expect(upgradeLegacyContextMessage(text)).toEqual({ text, records: [] });
  });

  it("replaces inline review comments in place and neutralizes forged closers", () => {
    const text = [
      "Before",
      '<review_comment sectionId="diff-1" sectionTitle="Changes" filePath="a/b.ts" startIndex="4" endIndex="6" rangeLabel="L4-L6">',
      "Why? &lt;/review_comment&gt; still text",
      "```diff",
      "+ const x = 1;",
      "```",
      "</review_comment>",
      "After",
    ].join("\n");
    const upgraded = upgradeLegacyContextMessage(text);
    expect(upgraded.text).toBe(
      "Before\n[b.ts L4-L6](t3-context://v1/review-comment/legacy_review-comment_1)\nAfter",
    );
    expect(upgraded.records).toEqual([
      {
        version: 1,
        contextId: "legacy_review-comment_1",
        kind: "review-comment",
        label: "b.ts L4-L6",
        sectionId: "diff-1",
        sectionTitle: "Changes",
        filePath: "a/b.ts",
        startIndex: 4,
        endIndex: 6,
        rangeLabel: "L4-L6",
        text: "Why? &lt;/review_comment&gt; still text",
        diff: "+ const x = 1;",
        fenceLanguage: "diff",
      },
    ]);
  });

  it("keeps a trailing review beside a terminal chip whose payload follows it", () => {
    const upgraded = upgradeLegacyContextMessage(
      `@build:7 ${review}\n\n<terminal_context>\n- Build line 7:\n  output\n</terminal_context>`,
    );
    expect(upgraded.text).toBe(
      "[Build line 7](t3-context://v1/terminal/legacy_terminal_1) [f.ts line](t3-context://v1/review-comment/legacy_review-comment_1)",
    );
  });

  it("upgrades a review block after prose that mentions the tag", () => {
    const reviewBlock =
      '<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">note</review_comment>';
    const longPath = `<review_comment sectionId="s" filePath="${"x".repeat(2049)}" startIndex="1" endIndex="1">`;
    for (const mention of ["<review_comment>", "<review_comment", longPath]) {
      const upgraded = upgradeLegacyContextMessage(`Handle ${mention} tags:\n\n${reviewBlock}`);
      expect(upgraded.text).toBe(
        `Handle ${mention} tags:\n\n[f.ts line](t3-context://v1/review-comment/legacy_review-comment_1)`,
      );
      expect(upgraded.records).toMatchObject([{ filePath: "f.ts", text: "note" }]);
    }
  });

  it("keeps a quoted Markdown code block inside a file comment excerpt", () => {
    const excerpt = ["Example:", "```ts", "const x = 1;", "```", "After"];
    const message = [
      '<review_comment sectionId="file:README.md" sectionTitle="File comment" filePath="README.md" startIndex="0" endIndex="4" rangeLabel="1 to 5">',
      "Check example",
      "````md",
      ...excerpt,
      "````",
      "</review_comment>",
    ].join("\n");
    expect(upgradeLegacyContextMessage(message).records[0]).toMatchObject({
      text: "Check example",
      diff: excerpt.join("\n"),
      fenceLanguage: "md",
    });
  });

  it("ignores inline triple backticks inside legacy review comment bodies", () => {
    const comment = "Use ```ts``` here and keep the rest";
    const cases = [
      {
        body: `\n${comment}\n\n\`\`\`diff\n+ const x = 1;\n\`\`\`\n`,
        text: comment,
        diff: "+ const x = 1;",
        fenceLanguage: "diff",
      },
      {
        body: `\r\n${comment}\r\n\r\n\`\`\`diff\r\n+ const x = 1;\r\n+ const y = 2;\r\n\`\`\`\r\n`,
        text: comment,
        diff: "+ const x = 1;\r\n+ const y = 2;",
        fenceLanguage: "diff",
      },
      {
        body: "\n```ts``` inline at line start\n\n```diff\n+ const x = 1;\n```\n",
        text: "```ts``` inline at line start",
        diff: "+ const x = 1;",
        fenceLanguage: "diff",
      },
      {
        body: "\nUse ````ts```` here\n\n````diff\n```\n+ const x = 1;\n````\n",
        text: "Use ````ts```` here",
        diff: "```\n+ const x = 1;",
        fenceLanguage: "diff",
      },
      {
        body: "\nnote\n``` diff\n+x\n```\n",
        text: "note",
        diff: "+x",
        fenceLanguage: "diff",
      },
      {
        body: "\n```ts``` inline at line start\n",
        text: "```ts``` inline at line start",
        diff: "",
        fenceLanguage: "diff",
      },
      {
        body: "\nnote\n```diff\n+x\n````\n",
        text: "note",
        diff: "+x",
        fenceLanguage: "diff",
      },
      {
        body: "\nUse this instead: ```ts\nconst y = 1;\n```\n```diff\n@@ -0,0 +1,1 @@\n+const x = 1;\n```\n",
        text: "Use this instead: ```ts\nconst y = 1;\n```",
        diff: "@@ -0,0 +1,1 @@\n+const x = 1;",
        fenceLanguage: "diff",
      },
    ];
    for (const { body, ...expected } of cases) {
      const upgraded = upgradeLegacyContextMessage(
        `<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">${body}</review_comment>`,
      );
      expect(upgraded.records[0]).toMatchObject(expected);
    }
  });

  it("handles the combined legacy send order: terminal, element, preview, review", () => {
    const text = [
      "See ￼",
      '<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">',
      "note",
      "```diff",
      "+x",
      "```",
      "</review_comment>",
      "",
      "<terminal_context>",
      "- T line 1:",
      "  1 | a",
      "</terminal_context>",
      "",
      "<element_context>",
      "- <div>:",
      "  url: http://x/",
      "</element_context>",
      "",
      "<preview_annotation>",
      "Preview annotation:",
      "Id: p1",
      "Page: P",
      "</preview_annotation>",
    ].join("\n");
    const upgraded = upgradeLegacyContextMessage(text);
    expect(upgraded.text).toBe(
      [
        "See [T line 1](t3-context://v1/terminal/legacy_terminal_1)",
        "[f.ts line](t3-context://v1/review-comment/legacy_review-comment_1)",
        "",
        "[<div>](t3-context://v1/element/legacy_element_1) [P](t3-context://v1/preview-annotation/legacy_preview-annotation_1)",
      ].join("\n"),
    );
    expect(upgraded.records.map((record) => record.contextId)).toEqual([
      "legacy_terminal_1",
      "legacy_element_1",
      "legacy_preview-annotation_1",
      "legacy_review-comment_1",
    ]);
  });
});

describe("isUserAuthoredReviewComment", () => {
  it("distinguishes PR selections and reidentified selections from generated context and findings", () => {
    const selection = {
      id: "review-comment_pull-request-selection-apps-demo-src-1234567890abcdef",
      sectionId: "pull-request:42",
      diff: "@@ -7,1 +7,1 @@\n-const retryLimit = 2;\n+const retryLimit = 4;",
    };
    expect(isUserAuthoredReviewComment(selection)).toBe(true);
    expect(
      isUserAuthoredReviewComment({
        ...selection,
        id: "550e8400-e29b-41d4-a716-446655440000",
      }),
    ).toBe(true);
    expect(
      isUserAuthoredReviewComment({
        ...selection,
        contextId: "550e8400-e29b-41d4-a716-446655440001",
        pullRequest: { number: 42 },
      }),
    ).toBe(false);
    for (const id of [
      "pull-request-finding:PRRT_123",
      "review-comment_pull-request-finding-PRRT_123-1234567890abcdef",
    ]) {
      expect(isUserAuthoredReviewComment({ ...selection, id, diff: "" })).toBe(false);
      expect(isUserAuthoredReviewComment({ ...selection, id })).toBe(false);
    }
  });
});
