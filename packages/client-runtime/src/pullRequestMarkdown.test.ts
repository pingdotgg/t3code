import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import type { Root, RootContent } from "mdast";
import * as htmlParser from "parse5";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  makePullRequestMediaKindAtom,
  splitPullRequestBody as splitBody,
  type PullRequestBodySegment,
} from "./pullRequestMarkdown.ts";
import {
  changeRequestReferenceAutolinker,
  resolveChangeRequestMediaUrl,
} from "./pullRequestReferences.ts";

const splitPullRequestBody = (body: string) =>
  splitBody(body, { readHtmlParser: () => htmlParser });

describe("pull request body segmentation", () => {
  it("lifts a GitHub upload without guessing its type and keeps the prose around it", () => {
    expect(
      splitPullRequestBody(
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
  });

  it("places each prose run at its offset in the body, including inside a media table", () => {
    const body =
      '\uFEFF- [ ] Before\r\n\nhttps://example.com/shot.png\n\n\n<video controls>\n  <source src="https://example.com/a.mp4">\n</video>\n    - [ ] code\n- [x] After\n\r\n<table>\r\n<tr><td>\r\n\r\n- [ ] In a cell\r\n\r\n</td><td>\r\n\r\nhttps://example.com/b.mp4\r\n\r\n</td></tr>\r\n</table>\r\n- [ ] Last\n';
    type Prose = Extract<PullRequestBodySegment, { kind: "markdown" }>;
    const prose = (segments: ReadonlyArray<PullRequestBodySegment>): Prose[] =>
      segments.flatMap((segment) =>
        segment.kind === "markdown"
          ? [segment]
          : segment.kind === "table"
            ? segment.rows.flat().flatMap((cell) => prose(cell.segments))
            : [],
      );
    const runs = prose(splitPullRequestBody(body));
    expect(runs.map((segment) => segment.text)).toEqual([
      "\uFEFF- [ ] Before",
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
      splitPullRequestBody(
        '<video controls>\n  <source src="https://example.com/a.webm">\n</video>',
      ),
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
      expect(splitPullRequestBody(body)).toEqual([
        {
          id: "attachment:0",
          kind: "attachment",
          url: "https://example.org/right.mp4",
          media: "video",
        },
      ]);
    }
    for (const body of [
      "<video src=https://example.org/demo.mp4?token=abc></video>",
      "<video src=https://example.org/demo.mp4?token=abc\ncontrols>\n</video>",
      "<video><source src=https://example.org/demo.mp4?token=abc></video>",
    ]) {
      expect(splitPullRequestBody(body)).toEqual([
        {
          id: "attachment:0",
          kind: "attachment",
          url: "https://example.org/demo.mp4?token=abc",
          media: "video",
        },
      ]);
    }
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
      expect(splitPullRequestBody(body)).toEqual([
        {
          id: "attachment:0",
          kind: "attachment",
          url,
          media: "video",
        },
      ]);
    }
    const dataSrcOnly = '<video data-src="https://example.org/wrong.mp4"></video>';
    expect(splitPullRequestBody(dataSrcOnly)).toEqual([
      { id: "markdown:0", kind: "markdown", text: dataSrcOnly, sourceOffset: 0 },
    ]);
  });

  it("leaves the img tag GitHub writes for a dropped image as markdown", () => {
    const body =
      '<img width="1414" alt="image" src="https://github.com/user-attachments/assets/7195f963-51a9-4331-be74-3e06be760422" />';
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("lifts videos and an untruncated bare media URL on adjacent lines", () => {
    const first = "https://example.org/demo.mp4?token=abc";
    const bare = "https://example.org/bare.mp4?token=abc_";
    const last = "https://example.org/last.mp4";
    const body = `Intro\n<video src=${first}></video>\n${bare}\n<video src="${last}"></video>\nAfter`;
    expect(splitPullRequestBody(body)).toMatchObject([
      { kind: "markdown", text: "Intro" },
      { kind: "attachment", url: first },
      { kind: "attachment", url: bare },
      { kind: "attachment", url: last },
      { kind: "markdown", text: "After" },
    ]);
  });

  it("lifts unrelated media while the HTML parser is unavailable", () => {
    const url = "https://example.org/demo.mp4";
    const body = `<!-- template --><img src=x>\n\n${url}`;
    const readHtmlParser = vi.fn(() => undefined);
    const img = '<img src="x">';
    for (const html of ["<!-- template -->", img, `<!-- template -->\n\n${img}`]) {
      expect(splitBody(`${html}\n\n${url}`, { readHtmlParser })).toMatchObject([
        { kind: "markdown", text: html },
        { kind: "attachment", url },
      ]);
    }
    expect(readHtmlParser).not.toHaveBeenCalled();
    expect(splitBody(body, { readHtmlParser })).toMatchObject([{ kind: "markdown", text: body }]);
    expect(readHtmlParser).toHaveBeenCalledOnce();
  });

  it("leaves an ordinary link alone, whether it is bare or written as markdown", () => {
    const body = "https://example.com/page\n\n[the docs](https://example.com/docs)";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("never lifts a link inside fenced code out of it", () => {
    const body = "```\nhttps://example.com/demo.mp4\n```";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("closes a CRLF fence, so a video after it still lifts out", () => {
    const code = '```html\r\n<video src="https://example.com/example.mp4"></video>\r\n```';
    expect(splitPullRequestBody(`${code}\r\n\r\nhttps://example.com/demo.mp4\r\n`)).toEqual([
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
    expect(splitPullRequestBody(`${prose}\n\n${upload}\n\n${code}`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: prose, sourceOffset: 0 },
      { id: "attachment:1", kind: "attachment", url: upload, media: "unknown" },
      { id: "markdown:2", kind: "markdown", text: code, sourceOffset: 121 },
    ]);
    for (const literal of [
      "```foo`\nhttps://example.com/demo.mp4\nbar```",
      "~~~ `ts`\nhttps://example.com/demo.mp4\n~~~",
    ]) {
      expect(splitPullRequestBody(literal)).toEqual([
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
      expect(splitPullRequestBody(`${hidden}\n\nhttps://example.org/visible.mp4`)).toEqual([
        { id: "markdown:0", kind: "markdown", text: hidden, sourceOffset: 0 },
        visible,
      ]);
    }
  });

  it.each([["a whitespace run inside a line", `a${" ".repeat(1_000_000)}b`]])(
    "splits %s in one pass",
    (_case, body) => {
      expect(splitPullRequestBody(body)).toEqual([
        { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
      ]);
    },
  );

  it("refuses a non-http source rather than making a link out of it", () => {
    const body = '<video src="javascript:alert(1)"></video>';
    expect(splitPullRequestBody(body)).toEqual([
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
    prose(splitPullRequestBody(body)).flatMap((text) => {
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
      "links to docs and media with definitions below both",
      `See [the docs][guide].\n\n[Review video][example]\n\n> [guide]:\n>   https://example.com/docs\n\n[example]: ${recording}`,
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
      '[**Recording** &amp; `logs`](<https://drop.example.com/recording(1).mov?x=1&amp;y=2> "Demo")',
      "https://drop.example.com/recording(1).mov?x=1&y=2",
      "video",
      "Recording & logs",
    ],
  ])("recognizes %s without a request and preserves its label", (body, url, media, label) => {
    const segments = splitPullRequestBody(body);
    expect(segments).toEqual([expect.objectContaining({ kind: "attachment", url, media })]);
    const [segment] = segments;
    expect(segment?.kind === "attachment" ? segment.label : null).toBe(label);
  });

  it.each(["[Open report](https://example.com/report?file=demo.mp4)"])(
    "keeps %s a link when not a standalone media link",
    (body) => {
      expect(splitPullRequestBody(body)).toEqual([
        { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
      ]);
    },
  );

  it("keeps inline links and media examples in code as prose", () => {
    const body =
      "See [recording](https://drop.example.com/a.mp4) for context.\n\n> ```md\n> https://drop.example.com/a.png\n> ```";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body, sourceOffset: 0 },
    ]);
  });

  it("lifts a standalone video out of an HTML wrapper such as a fold", () => {
    const url = "https://example.org/demo.mp4";
    // Without blank lines the wrapper is one raw HTML block, with no Markdown link in it.
    for (const [video, gap] of [
      [url, "\n\n"],
      [`<video src="${url}"></video>`, "\n\n"],
      [url, "\n"],
    ]) {
      expect(
        splitPullRequestBody(
          `<details open>\n<summary>Videos</summary>${gap}${video}${gap}</details>`,
        ),
      ).toMatchObject([
        { kind: "markdown", text: "<details open>\n<summary>Videos</summary>" },
        { kind: "attachment", url, media: "video" },
        { kind: "markdown", text: "</details>" },
      ]);
    }
  });

  it("lifts a media line written inside a list item", () => {
    const url = "https://example.org/demo.mp4";
    for (const body of [`- Before:\n\n  ${url}`, `1. Before:\n   ${url}`]) {
      expect(splitPullRequestBody(body)).toMatchObject([
        { kind: "markdown" },
        { kind: "attachment", url, media: "video" },
      ]);
    }
  });
});

describe("media tables", () => {
  const before = "https://github.com/user-attachments/assets/c69c7c1c-ef2f-47dd-97e8-fe42e40712eb";
  const after = "https://github.com/user-attachments/assets/1867b6ec-4f88-4248-b2df-6b0f9808105b";

  it("leaves indented HTML in the original table when another cell has an attachment", () => {
    const body = `<table>\n<tr><td>\n    <b>Before</b>\n</td><td>\n\n${after}\n\n</td></tr>\n</table>`;
    expect(splitPullRequestBody(body)).toMatchObject([{ kind: "markdown", text: body }]);
  });

  it("keeps GitHub's before/after video table together, splitting each cell on its own", () => {
    const definition = `[clip]: ${before}`;
    const task = "- [ ] Review";
    const body = `Intro\n\n<table>\n<tr><th>Before</th><th>After</th></tr>\n<tr>\n<td>\n\n${task}\n\n[Before][clip]\n\n</td>\n<td>\n\n${after}\n\n</td>\n</tr>\n</table>\n\nOutro\n\n${definition}`;
    const segments = splitPullRequestBody(body);
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "table", "markdown"]);
    expect(segments[0]).toMatchObject({ text: "Intro" });
    expect(segments[2]).toMatchObject({ text: expect.stringContaining("Outro") });
    const table = segments[1]!;
    if (table.kind !== "table") throw new Error("expected a table segment");
    expect(table.rows).toMatchObject([
      [
        { header: true, segments: [{ kind: "markdown", text: "Before" }] },
        { header: true, segments: [{ kind: "markdown", text: "After" }] },
      ],
      [
        {
          segments: [
            {
              kind: "markdown",
              text: `${definition}\n\n${task}`,
              sourceOffset: body.indexOf(task) - definition.length - 2,
            },
            { kind: "attachment", url: before, label: "Before" },
          ],
        },
        { segments: [{ kind: "attachment", url: after }] },
      ],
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
});

describe("change request media urls", () => {
  // regression: GitCafe's `/api/attachments/<id>` uploads rendered as missing local files
  it.each([
    ["/api/attachments/attach_1", "https://git.cafe/api/attachments/attach_1"],
    ["docs/a.png", "docs/a.png"],
  ])("resolves %s against the forge", (url, expected) => {
    expect(resolveChangeRequestMediaUrl(url, "https://git.cafe/pingdotgg/t3code/pulls/31251")).toBe(
      expected,
    );
  });
});
