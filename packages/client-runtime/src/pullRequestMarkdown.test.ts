import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  makePullRequestMediaKindAtom,
  splitPullRequestBody,
  type PullRequestBodySegment,
} from "./pullRequestMarkdown.ts";
import {
  changeRequestReferenceAutolinker,
  resolveChangeRequestMediaUrl,
  resolveRelativeArtifactLink,
} from "./pullRequestReferences.ts";

const definitionParser = unified().use(remarkParse).use(remarkGfm);

// The finder a client passes: each first definition, joined onto one line out of its quote.
const split = (body: string) =>
  splitPullRequestBody(body, (markdown) => {
    const definitions = new Map<string, string>();
    const visit = (node: Root | RootContent, quotes: number) => {
      if (node.type === "definition" && !definitions.has(node.identifier)) {
        const wrap = new RegExp(`(?:\\r\\n|\\r|\\n)(?:[ \\t]*>){0,${quotes}}[ \\t]*`, "gu");
        const source = markdown.slice(node.position?.start.offset, node.position?.end.offset);
        definitions.set(node.identifier, source.replace(wrap, " "));
      }
      if ("children" in node) {
        for (const child of node.children)
          visit(child, quotes + (node.type === "blockquote" ? 1 : 0));
      }
    };
    visit(definitionParser.parse(markdown), 0);
    return [...definitions.values()];
  });

describe("pull request body segmentation", () => {
  it("lifts a GitHub upload without guessing its type and keeps the prose around it", () => {
    expect(
      split(
        "Before\n\nhttps://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456\n\nAfter",
      ),
    ).toEqual([
      { id: "markdown:0", kind: "markdown", text: "Before", sourceOffset: 0 },
      {
        id: "attachment:1",
        kind: "attachment",
        url: "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456",
        media: "unknown",
      },
      { id: "markdown:2", kind: "markdown", text: "After", sourceOffset: 89 },
    ]);
    expect(split("https://github.com/owner/repo/assets/45952064/1a1842fb")).toEqual([
      {
        id: "attachment:0",
        kind: "attachment",
        url: "https://github.com/owner/repo/assets/45952064/1a1842fb",
        media: "unknown",
      },
    ]);
  });

  it("leaves the type of a linked GitHub upload unresolved", () => {
    const upload =
      "https://github.com/user-attachments/assets/f619ea9d-112c-400b-b1db-8c8d5d2357cc";
    expect(split(`[Native iPhone caption playback](${upload})`)).toEqual([
      {
        id: "attachment:0",
        kind: "attachment",
        url: upload,
        media: "unknown",
        label: "Native iPhone caption playback",
      },
    ]);
  });

  it("places each prose run at its offset in the body, including inside a media table", () => {
    const body =
      '\n\n- [ ] Before\r\n\nhttps://example.com/shot.png\n\n\n<video controls>\n  <source src="https://example.com/a.mp4">\n</video>\n    - [ ] code\n- [x] After\n\r\n<table>\r\n<tr><td>\r\n\r\n- [ ] In a cell\r\n\r\n</td><td>\r\n\r\nhttps://example.com/b.mp4\r\n\r\n</td></tr>\r\n</table>\r\n- [ ] Last\n';
    type Prose = Extract<PullRequestBodySegment, { kind: "markdown" }>;
    const prose = (segments: ReadonlyArray<PullRequestBodySegment>): Prose[] =>
      segments.flatMap((segment) =>
        segment.kind === "markdown"
          ? [segment]
          : segment.kind === "table"
            ? segment.rows.flat().flatMap((cell) => prose(cell.segments))
            : [],
      );
    const runs = prose(split(body));
    expect(runs.map((segment) => segment.text)).toEqual([
      "- [ ] Before",
      "    - [ ] code\n- [x] After",
      "- [ ] In a cell",
      "- [ ] Last",
    ]);
    for (const segment of runs) {
      expect(body.slice(segment.sourceOffset, segment.sourceOffset + segment.text.length)).toBe(
        segment.text,
      );
    }
  });

  it("reads the source out of a video tag, including a multi-line one", () => {
    expect(
      split('<video controls>\n  <source src="https://example.com/a.webm">\n</video>'),
    ).toEqual([
      {
        id: "attachment:0",
        kind: "attachment",
        url: "https://example.com/a.webm",
        media: "video",
      },
    ]);
    for (const body of [
      '<video src="https://example.org/right.mp4" data-src="https://example.org/wrong.mp4"></video>',
      '<video data-src="https://example.org/wrong.mp4" src="https://example.org/right.mp4"></video>',
    ]) {
      expect(split(body)).toEqual([
        {
          id: "attachment:0",
          kind: "attachment",
          url: "https://example.org/right.mp4",
          media: "video",
        },
      ]);
    }
    expect(split("<video src=https://example.org/demo.mp4?token=abc></video>")).toEqual([
      {
        id: "attachment:0",
        kind: "attachment",
        url: "https://example.org/demo.mp4?token=abc",
        media: "video",
      },
    ]);
    for (const [body, url] of [
      [
        '<video src="https://example.org/a.mp4?x=1&amp;y=2"></video>',
        "https://example.org/a.mp4?x=1&y=2",
      ],
      [
        '<video><source src="https://example.org/a.mp4?x=1&#38;y=2&#x26;z=3"></video>',
        "https://example.org/a.mp4?x=1&y=2&z=3",
      ],
      [
        '<video src="https://example.org/a.mp4?x=1&amp;amp;y=2"></video>',
        "https://example.org/a.mp4?x=1&amp;y=2",
      ],
    ] as const) {
      expect(split(body)).toEqual([
        {
          id: "attachment:0",
          kind: "attachment",
          url,
          media: "video",
        },
      ]);
    }
    const dataSrcOnly = '<video data-src="https://example.org/wrong.mp4"></video>';
    expect(split(dataSrcOnly)).toEqual([
      { id: "markdown:0", kind: "markdown", text: dataSrcOnly, sourceOffset: 0 },
    ]);
  });

  it("skips commented-out sources inside a video tag", () => {
    const hidden = '<source src="https://example.org/before.mp4">';
    const url = "https://example.org/after.mp4";
    expect(split(`<video controls><!-- ${hidden} --><source src="${url}"></video>`)).toEqual([
      { id: "attachment:0", kind: "attachment", url, media: "video" },
    ]);
    const body = `<video><!--\n${hidden}\n--></video>`;
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("leaves the img tag GitHub writes for a dropped image as markdown", () => {
    const body =
      '<img width="1414" alt="image" src="https://github.com/user-attachments/assets/7195f963-51a9-4331-be74-3e06be760422" />';
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("leaves an ordinary link alone, whether it is bare or written as markdown", () => {
    const body = "https://example.com/page\n\n[the docs](https://example.com/docs)";
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("never lifts a link inside fenced code out of it", () => {
    const body = "```\nhttps://example.com/demo.mp4\n```";
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
    // A ``` four columns in is code under a top-level fence, but in a list item it closes a block
    // when within three columns of the item's content, and further in it is code.
    for (const code of [
      "  ```md\n\t```\nhttps://example.com/sample.mp4\n  ```",
      "- List\n\n  ```md\n  https://example.com/sample.mp4\n\t```",
      "- List\n\n  ```md\n  https://example.com/sample.mp4\n    ```",
      "- List\n\n  ```md\n\t\t```\n  https://example.com/sample.mp4\n  ```",
      "- List\n\n  ```md\n  https://example.com/sample.mp4\n\t\t```",
      "10. List\n\n    ```md\n\t\t```\n\t```",
      "- List\n\n\t\t```md\n\t\thttps://example.com/sample.mp4\n\t\t```\n\t\tmore code",
      "- ```md\n  x\n    ```\n  text\n  ```",
    ]) {
      expect(split(`${code}\n\nhttps://example.com/demo.mp4`)).toEqual([
        { id: "markdown:0", kind: "markdown", text: code, sourceOffset: 0 },
        {
          id: "attachment:1",
          kind: "attachment",
          url: "https://example.com/demo.mp4",
          media: "video",
        },
      ]);
    }
  });

  // GitHub keeps CRLF in a body written in its web editor.
  it("recognizes fences in a body with CRLF line endings", () => {
    const body = "```\r\nhttps://example.com/demo.mp4\r\n```";
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("closes a CRLF fence, so a video after it still lifts out", () => {
    const code = '```html\r\n<video src="https://example.com/example.mp4"></video>\r\n```';
    expect(split(`${code}\r\n\r\nhttps://example.com/demo.mp4\r\n`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: code, sourceOffset: 0 },
      {
        id: "attachment:1",
        kind: "attachment",
        url: "https://example.com/demo.mp4",
        media: "video",
      },
    ]);
  });

  it("splits a lone-CR body into lines, so a video after its fence still lifts out", () => {
    const crLines = ["```text", "https://example.com/sample.mp4", "```"];
    const crBody = [...crLines, "", "https://example.com/actual.mp4", "", "- [ ] Done"].join("\r");
    expect(split(crBody)).toEqual([
      { id: "markdown:0", kind: "markdown", text: crLines.join("\n"), sourceOffset: 0 },
      {
        id: "attachment:1",
        kind: "attachment",
        url: "https://example.com/actual.mp4",
        media: "video",
      },
      {
        id: "markdown:2",
        kind: "markdown",
        text: "- [ ] Done",
        sourceOffset: crBody.indexOf("- [ ] Done"),
      },
    ]);
  });

  it("keeps a fence opened on a list marker in the list, closing it on its close or dedent", () => {
    const actual = {
      id: "attachment:1",
      kind: "attachment",
      url: "https://example.com/actual.mp4",
      media: "video",
    };
    const listCode = "- ```text\n  https://example.com/sample.mp4\n  ```";
    expect(split(`${listCode}\n\nhttps://example.com/actual.mp4`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: listCode, sourceOffset: 0 },
      actual,
    ]);
    const unclosed = "1. ```text\n   https://example.com/sample.mp4";
    expect(split(`${unclosed}\nhttps://example.com/actual.mp4`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: unclosed, sourceOffset: 0 },
      actual,
    ]);
    const tabbed = "- ```text\n\tcode()\n  https://example.com/sample.mp4\n  ```";
    expect(split(`${tabbed}\n\nhttps://example.com/actual.mp4`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: tabbed, sourceOffset: 0 },
      actual,
    ]);
    const deepCloser = "- ```text\n\t\t```\n  https://example.com/sample.mp4\n  ```";
    expect(split(`${deepCloser}\n\nhttps://example.com/actual.mp4`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: deepCloser, sourceOffset: 0 },
      actual,
    ]);
    expect(split("- ```js`x\n\n  https://example.com/actual.mp4")).toEqual([
      { id: "markdown:0", kind: "markdown", text: "- ```js`x", sourceOffset: 0 },
      actual,
    ]);
    const shown = "```markdown\n- ```\nhttps://example.com/sample.mp4\n```";
    expect(split(`${shown}\n\nhttps://example.com/actual.mp4`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: shown, sourceOffset: 0 },
      actual,
    ]);
  });

  it.each([
    ["list marker", "\t- ~~~", "   "],
    ["no list marker", "\t~~~", ""],
    ["complete example", "Intro\n\n\t- ~~~\n\t  https://example.com/a.mp4\n\t  ~~~", ""],
    ["BOM before prose", "\uFEFFIntro\n\n\t- ~~~", "   "],
    ["BOM before example", "\uFEFF\t~~~", ""],
    ["BOM before a large example", `\uFEFF\t~~~\n\t${"a".repeat(17_000)}`, ""],
    ["a long setext heading", `${"a".repeat(17_000)}\n===\n\t~~~`, ""],
    ["a long closed HTML comment", `<!--\n${"a".repeat(17_000)}\n-->\n\t~~~`, ""],
    ["long description before example", `${"Release notes.\n\n".repeat(1100)}\t~~~`, ""],
    ["long CRLF description", `${"Release notes.\r\n\r\n".repeat(1000)} \t- \`\`\``, "   "],
    ["a single long paragraph", `${"a".repeat(17_000)}\n\n\t~~~`, ""],
    ["a large closed fence", `\`\`\`\n${"a".repeat(17_000)}\n\`\`\`\n\n\t~~~`, ""],
    [
      "an example immediately after a large fence",
      `\`\`\`\n${"a".repeat(17_000)}\n\`\`\`\n\t~~~`,
      "",
    ],
    [
      "two large examples",
      [1, 2].map(() => `\t~~~\n\t${"a".repeat(8500)}`).join("\n\nIntro\n\n"),
      "",
    ],
    ["a long list with a dedented example", `${"100. Item\n".repeat(1700)}\n\t~~~`, ""],
  ])("lifts a video after a tab-indented example with %s", (_, code, indent) => {
    const segments = splitPullRequestBody(
      `${code}\n\n${indent}https://example.com/demo.mp4`,
      () => [],
    );
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "attachment"]);
    expect(segments[0]).toMatchObject({ text: code });
    expect(segments[1]).toMatchObject({ url: "https://example.com/demo.mp4", media: "video" });
  });

  it.each([
    ["ordered parent", "1. Step\n\t- ```sh\n\t  run\n\t  ```"],
    ["bullet parent", "- List\n\t- ~~~\n\t  code\n\t  ~~~"],
    ["blank after parent", "- List\n\n\t- ~~~\n\t  code\n\t  ~~~"],
  ])("lifts a video after a real tab-indented nested list fence (%s)", (_, code) => {
    const segments = splitPullRequestBody(`${code}\n\nhttps://example.com/demo.mp4`, () => []);
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "attachment"]);
    expect(segments[0]).toMatchObject({ text: code });
    expect(segments[1]).toMatchObject({ url: "https://example.com/demo.mp4", media: "video" });
  });

  it("only lets a list starting at 1 open a fence inside prose", () => {
    const splitSegments = (body: string) => splitPullRequestBody(body, () => []);
    const body = "Intro\n2. ~~~\n   https://example.com/demo.mp4";
    for (const candidate of [
      body,
      "Release notes.\n\n".repeat(1100) + body,
      body.replace("Intro", "a".repeat(17_000)),
      "a".repeat(17_000) + "\n\n" + "Intro\n2. ~~~\n\n".repeat(32) + body,
    ]) {
      const segments = splitSegments(candidate);
      expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "attachment"]);
      expect(segments[1]).toMatchObject({ url: "https://example.com/demo.mp4", media: "video" });
    }
    for (const code of [
      body.replace("2.", "1."),
      body.replace("Intro\n", "Intro\n\n"),
      body.replace("Intro", "# Intro"),
      body.replace("Intro", "1. Item\ncontinuation"),
      body.replace("Intro", "| Header |\n| --- |\n| Value |"),
    ]) {
      expect(splitSegments(code)).toEqual([
        { id: "markdown:0", kind: "markdown", text: code, sourceOffset: 0 },
      ]);
    }
  });

  it("does not let a different fence marker close an open fence", () => {
    const body = "```\n~~~\nhttps://example.com/demo.mp4\n```";
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("does not close a fence opened at the margin on a tab-indented marker", () => {
    const code = "```\n\t```\nhttps://example.com/sample.mp4\n```";
    expect(split(`${code}\n\nhttps://example.com/demo.mp4`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: code, sourceOffset: 0 },
      {
        id: "attachment:1",
        kind: "attachment",
        url: "https://example.com/demo.mp4",
        media: "video",
      },
    ]);
    const listCode = "- List\n\n\t```md\n  https://example.com/sample.mp4\n\t```";
    expect(split(`${listCode}\n\nhttps://example.com/demo.mp4`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: listCode, sourceOffset: 0 },
      {
        id: "attachment:1",
        kind: "attachment",
        url: "https://example.com/demo.mp4",
        media: "video",
      },
    ]);
  });

  it("keeps a video tag that shares its line with prose as markdown", () => {
    const body = 'Before <video src="https://example.com/a.mp4"></video> after';
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
    const captioned = '<video src="https://example.com/a.mp4"></video> Before the fix\n\nIt opens.';
    expect(split(`${captioned}\n\n<video src="https://example.com/b.mp4"></video>`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: captioned, sourceOffset: 0 },
      { id: "attachment:1", kind: "attachment", url: "https://example.com/b.mp4", media: "video" },
    ]);
  });

  it("treats an info-string fence as a nested opener, not a close", () => {
    const body = "```\n```javascript\nhttps://example.com/demo.mp4\n```";
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("does not open a fence on a line of inline triple-backtick code", () => {
    const code = "```\nhttps://example.com/b.png\n```";
    expect(
      split(`\`\`\`npm test\`\`\` passes.\n\nhttps://example.com/demo.mp4\n\n${code}`),
    ).toEqual([
      { id: "markdown:0", kind: "markdown", text: "```npm test``` passes.", sourceOffset: 0 },
      {
        id: "attachment:1",
        kind: "attachment",
        url: "https://example.com/demo.mp4",
        media: "video",
      },
      { id: "markdown:2", kind: "markdown", text: code, sourceOffset: 54 },
    ]);
    const multilineSpan = "```foo`\nhttps://example.com/demo.mp4\nbar```";
    expect(split(multilineSpan)).toEqual([
      { id: "markdown:0", kind: "markdown", text: multilineSpan, sourceOffset: 0 },
    ]);
  });

  it("keeps media inside a multiline code span literal", () => {
    const code = "Use `example\nhttps://example.test/example.mp4\nend`.";
    const recording = "https://example.test/recording.mp4";
    expect(split(`${code}\n\n${recording}`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: code, sourceOffset: 0 },
      { id: "attachment:1", kind: "attachment", url: recording, media: "video" },
    ]);
    const attachments = (body: string) =>
      split(body).filter((segment) => segment.kind === "attachment");
    expect(
      attachments('Use `example\n<video src="https://example.test/a.mp4"></video>\nend`.'),
    ).toEqual([]);
    // A line of no-break space is paragraph text, not the blank line that would end the span.
    expect(attachments("Use `example\n \nhttps://example.test/a.mp4\nend`.")).toEqual([]);
    expect(attachments("A \\` tick, then `code\nhttps://example.test/a.mp4\nend`.")).toEqual([]);
    expect(attachments(`${"Release notes.\n\n".repeat(1100)}${code}`)).toEqual([]);
  });

  it("still lifts media next to code spans that do not reach it", () => {
    const videos = (body: string) =>
      split(body).filter((segment) => segment.kind === "attachment").length;
    const closed = Array.from(
      { length: 100 },
      (_, step) => `Use \`example ${step}\`.\nhttps://example.test/${step}.mp4`,
    );
    expect(videos(closed.join("\n"))).toBe(100);
    expect(videos("Use `example\nhttps://example.test/a.mp4\nend.")).toBe(1);
    // A heading ends on its line, so its backtick cannot open a span over the next one.
    expect(videos("# Title `a\nhttps://example.test/a.mp4\nb` c")).toBe(1);
    // The link is lifted with its label, so its backtick opens nothing in what follows.
    const lifted = "[`first](https://example.test/first.mp4)\nUse ``example``";
    expect(videos(`${lifted}\nhttps://example.test/second.mp4\nend\``)).toBe(2);
  });

  it("leaves an indented code line alone even when it is only a video link", () => {
    const body = "    https://example.com/demo.mp4";
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("does not open a backtick fence whose info string holds a backtick", () => {
    const upload =
      "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456";
    const prose = "``` and ` are handled differently now.";
    const code = "```\nhttps://example.com/demo.mp4\n```";
    expect(split(`${prose}\n\n${upload}\n\n${code}`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: prose, sourceOffset: 0 },
      { id: "attachment:1", kind: "attachment", url: upload, media: "unknown" },
      { id: "markdown:2", kind: "markdown", text: code, sourceOffset: 121 },
    ]);
    for (const literal of [
      "```foo`\nhttps://example.com/demo.mp4\nbar```",
      "~~~ `ts`\nhttps://example.com/demo.mp4\n~~~",
    ]) {
      expect(split(literal)).toEqual([
        { id: "markdown:0", kind: "markdown", text: literal, sourceOffset: 0 },
      ]);
    }
  });

  it("never lifts media out of an HTML comment, while lifting media after it", () => {
    const visible = {
      id: "attachment:1",
      kind: "attachment",
      url: "https://example.org/visible.mp4",
      media: "video",
    };
    // A fence inside a comment is hidden too, so it must not open a code block.
    const comment = [
      "<!--",
      "https://example.org/hidden.mp4",
      '<video src="https://example.org/hidden-tag.mp4"></video>',
      "```",
      "-->",
    ].join("\n");
    for (const hidden of [comment, "<!-- template hint -->"]) {
      expect(split(`${hidden}\n\nhttps://example.org/visible.mp4`)).toEqual([
        { id: "markdown:0", kind: "markdown", text: hidden, sourceOffset: 0 },
        visible,
      ]);
    }
  });

  it("leaves an unclosed video tag as prose without eating the rest of the body", () => {
    const body = ['<video src="https://example.com/a.mp4">', "still prose", "more prose"].join(
      "\n",
    );
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("hides media in a comment that opens after prose, and only there", () => {
    const old = "https://example.org/old.mp4";
    const live = { id: "attachment:1", kind: "attachment", url: old, media: "video" };
    for (const hidden of [old, `TODO\n${old}`, `<video src="${old}"></video>`]) {
      const comment = `Release preview <!--\n${hidden}\n-->`;
      expect(split(`${comment}\n\nhttps://example.org/new.mp4`)).toEqual([
        { id: "markdown:0", kind: "markdown", text: comment, sourceOffset: 0 },
        { ...live, url: "https://example.org/new.mp4" },
      ]);
    }
    // A comment that ends with its list item, without a closer, hides nothing after the item.
    const item = "- <!--\n  <video controls></video>";
    expect(split(`${item}\n\n${old}`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: item, sourceOffset: 0 },
      live,
    ]);
    // A code span, an escape, a closed comment or a heading that ends the paragraph: no comment.
    for (const [prose, after] of [
      ["Preview `<!--`", "-->"],
      [String.raw`Preview \<!--`, "-->"],
      ["Preview <!-- note -->", "-->"],
      ["Preview <!--", "# Heading -->"],
    ] as const) {
      expect(split(`${prose}\n${old}\n${after}`)).toEqual([
        { id: "markdown:0", kind: "markdown", text: prose, sourceOffset: 0 },
        live,
        { id: "markdown:2", kind: "markdown", text: after, sourceOffset: prose.length + 29 },
      ]);
    }
  });

  it("asks for no parse of a body whose unclosed openers would make it slow", () => {
    const old = "https://example.org/old.mp4";
    const run = `Preview ${"<!-- ".repeat(3000)}`;
    const heading = "# Heading -->";
    const comment = `Note <!--\n${old}\n-->`;
    // Only a parse can hide the second video, so lifting it shows that none ran.
    const body = `${run}\n${old}\n${heading}\n\n${comment}`;
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: run.trimEnd(), sourceOffset: 0 },
      { id: "attachment:1", kind: "attachment", url: old, media: "video" },
      {
        id: "markdown:2",
        kind: "markdown",
        text: `${heading}\n\nNote <!--`,
        sourceOffset: run.length + old.length + 2,
      },
      { id: "attachment:3", kind: "attachment", url: old, media: "video" },
      { id: "markdown:4", kind: "markdown", text: "-->", sourceOffset: body.length - 3 },
    ]);
  });

  it("hides media in a comment after a list item with an HTML block", () => {
    const old = "https://example.org/old.mp4";
    const item = `- a\n  <div>x</div>\n- Example <!--\n${old}\n-->\n`;
    // The lookup keeps an item's HTML open to the blank line. Ending it with the item would spend
    // the parse budget on short pieces, or leave the comment in a piece too long to parse.
    expect(split(`${item.repeat(33)}\n${"x".repeat(15_000)}`)).toHaveLength(1);
    for (const html of ["<div>x</div>", "<div>"]) {
      const fence = `~~~text\n\n${"x".repeat(17_000)}\n~~~`;
      expect(split(`- a\n  ${html}\n- Example <!--\n${old}\n-->\n${fence}`), html).toHaveLength(1);
    }
  });

  it("hides media in a comment after many short paragraphs with any line ending", () => {
    const old = "https://example.org/old.mp4";
    for (const eol of ["\n", "\r"]) {
      const paragraphs = Array.from({ length: 400 }, () => "text <!").join(eol + eol);
      const body = `${paragraphs}${eol}${eol}Prose <!--${eol}${old}${eol}-->`;
      const media = split(body).filter((segment) => segment.kind === "attachment");
      expect(media, JSON.stringify(eol)).toEqual([]);
    }
  });

  it("settles a comment without spending the parse budget of a later code span", () => {
    const old = "https://example.org/old.mp4";
    const opener = String.raw`Preview \<!--`;
    // Past the budget's size the body parses in pieces, and the example fills the budget alone.
    const example = `${"x".repeat(16320)} Example \`\nhttps://example.org/new.mp4\n\``;
    expect(split(`${opener}\n${old}\n\n${example}`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: opener, sourceOffset: 0 },
      { id: "attachment:1", kind: "attachment", url: old, media: "video" },
      {
        id: "markdown:2",
        kind: "markdown",
        text: example,
        sourceOffset: opener.length + old.length + 3,
      },
    ]);
  });

  it.each([
    ["a whitespace run inside a line", `a${" ".repeat(1_000_000)}b`],
    ["a run of unclosed video tags", `${"<video ".repeat(150_000)}</video>`],
    ["a run of backticks before a line separator", `${"`".repeat(100_000)}\u2028x`],
  ])("splits %s in one pass", (_case, body) => {
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("refuses a non-http source rather than making a link out of it", () => {
    const body = '<video src="javascript:alert(1)"></video>';
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });
});

describe("extensionless pull request media", () => {
  it.effect.each([
    [206, "image/png", "image"],
    [206, "video/mp4", "video"],
    [200, "text/html", null],
    [404, "image/png", null],
  ] as const)("classifies HTTP %i with Content-Type %s", ([status, contentType, kind]) =>
    Effect.gen(function* () {
      const cancel = vi.fn();
      const fetchMedia = vi.fn(
        async () =>
          new Response(new ReadableStream({ cancel }), {
            status,
            headers: { "content-type": contentType },
          }),
      );
      const url = "https://environment.test/api/assets/signed/upload";
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const atom = makePullRequestMediaKindAtom(fetchMedia)(url);
      expect(yield* AtomRegistry.getResult(registry, atom)).toBe(kind);
      expect(fetchMedia).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          headers: { Range: "bytes=0-0" },
        }),
      );
      expect(cancel).toHaveBeenCalledOnce();
    }),
  );
});

describe("reference links around lifted media", () => {
  const recording =
    "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456";
  const parser = unified().use(remarkParse).use(remarkGfm);
  const prose = (segments: ReadonlyArray<PullRequestBodySegment>): string[] =>
    segments.flatMap((segment) =>
      segment.kind === "markdown"
        ? [segment.text]
        : segment.kind === "table"
          ? segment.rows.flat().flatMap((cell) => prose(cell.segments))
          : [],
    );
  // Each segment renders as its own document; the first definition of a label wins, as in mdast-util-to-hast.
  const referenceLinks = (body: string) =>
    prose(split(body)).flatMap((text) => {
      const definitions = new Map<string, string>();
      const references: Array<{ identifier: string; text: string }> = [];
      const visit = (node: Root | RootContent) => {
        if (node.type === "definition" && !definitions.has(node.identifier)) {
          definitions.set(node.identifier, node.url);
        }
        if (node.type === "linkReference") {
          references.push({
            identifier: node.identifier,
            text: node.children.map((child) => ("value" in child ? child.value : "")).join(""),
          });
        }
        if ("children" in node) node.children.forEach(visit);
      };
      visit(parser.parse(text));
      return references.map((reference) => [reference.text, definitions.get(reference.identifier)]);
    });

  it.each([
    [
      "use, then media, then definition",
      `See [the docs][guide].\n\n${recording}\n\n[guide]: https://example.com/docs`,
    ],
    [
      "definition, then media, then use",
      `[guide]: https://example.com/docs\n\n${recording}\n\nSee [the docs][guide].`,
    ],
    ...["\n", "\r\n", "\r"].map((lineEnding) => [
      `a definition wrapped over quoted lines with ${JSON.stringify(lineEnding)}`,
      `> [guide]:${lineEnding}> https://example.com/docs${lineEnding}> "The guide"\n\n${recording}\n\nSee [the docs][guide].`,
    ]),
    [
      "a use inside a media table cell",
      `<table><tr><td>\n\nSee [the docs][guide].\n\n</td><td>\n\n${recording}\n\n</td></tr></table>\n\n[guide]: https://example.com/docs`,
    ],
  ])("resolves a reference defined across a video: %s", (_case, body) => {
    expect(referenceLinks(body)).toEqual([["the docs", "https://example.com/docs"]]);
  });

  it("keeps the body's first definition of a label, wherever the media falls", () => {
    expect(
      referenceLinks(
        `[guide]: https://example.com/first\n\n${recording}\n\nSee [the docs][guide].\n\n[GUIDE]: https://example.com/second`,
      ),
    ).toEqual([["the docs", "https://example.com/first"]]);
  });

  it("renders the body whole when its definitions would be repeated past the budget", () => {
    const definitions = Array.from(
      { length: 400 },
      (_, index) => `[d${index}]: https://example.com/${"x".repeat(60)}${index}`,
    ).join("\n");
    const uses = Array.from({ length: 1200 }, () => `[use][d1]\n${recording}`).join("\n");
    const body = `\n${definitions}\n\n${uses}\n`;
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body.trim(), sourceOffset: 1 },
    ]);
  });

  it("leaves a definition shown in code as code", () => {
    expect(
      referenceLinks(
        `\`\`\`md\n[guide]: https://example.com/docs\n\`\`\`\n\n${recording}\n\nSee [the docs][guide].`,
      ),
    ).toEqual([]);
  });

  it("still writes a task tick back to its place in the body", () => {
    const body = `[guide]: https://example.com/docs\n\n${recording}\n\n- [ ] Read [the docs][guide]`;
    const segment = split(body).at(-1)!;
    if (segment.kind !== "markdown") throw new Error("expected prose last");
    const marker = segment.text.indexOf("[ ]");
    expect(body.slice(segment.sourceOffset + marker)).toBe("[ ] Read [the docs][guide]");
  });

  it.each([
    ["\uFEFF", "", 0],
    ["intro\n\n\uFEFF", "intro\n\n\uFEFF", 0],
    [`${recording}\n\n\uFEFF`, "\uFEFF", 1],
  ])("preserves BOM meaning and task offsets after prefix %j", (prefix, kept, pick) => {
    const definition = "[guide]: https://example.com/docs";
    const task = "- [ ] Read [guide]";
    const body = `${prefix}${task}\n\n${recording}\n\n${definition}`;
    const segment = splitPullRequestBody(body, () => [definition])[pick]!;
    if (segment.kind !== "markdown") throw new Error("expected prose");
    expect(segment.text).toBe(`${definition}\n\n${kept}${task}`);
    expect(segment.sourceOffset + segment.text.indexOf("[ ]")).toBe(body.indexOf("[ ]"));
  });
});

describe("media on custom hosts", () => {
  it.each([
    [
      "https://drop.example.com/capture.PNG?token=abc#preview",
      "https://drop.example.com/capture.PNG?token=abc#preview",
      "image",
      undefined,
    ],
    [
      "[Recording](https://drop.example.com/recording.mov)",
      "https://drop.example.com/recording.mov",
      "video",
      "Recording",
    ],
    ["[Demo](https://example.com/demo(1).mp4)", "https://example.com/demo(1).mp4", "video", "Demo"],
    [
      "[Demo [v2]](https://example.com/demo.mp4)",
      "https://example.com/demo.mp4",
      "video",
      "Demo [v2]",
    ],
    ["[`[`](https://example.com/demo.mp4)", "https://example.com/demo.mp4", "video", "`[`"],
    [
      "[Demo](https://example.com/demo\\(1\\).mp4)",
      "https://example.com/demo(1).mp4",
      "video",
      "Demo",
    ],
    [
      "[Demo](https://example.com/demo(1).mp4?a=1\\&amp;b=2)",
      "https://example.com/demo(1).mp4?a=1&amp;b=2",
      "video",
      "Demo",
    ],
    [
      "[Screenshot](https://drop.example.com/shot.webp)",
      "https://drop.example.com/shot.webp",
      "image",
      "Screenshot",
    ],
    [
      "<https://drop.example.com/shot.webp>",
      "https://drop.example.com/shot.webp",
      "image",
      undefined,
    ],
  ])("recognizes %s without a request and preserves its label", (body, url, media, label) => {
    const segments = split(body);
    expect(segments).toEqual([expect.objectContaining({ kind: "attachment", url, media })]);
    const [segment] = segments;
    expect(segment?.kind === "attachment" ? segment.label : null).toBe(label);
  });

  it.each([
    "[Open report](https://example.com/report?file=demo.mp4)",
    "https://example.com/report#demo.png",
    "[Demo](https://example.com/demo(1).mp4) trailing",
    "[Demo](https://example.com/demo(1.mp4)",
    "[Demo](https://example.com/demo(1).mp4?a=1&amp;b=2)",
  ])("keeps %s a link when not a standalone media link", (body) => {
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("keeps inline links and media examples in code as prose", () => {
    const body =
      "See [recording](https://drop.example.com/a.mp4) for context.\n\n```md\nhttps://drop.example.com/a.png\n```";
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });
});

describe("media tables", () => {
  const before = "https://github.com/user-attachments/assets/c69c7c1c-ef2f-47dd-97e8-fe42e40712eb";
  const after = "https://github.com/user-attachments/assets/1867b6ec-4f88-4248-b2df-6b0f9808105b";
  const video = "https://example.com/a.mp4";

  it("keeps GitHub's before/after video table together, splitting each cell on its own", () => {
    const segments = split(
      `Intro\n\n<table>\n<tr><th>Before</th><th>After</th></tr>\n<tr>\n<td>\n\n${before}\n\n</td>\n<td>\n\n${after}\n\n</td>\n</tr>\n</table>\n\nOutro`,
    );
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "table", "markdown"]);
    expect(segments[0]).toMatchObject({ text: "Intro" });
    expect(segments[2]).toMatchObject({ text: "Outro" });
    const table = segments[1]!;
    if (table.kind !== "table") throw new Error("expected a table segment");
    expect(
      table.rows.map((row) =>
        row.map((cell) =>
          cell.segments.map((segment) =>
            segment.kind === "attachment" ? `attachment:${segment.url}` : segment,
          ),
        ),
      ),
    ).toEqual([
      [
        [{ id: "markdown:0", kind: "markdown", text: "Before", sourceOffset: 23 }],
        [{ id: "markdown:0", kind: "markdown", text: "After", sourceOffset: 38 }],
      ],
      [[`attachment:${before}`], [`attachment:${after}`]],
    ]);
  });

  it("keeps a quoted `>` inside a cell's attributes out of its text", () => {
    const [table] = split(
      `<table>\n<tr><td title="Before > after">Caption</td><td>\n\n${video}\n\n</td></tr>\n</table>`,
    );
    expect(table).toMatchObject({
      kind: "table",
      rows: [[{ segments: [{ kind: "markdown", text: "Caption" }] }, {}]],
    });
  });

  it("leaves a table without media links as markdown", () => {
    const body = "<table>\n<tr><td>a</td><td>b</td></tr>\n</table>";
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it.each([
    ["a caption", "<table>\n<caption>Before upgrading</caption>\n<tr><td>", "</td></tr>\n</table>"],
    ["text outside cells", "<table>\nBefore upgrading\n<tr><td>", "</td></tr>\n</table>"],
    [
      "text inside a row but outside cells",
      "<table>\n<tr>Before upgrading<td>",
      "</td></tr>\n</table>",
    ],
    [
      "a table nested in another",
      "<table>\n<tr><td>\n<table>\n<tr><td>",
      "</td></tr>\n</table>\n</td></tr>\n</table>",
    ],
    ["an unclosed table", "<table>\n<tr><td>", ""],
    ["a spanning cell", '<table>\n<tr><td colspan="2">', "</td></tr>\n</table>"],
    [
      "an indented cell",
      "<table>\n  <tr>\n    <th>\n      Before\n    </th>\n  </tr>\n  <tr><td>",
      "</td></tr>\n</table>",
    ],
    [
      "a cell indented by a space and a tab",
      "<table>\n<tr><td>\n \tBefore\n</td><td>",
      "</td></tr>\n</table>",
    ],
  ])("splits a media table with %s line by line, as before", (_name, open, close) => {
    const body = `${open}\n\n${video}\n\n${close}`;
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: open, sourceOffset: 0 },
      { id: "attachment:1", kind: "attachment", url: video, media: "video" },
      ...(close
        ? [
            {
              id: "markdown:2",
              kind: "markdown",
              text: close,
              sourceOffset: body.length - close.length,
            },
          ]
        : []),
    ]);
  });
});

describe("change request reference autolinks", () => {
  const urls = (provider: string, url: string, text: string) =>
    changeRequestReferenceAutolinker({ provider, url })?.(text).map((link) => link.url) ?? null;

  it("links references against the change request's own repository", () => {
    expect(urls("github", "https://ghe.example.com/acme/web/pull/7", "Fixes #5")).toEqual([
      "https://ghe.example.com/acme/web/issues/5",
    ]);
  });

  // regression: the mobile review guide linked every host's `#5` with GitHub's grammar
  it("links nothing on a host whose grammar is not applied", () => {
    expect(urls("forgejo", "https://codeberg.org/acme/web/pulls/7", "#5")).toBeNull();
  });
});

it("resolves relative links against the open report and leaves absolute links to the app", () => {
  const url = "https://github.com/acme/web/pull/7/artifacts/3";
  expect(resolveRelativeArtifactLink("#results", url)).toBe(`${url}#results`);
  expect(resolveRelativeArtifactLink("./4", url)).toBe(
    "https://github.com/acme/web/pull/7/artifacts/4",
  );
  expect(resolveRelativeArtifactLink("https://github.com/acme/web/pull/8", url)).toBeNull();
});

describe("change request media urls", () => {
  // regression: GitCafe's `/api/attachments/<id>` uploads rendered as missing local files
  it.each([
    ["/api/attachments/attach_1", "https://git.cafe/api/attachments/attach_1"],
    ["//cdn.example.com/a.png", "//cdn.example.com/a.png"],
    ["/\\evil.example.com/a.png", "/\\evil.example.com/a.png"],
    ["https://example.com/a.png", "https://example.com/a.png"],
    ["docs/a.png", "docs/a.png"],
  ])("resolves %s against the forge", (url, expected) => {
    const changeRequest = {
      provider: "gitcafe",
      url: "https://git.cafe/pingdotgg/t3code/pulls/31251",
    };
    expect(resolveChangeRequestMediaUrl(url, changeRequest)).toBe(expected);
  });

  // regression: images written relative to a GitHub pull request page rendered as missing local files
  it("resolves GitHub's page-relative links against the pull request", () => {
    const changeRequest = { provider: "github", url: "https://github.com/acme/web/pull/7" };
    expect(resolveChangeRequestMediaUrl("../blob/abc123/shot.png?raw=true", changeRequest)).toBe(
      "https://github.com/acme/web/blob/abc123/shot.png?raw=true",
    );
  });

  // regression: GitLab's project-relative `/uploads/<secret>/<name>` resolved against the origin
  it.each([
    [
      "merge_requests/7",
      `/uploads/${"0".repeat(32)}/shot.png`,
      `https://gitlab.example.com/group/Sub/app/uploads/${"0".repeat(32)}/shot.png`,
    ],
    [
      "merge_requests/7",
      "/-/project/42/uploads/x/a.png",
      "https://gitlab.example.com/-/project/42/uploads/x/a.png",
    ],
    [
      "issues/3",
      `/uploads/${"0".repeat(32)}/shot.png`,
      `https://gitlab.example.com/group/Sub/app/uploads/${"0".repeat(32)}/shot.png`,
    ],
    [
      "merge_requests/7",
      "https://gitlab.example.com/group/app/-/issues/12+?view=1",
      "https://gitlab.example.com/group/app/-/issues/12?view=1",
    ],
    [
      "merge_requests/7",
      "https://gitlab.example.com/a/b/-/work_items/3+s",
      "https://gitlab.example.com/a/b/-/work_items/3",
    ],
    ["merge_requests/7", "https://example.com/search?q=a+b", "https://example.com/search?q=a+b"],
  ])("resolves GitLab's %s page link %s", (page, url, expected) => {
    const changeRequest = {
      provider: "gitlab",
      url: `https://gitlab.example.com/group/Sub/app/-/${page}`,
    };
    expect(resolveChangeRequestMediaUrl(url, changeRequest)).toBe(expected);
  });

  it("lifts a video GitLab writes as an image, for clients whose image view cannot play it", () => {
    const upload = (name: string) => `/uploads/${"0".repeat(32)}/${name}`;
    const project = "https://gitlab.example.com/group/app";
    const changeRequest = { provider: "gitlab", url: `${project}/-/merge_requests/7` };
    const body = `![clip](${upload("clip.mp4")})\n\n![shot](${upload("shot.png")})`;
    expect(
      splitPullRequestBody(
        body,
        () => [],
        (url) => resolveChangeRequestMediaUrl(url, changeRequest),
      ),
    ).toMatchObject([
      { kind: "attachment", media: "video", label: "clip", url: project + upload("clip.mp4") },
      { kind: "markdown", text: `![shot](${upload("shot.png")})` },
    ]);
    expect(splitPullRequestBody(body, () => [])).toMatchObject([{ kind: "markdown", text: body }]);
  });
});
