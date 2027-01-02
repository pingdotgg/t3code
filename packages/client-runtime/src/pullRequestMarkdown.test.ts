import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { SOURCE_CONTROL_MEDIA_ASSET } from "@t3tools/contracts/assets";

import {
  makePullRequestMediaKindAtom,
  pullRequestMediaResource,
  splitPullRequestBody,
  type PullRequestBodySegment,
} from "./pullRequestMarkdown.ts";
import {
  changeRequestReferenceAutolinker,
  resolveChangeRequestMediaUrl,
  resolveRelativeArtifactLink,
} from "./pullRequestReferences.ts";
import { changeRequestMediaHost } from "./sourceControlClients.ts";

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

describe("pullRequestMediaResource", () => {
  it("proxies uploads only for the matching Enterprise pull request", () => {
    const url = "https://ghe.example.com/owner/repo/pull/1";
    const host = changeRequestMediaHost({ provider: "github", url });
    const upload = "https://ghe.example.com/user-attachments/assets/abc-123";
    expect(splitPullRequestBody(upload, () => [], undefined, host)).toMatchObject([
      { kind: "attachment", media: "unknown", url: upload },
    ]);
    const folded = ["<details>", "<summary>Proof</summary>", "", upload, "", "</details>"].join(
      "\n",
    );
    expect(splitPullRequestBody(folded, () => [], undefined, host)).toMatchObject([
      { kind: "details", segments: [{ kind: "attachment", media: "unknown", url: upload }] },
    ]);
    expect(pullRequestMediaResource(upload, "/repo", "owner/repo", host)).toMatchObject({
      host: "ghe.example.com",
      url: upload,
      repository: "owner/repo",
    });
    expect(pullRequestMediaResource(upload, "/repo", "owner/repo", "other.example")).toBeNull();
    expect(changeRequestMediaHost({ provider: "forgejo", url })).toBeUndefined();
    expect(
      pullRequestMediaResource(
        upload.replace("ghe.example.com", "acme.ghe.com"),
        "/repo",
        "owner/repo",
        "acme.ghe.com",
      ),
    ).toBeNull();
  });

  it("requests Azure DevOps attachments through the server, which holds the credential", () => {
    const url =
      "https://dev.azure.com/org/project/_apis/git/repositories/repo/pullRequests/42/attachments/demo.mp4";
    expect(pullRequestMediaResource(`${url}?api-version=7.1`, "/repo")).toEqual({
      _tag: SOURCE_CONTROL_MEDIA_ASSET,
      cwd: "/repo",
      url,
    });
    expect(pullRequestMediaResource(url.slice("https:".length), "/repo")?.url).toBe(url);
    expect(pullRequestMediaResource("https://example.test/demo.mp4", "/repo")).toBeNull();
  });
});

describe("pull request body segmentation", () => {
  it("keeps video attachments inside a details section", () => {
    const body = [
      "Before",
      "",
      "<details open>",
      "<summary>Videos</summary>",
      "",
      "First caption",
      "",
      "https://example.com/first.mp4",
      "",
      '<video src="https://example.com/second.mp4"></video>',
      "",
      "</details>",
      "",
      "After",
    ].join("\n");
    const segments = split(body);
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "details", "markdown"]);
    const details = segments[1];
    expect(details?.kind === "details" && details.summary).toBe("Videos");
    expect(details?.kind === "details" && details.open).toBe(true);
    expect(details?.kind === "details" && details.segments.map((segment) => segment.kind)).toEqual([
      "markdown",
      "attachment",
      "attachment",
    ]);
  });

  it.each([
    ["<details><summary>Videos</summary>", "Videos"],
    ["<details>\n<summary>Before & after</summary>", "Before & after"],
    ["<details>\n<summary>Before &amp; after</summary>", "Before & after"],
    ["<details>\n<summary>Latency &lt; 1s \\ :rocket:</summary>", "Latency < 1s \\ :rocket:"],
  ])("keeps media inside details opened as %j", (opening, summary) => {
    const segments = split(`${opening}\n\nCaption\n\nhttps://example.com/a.mp4\n\n</details>`);
    expect(segments).toMatchObject([
      {
        kind: "details",
        summary,
        open: false,
        segments: [{ kind: "markdown" }, { kind: "attachment" }],
      },
    ]);
  });

  it("preserves nested details and source offsets with CRLF and shared references", () => {
    const body = [
      "<details>",
      "<summary>Outer</summary>",
      "",
      "<details open>",
      "<summary>Inner</summary>",
      "",
      "- [ ] Check [reference][ref]",
      "",
      "https://example.com/demo.mp4",
      "",
      "</details>",
      "</details>",
      "",
      "[ref]: https://example.com/target",
    ].join("\r\n");
    const outer = split(body)[0];
    expect(outer?.kind === "details" && outer.summary).toBe("Outer");
    const inner = outer?.kind === "details" ? outer.segments[0] : undefined;
    expect(inner?.kind === "details" && inner.summary).toBe("Inner");
    const prose = inner?.kind === "details" ? inner.segments[0] : undefined;
    expect(prose?.kind).toBe("markdown");
    if (prose?.kind !== "markdown") throw new Error("Missing details prose");
    expect(prose.text).toContain("[ref]: https://example.com/target");
    expect(prose.sourceOffset + prose.text.indexOf("- [ ] Check")).toBe(
      body.indexOf("- [ ] Check"),
    );
  });

  it("keeps outer media inside details when a nested summary contains HTML", () => {
    const body = [
      "<details>",
      "<summary>Outer</summary>",
      "",
      "<details><summary><b>Inner</b></summary>",
      "",
      "https://example.com/inner.mp4",
      "",
      "</details>",
      "",
      "https://example.com/outer.mp4",
      "",
      "</details>",
    ].join("\n");
    const segments = split(body);
    expect(segments.map((segment) => segment.kind)).toEqual(["details"]);
    const outer = segments[0];
    expect(outer?.kind === "details" && outer.segments).toContainEqual(
      expect.objectContaining({ kind: "attachment", url: "https://example.com/outer.mp4" }),
    );
  });

  it.each([
    ["<details>", "<summary><b>Outer</b></summary>"],
    ["<details><summary><b>Outer</b></summary>"],
  ])("keeps nested media inside a formatted summary opened as %j", (...opening) => {
    const body = [
      ...opening,
      "",
      "<details>",
      "<summary>Inner</summary>",
      "",
      "https://example.com/inner.mp4",
      "",
      "</details>",
      "",
      "</details>",
      "",
      "https://example.com/outside.mp4",
    ].join("\n");
    const segments = split(body);
    expect(segments).toMatchObject([
      {
        kind: "details",
        summary: "Outer",
        summaryHtml: "<b>Outer</b>",
        segments: [
          {
            kind: "details",
            summary: "Inner",
            segments: [
              expect.objectContaining({ kind: "attachment", url: "https://example.com/inner.mp4" }),
            ],
          },
        ],
      },
      expect.objectContaining({ kind: "attachment", url: "https://example.com/outside.mp4" }),
    ]);
  });

  it("provides decoded text for native summary labels", () => {
    expect(
      split(
        "<details>\n<summary><b>A &amp; B</b></summary>\n\nhttps://example.com/a.mp4\n\n</details>",
      )[0],
    ).toMatchObject({
      kind: "details",
      summary: "A & B",
      summaryHtml: "<b>A &amp; B</b>",
    });
  });

  it("keeps over-depth media in Markdown and extracts later siblings", () => {
    const fold =
      "<details>\n".repeat(33) + "\nhttps://example.com/a.mp4\n\n" + "</details>\n".repeat(33);
    expect(split(fold + "\nhttps://example.com/b.mp4")).toMatchObject([
      { kind: "markdown" },
      { kind: "attachment", url: "https://example.com/b.mp4" },
    ]);
  });

  it("keeps unsupported summaries and their nested content together", () => {
    const fold = [
      "<details>",
      '<summary><a href="https://example.com">Outer</a></summary>',
      "",
      "https://example.com/inside.mp4",
      "",
      "</details>",
    ].join("\n");
    const segments = split(fold + "\n\nhttps://example.com/outside.mp4");
    expect(segments).toMatchObject([
      { kind: "markdown", text: expect.stringContaining(fold) },
      { kind: "attachment", url: "https://example.com/outside.mp4" },
    ]);
  });

  it("keeps videos inside details after a list-continuation fence closes", () => {
    const body = [
      "<details>",
      "<summary>Demo</summary>",
      "",
      "- List",
      "",
      "  ```md",
      "  example",
      "    ```",
      "",
      "https://example.com/real.mp4",
      "</details>",
    ].join("\n");
    const segments = split(body);
    expect(segments.map((segment) => segment.kind)).toEqual(["details"]);
    const details = segments[0];
    if (details?.kind !== "details") throw new Error("Missing details");
    expect(details.segments).toContainEqual(
      expect.objectContaining({ kind: "attachment", url: "https://example.com/real.mp4" }),
    );
  });

  it("keeps a complete details block after an unclosed opener", () => {
    const body = [
      "<details>",
      "<summary>Outer</summary>",
      "",
      "Unclosed",
      "",
      "<details>",
      "<summary>Inner</summary>",
      "",
      "https://example.com/real.mp4",
      "</details>",
    ].join("\n");
    const segments = split(body);
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "details"]);
    const details = segments[1];
    if (details?.kind !== "details") throw new Error("Missing details");
    expect(details.summary).toBe("Inner");
    expect(details.segments).toContainEqual(
      expect.objectContaining({ kind: "attachment", url: "https://example.com/real.mp4" }),
    );
  });

  it("ends details at a numbered paragraph's apparent fence", () => {
    const body = [
      "<details>",
      "<summary>Videos</summary>",
      "",
      "https://example.com/inside.mp4",
      "",
      "Paragraph",
      "2. ```html",
      "   </details>",
      "",
      "https://example.com/outside.mp4",
    ].join("\n");
    const segments = split(body);
    expect(segments.map((segment) => segment.kind)).toEqual(["details", "attachment"]);
    const details = segments[0];
    if (details?.kind !== "details") throw new Error("Missing details");
    expect(details.segments).toContainEqual(
      expect.objectContaining({ kind: "attachment", url: "https://example.com/inside.mp4" }),
    );
    expect(segments[1]).toMatchObject({
      kind: "attachment",
      url: "https://example.com/outside.mp4",
    });
  });

  it("leaves details without media and fenced examples unchanged", () => {
    const body = "<details>\n<summary>Notes</summary>\n\n```html\n</details>\n```\n\n</details>";
    expect(split(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
    const example =
      "```html\n<details>\n<summary>Videos</summary>\nhttps://example.com/a.mp4\n</details>\n```";
    expect(split(example)).toEqual([
      { id: "markdown:0", kind: "markdown", text: example, sourceOffset: 0 },
    ]);
  });

  it.each([
    ["HTML comment", ["<!--", "</details>", "https://example.com/example.mp4", "-->"]],
    ["list fence", ["- ```html", "  </details>", "  https://example.com/example.mp4", "  ```"]],
    ["numbered list fence", ["1. ```html", "   </details>", "   ```"]],
    ["tab-indented fence", ["```html", "\t```", "</details>", "```"]],
    ["indented fence example", ["\t```", "ordinary text"]],
  ] as const)("ignores closing tags inside %s while finding the end of details", (_, example) => {
    const body = [
      "<details>",
      "<summary>Videos</summary>",
      "",
      ...example,
      "",
      "https://example.com/real.mp4",
      "",
      "</details>",
    ].join("\n");
    const segments = split(body);
    expect(segments.map((segment) => segment.kind)).toEqual(["details"]);
    const details = segments[0];
    if (details?.kind !== "details") throw new Error("Missing details");
    expect(details.segments.map((segment) => segment.kind)).toEqual(["markdown", "attachment"]);
    expect(details.segments[0]).toMatchObject({ kind: "markdown" });
    expect(details.segments[1]).toMatchObject({
      kind: "attachment",
      url: "https://example.com/real.mp4",
    });
  });

  it("handles deeply nested details without overflowing the stack", () => {
    const body = [
      ...Array<string>(100).fill("<details>"),
      "https://example.com/demo.mp4",
      ...Array<string>(100).fill("</details>"),
    ].join("\n");
    expect(() => split(body)).not.toThrow();
  });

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

  it("hides media in a comment after many short paragraphs with any line ending", () => {
    const old = "https://example.org/old.mp4";
    for (const eol of ["\n", "\r"]) {
      const paragraphs = Array.from({ length: 400 }, () => "text <!").join(eol + eol);
      const body = `${paragraphs}${eol}${eol}Prose <!--${eol}${old}${eol}-->`;
      const media = split(body).filter((segment) => segment.kind === "attachment");
      expect(media, JSON.stringify(eol)).toEqual([]);
    }
    const item = `- a\n  <div>x</div>\n- Example <!--\n${old}\n-->\n`;
    // The lookup keeps an item's HTML open to the blank line. Ending it with the item would spend
    // the parse budget on short pieces, or leave the comment in a piece too long to parse.
    expect(split(`${item.repeat(33)}\n${"x".repeat(15_000)}`)).toHaveLength(1);
    for (const html of ["<div>x</div>", "<div>"]) {
      const fence = `~~~text\n\n${"x".repeat(17_000)}\n~~~`;
      expect(split(`- a\n  ${html}\n- Example <!--\n${old}\n-->\n${fence}`), html).toHaveLength(1);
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

  it.each([["a whitespace run inside a line", `a${" ".repeat(1_000_000)}b`]])(
    "splits %s in one pass",
    (_case, body) => {
      expect(split(body)).toEqual([
        { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
      ]);
    },
  );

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
  ])("resolves a reference defined across a video: %s", (_case, body) => {
    expect(referenceLinks(body)).toEqual([["the docs", "https://example.com/docs"]]);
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
  ])("recognizes %s without a request and preserves its label", (body, url, media, label) => {
    const segments = split(body);
    expect(segments).toEqual([expect.objectContaining({ kind: "attachment", url, media })]);
    const [segment] = segments;
    expect(segment?.kind === "attachment" ? segment.label : null).toBe(label);
  });

  it.each(["[Open report](https://example.com/report?file=demo.mp4)"])(
    "keeps %s a link when not a standalone media link",
    (body) => {
      expect(split(body)).toEqual([
        { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
      ]);
    },
  );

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
    const folded = split(
      `<table>\n<tr><td>Before</td><td>After</td></tr>\n<tr><td>\n<details>\n<summary>Demo</summary>\n\n${before}\n\n</details>\n</td><td>Pending</td></tr>\n</table>`,
    );
    expect(folded.map((segment) => segment.kind)).toEqual(["table"]);
    const foldedTable = folded[0]!;
    if (foldedTable.kind !== "table") throw new Error("expected a table segment");
    expect(foldedTable.rows[1]![0]!.segments.map((segment) => segment.kind)).toEqual(["details"]);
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
  ])("resolves GitLab's %s page link %s against the project", (page, url, expected) => {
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
    const folded = ["<details>", "<summary>Demo</summary>", "", body, "", "</details>"].join("\n");
    expect(
      splitPullRequestBody(
        folded,
        () => [],
        (url) => resolveChangeRequestMediaUrl(url, changeRequest),
      ),
    ).toMatchObject([
      {
        kind: "details",
        segments: [{ kind: "attachment", url: project + upload("clip.mp4") }, { kind: "markdown" }],
      },
    ]);
    expect(splitPullRequestBody(body, () => [])).toMatchObject([{ kind: "markdown", text: body }]);
  });
});
