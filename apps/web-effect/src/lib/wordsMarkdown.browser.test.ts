import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { I18n } from "../i18n/I18n.ts";
import { fileTypeIconStyle } from "../ui/fileTypeIcon.ts";
import { ImageLightbox } from "../ui/ImageLightbox.ts";

import { registerPopoutRoute, threadPath } from "./markdown/citations.ts";
import { MarkdownHostPaths, MarkdownServerOrigin } from "./markdown/serverOrigin.ts";
import { markdownPlainText, renderWordsHtml, WordsMarkdown } from "./wordsMarkdown.ts";

const Host = Html.component({
  name: "WordsMarkdownHost",
  props: Schema.Struct({
    markdown: Schema.String,
    serverOrigin: Schema.optional(Schema.String),
    windowsDrivePaths: Schema.optional(Schema.Boolean),
    page: Schema.optional(
      Schema.Struct({
        kind: Schema.Literals(["changeRequest", "mediaPage"]),
        provider: Schema.String,
        url: Schema.String,
      }),
    ),
  }),
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          MarkdownServerOrigin(h, {
            props: { origin: h.props.serverOrigin ?? null },
            view: () =>
              MarkdownHostPaths(h, {
                props: {
                  windowsDrivePaths: h.props.windowsDrivePaths ?? null,
                  homeDirectory: null,
                },
                view: () =>
                  WordsMarkdown(h, {
                    props: {
                      markdown: h.props.markdown,
                      theme: "light",
                      className: "",
                      ...(h.props.page === undefined
                        ? {}
                        : {
                            [h.props.page.kind]: {
                              provider: h.props.page.provider,
                              url: h.props.page.url,
                            },
                          }),
                    },
                  }),
              }),
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

const mount = Effect.fnUntraced(function* (
  markdown: string,
  serverOrigin?: string,
  windowsDrivePaths?: boolean,
  page?: typeof Host.props.Type.page,
) {
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  );
  yield* Layer.build(
    BrowserHost.mount(
      Host,
      {
        markdown,
        ...(serverOrigin === undefined ? {} : { serverOrigin }),
        ...(windowsDrivePaths === undefined ? {} : { windowsDrivePaths }),
        ...(page === undefined ? {} : { page }),
      },
      container,
    ),
  );
  return container;
});

it.live("a plain Windows file path in chat becomes a file link, as apps/web (#56306)", () =>
  Effect.gen(function* () {
    const container = yield* mount("Open C:\\Users\\me\\app.ts, then run it");
    yield* Effect.promise(() =>
      expectElement.poll(() => container.querySelectorAll(".t3-chat-file-link").length).toBe(1),
    );
    expect(container.querySelector(".t3-chat-file-link")?.textContent).toContain("app.ts");
  }),
);

it.live("a code block's header shows the Windows path its fence names, as apps/web (#64517)", () =>
  Effect.gen(function* () {
    const container = yield* mount(
      "```env C:\\repo\\.env\nA=1\n```\n\n```tsx C:\\repo\\src\\App.tsx {1,3}\nx\n```",
    );
    yield* Effect.promise(() =>
      expectElement
        .poll(
          () =>
            [...container.querySelectorAll(".t3-chat-codeblock-language")].map(
              (header) => header.textContent,
            ),
          // The header is drawn once the lazily loaded highlighter has run.
          { timeout: 20_000 },
        )
        .toEqual(["C:\\repo\\.env", "C:\\repo\\src\\App.tsx"]),
    );
  }),
);

it.live(
  "a code block's header names a file with a line position, with its file icon, as apps/web (#67652)",
  () =>
    Effect.gen(function* () {
      const container = yield* mount("```ts src/app.ts:12-20\nconst a = 1;\n```");
      const header = () => container.querySelector(".t3-chat-codeblock-language");
      yield* Effect.promise(() =>
        expectElement
          .poll(() => header()?.textContent, { timeout: 20_000 })
          .toBe("src/app.ts:12-20"),
      );
      expect(header()?.querySelector("[aria-hidden]")?.getAttribute("style")).toBe(
        fileTypeIconStyle("src/app.ts"),
      );
    }),
);

it.live("a bare file URL in chat links to the file its escapes name, as apps/web (#65121)", () =>
  Effect.gen(function* () {
    const container = yield* mount("See file:///home/me/a%20b.md and /home/me/c%20d.md");
    yield* Effect.promise(() =>
      expectElement
        .poll(() =>
          [...container.querySelectorAll<HTMLElement>("[data-markdown-copy]")].map(
            (link) => link.dataset.markdownCopy,
          ),
        )
        .toEqual([
          "[file:///home/me/a%20b.md](file:///home/me/a%20b.md)",
          "[/home/me/c%20d.md](/home/me/c%2520d.md)",
        ]),
    );
  }),
);

it.live.each([
  { windowsDrivePaths: false, chips: ["app.ts"] },
  { windowsDrivePaths: true, chips: ["app.ts · ci/src", "app.ts · C:/prose", "app.ts · me/src"] },
])(
  "drive paths stay as written on a host that can't open them, as apps/web (#56240, #56306): $windowsDrivePaths",
  ({ windowsDrivePaths, chips }) =>
    Effect.gen(function* () {
      const container = yield* mount(
        "See `C:\\ci\\src\\app.ts`, C:\\prose\\app.ts and `/home/me/src/app.ts`.",
        undefined,
        windowsDrivePaths,
      );
      yield* Effect.promise(() =>
        expectElement
          .poll(() =>
            [...container.querySelectorAll(".t3-chat-file-link")].map((chip) => chip.textContent),
          )
          .toEqual(chips),
      );
      if (!windowsDrivePaths) {
        expect(container.querySelector("code")?.textContent).toBe("C:\\ci\\src\\app.ts");
        expect(container.textContent).toContain("C:\\prose\\app.ts and");
      }
    }),
);

it("keeps a change request's backslash-escaped brackets as text, as its forge does, as apps/web (#60422)", () => {
  const body = "- [T-1](https://x.dev/T-1) - \\[Endpoint MFE\\] text, \\(foo bar\\)";
  const html = renderWordsHtml(body, false, false, "dollar");
  expect(html).not.toContain("<svg ");
  expect(html).toContain("[Endpoint MFE] text, (foo bar)");
  expect(renderWordsHtml(body)).toContain("<svg ");
  expect(renderWordsHtml("$x^2$", false, false, "dollar")).toContain("<svg ");
});

it("display math with a lone = line renders as one formula, as apps/web (#66458)", () => {
  // Text after `\\[` makes it inline, where a lone `=` would underline a heading.
  const html = renderWordsHtml("\\[ x_a\n=\ny_b \\]\n\n\\[Note] Identity\n=\nEnd with `\\]`.");
  expect(html.match(/<svg /g)).toHaveLength(1);
  expect(html.match(/<h1/g)).toHaveLength(1);
  expect(html).toContain(">\\]</code>");
});

it("a wide-indented item after one whose directive stays text keeps its paragraph, as apps/web", () => {
  const items = (markdown: string) => {
    const template = document.createElement("template");
    template.innerHTML = renderWordsHtml(markdown);
    return [...template.content.querySelectorAll("li")].map((item) => item.innerHTML.trim());
  };
  // The written directive becomes a paragraph, so the list is loose from that item on.
  expect(items("- ::artifact-template{bad}\n-       **wide** text")).toEqual([
    "<p>::artifact-template{bad}</p>",
    "<p><strong>wide</strong> text</p>",
  ]);
  expect(items("-       **wide** text\n- ::artifact-template{bad}")).toEqual([
    "<strong>wide</strong> text",
    "<p>::artifact-template{bad}</p>",
  ]);
});

it("runs summary and definition list text together, paragraphs inside a dd apart, as apps/web's minimap (#53750)", () => {
  expect(
    markdownPlainText(
      "<details>\n<summary>Test output (<code>vp test</code>)</summary>\n\nAll 12 tests passed.\n\n</details>",
      false,
    ),
  ).toBe("Test output (vp test) All 12 tests passed.");
  expect(
    markdownPlainText(
      "<dl>\n<dt><code>--force</code>:</dt>\n<dd>Skips the <b>check</b>.</dd>\n</dl>",
      false,
    ),
  ).toBe("--force: Skips the check.");
  expect(markdownPlainText("<dl><dt>Term</dt><dd><p>One.</p><p>Two.</p></dd></dl>", false)).toBe(
    "Term One. Two.",
  );
});

it("keeps raised and lowered numbers apart from the digits before them, as apps/web's minimap (#59359)", () => {
  expect(
    markdownPlainText(
      "Capacity is 10<sup>6</sup> rows of H<sub>2</sub>O, decay 10<sup>-3</sup>",
      false,
    ),
  ).toBe("Capacity is 10⁶ rows of H₂O, decay 10⁻³");
});

it("keeps task list markers, as copied text does, as apps/web's minimap (#61115)", () => {
  expect(markdownPlainText("- [x] Ship it\n- [ ] Tell people", true)).toBe(
    "[x] Ship it [ ] Tell people",
  );
  expect(markdownPlainText("- [x] Tests\n\n- [ ] Docs", false)).toBe("[x] Tests [ ] Docs");
});

const knownModels = (...sources: ReadonlyArray<string>) =>
  sources.map((source) => {
    const [instanceId = "", ...model] = source.split("/");
    return {
      instanceId,
      model: model.join("/"),
      label: source,
      providerLabel: "",
      driver: "codex",
      providerDisplayName: "",
      iconUrl: "",
      accent: "",
    };
  });

it("reads a known model mention as its slug only where the message shows a chip, as apps/web's minimap (#69244)", () => {
  const known = knownModels("codex/o1", "codex/o3", "codex/o4[1m]", "my_codex/gpt_5_4_mini");
  expect(
    markdownPlainText(
      "# Plan for model:codex/o1\n\nAsk model:my_codex/gpt_5_4_mini, not `model:codex/o1`, [model:codex/o1](https://example.org) or model:missing/custom\n\n- then **model:codex/o4[1m]**\n\n| Model |\n| --- |\n| model:codex/o3 |\n\n```\nmodel:codex/o3\n```",
      true,
      { known, cut: false },
    ),
  ).toBe(
    "Plan for model:codex/o1 Ask gpt_5_4_mini, not model:codex/o1, model:codex/o1 or model:missing/custom then o4[1m] Model o3 model:codex/o3",
  );
  expect(
    markdownPlainText("Ran “model:codex/o1” and model:codex/o1-extra.", false, {
      known,
      cut: false,
    }),
  ).toBe("Ran “o1” and model:codex/o1-extra.");
});

it("keeps mentions a cut preview's missing text can still change, as apps/web's minimap (#69244)", () => {
  const known = knownModels("codex/o1");
  const cutAfterO1 = `${"Ask model:codex/o1 [Details](https://example.org/".padEnd(1_483, "a")}) model\\:codex/o1`;
  // The cut leaves the last block's words, headings and links unsettled.
  expect(markdownPlainText(cutAfterO1, true, { known, cut: true })).toBe(
    "Ask model:codex/o1 Details model:codex/o1",
  );
  expect(markdownPlainText(cutAfterO1, true, { known, cut: false })).toBe("Ask o1 Details o1");
  expect(
    markdownPlainText(`Ask model:codex/o1 first.\n\nThen model:codex/o1 ${"a".repeat(20)}`, false, {
      known,
      cut: true,
    }),
  ).toMatch(/^Ask o1 first\. Then model:codex\/o1 a+$/);
  // A definition past the cut can make bracketed text a link's label, which the message leaves as written.
  expect(
    markdownPlainText(
      "Use model:codex/o1. See [model:codex/o1][docs] and [the *new* model:codex/o1].\n\nThen model:codex/o1 again.\n\naaaa",
      false,
      { known, cut: true },
    ),
  ).toBe("Use o1. See [model:codex/o1][docs] and [the new model:codex/o1]. Then o1 again. aaaa");
});

it("keeps adjacent badge labels apart, linked or not, as apps/web's minimap (#61233)", () => {
  expect(
    markdownPlainText(
      "[![build](https://x/b.svg)](https://x/ci)[![coverage](https://x/c.svg)](https://x/cov)![](https://x/e.svg)![license](https://x/l.svg)",
      false,
    ),
  ).toBe("build coverage license");
});

/** Servers name their environment with a UUID, which is what marks a short thread path. */
const SHORT_ENV = "0b9f6c1e-3d52-4c7a-9e18-5f2a7d40c6b3";

it.live(
  "treats a thread link on the app's own origin as a thread, not a web page, as apps/web (#53431)",
  () =>
    Effect.gen(function* () {
      const origin = window.location.origin;
      const otherPort = new URL(origin);
      otherPort.port = String(Number(otherPort.port || 80) + 1);
      const container = yield* mount(
        [
          "- [Hosted](https://app.t3.codes/threads/env-1/thread-1)",
          `- [Short](${origin}/${SHORT_ENV}/thread-1)`,
          `- [Canonical](${origin}/threads/env-1/thread-1)`,
          `- [Elsewhere](${otherPort.origin}/threads/env-1/thread-1)`,
        ].join("\n"),
      );
      yield* Effect.promise(() =>
        expectElement.poll(() => container.querySelectorAll("li a").length).toBe(4),
      );
      expect(
        Array.from(container.querySelectorAll("a[target=_blank]"), (anchor) => anchor.textContent),
      ).toEqual(["Elsewhere"]);
      expect(
        Array.from(container.querySelectorAll(".t3-chat-thread-link"), (anchor) =>
          anchor.getAttribute("href"),
        ),
      ).toEqual([
        "/linked/here/env-1/thread-1",
        `/linked/here/${SHORT_ENV}/thread-1`,
        "/linked/here/env-1/thread-1",
      ]);
    }),
);

it.live(
  "keeps a same-origin file link a web link when its first segment names no environment, as apps/web (#70847)",
  () =>
    Effect.gen(function* () {
      const origin = window.location.origin;
      const container = yield* mount(
        [
          `- [Download APK](${origin}/build-shelf/Reader-a1b2.apk)`,
          `- [Manual](${origin}/build-shelf/manual)`,
          "- [Elsewhere](https://files.example.test/build-shelf/manual)",
        ].join("\n"),
      );
      yield* Effect.promise(() =>
        expectElement.poll(() => container.querySelectorAll("li a").length).toBe(3),
      );
      expect(
        Array.from(container.querySelectorAll("a[target=_blank]"), (anchor) =>
          anchor.getAttribute("href"),
        ),
      ).toEqual([
        `${origin}/build-shelf/Reader-a1b2.apk`,
        `${origin}/build-shelf/manual`,
        "https://files.example.test/build-shelf/manual",
      ]);
    }),
);

it.live(
  "treats a thread link on the message server's own origin as a thread, as apps/web (#53431)",
  () =>
    Effect.gen(function* () {
      const container = yield* mount(
        [
          "- [On the server](https://box.example:3773/threads/env-1/thread-1)",
          "- [Elsewhere](https://other.example:3773/threads/env-1/thread-1)",
        ].join("\n"),
        "https://box.example:3773",
      );
      yield* Effect.promise(() =>
        expectElement.poll(() => container.querySelectorAll("li a").length).toBe(2),
      );
      expect(
        Array.from(container.querySelectorAll("a[target=_blank]"), (anchor) => anchor.textContent),
      ).toEqual(["Elsewhere"]);
      expect(container.querySelector(".t3-chat-thread-link")?.textContent).toBe("On the server");
    }),
);

it("keeps emphasis out of a bare thread link, at the source's positions, as apps/web (#68757)", () => {
  const uri = "t3-thread://v2/env/thread:_review_";
  const markdown = `See ${uri} for _details_, then $x^2$.`;
  const html = renderWordsHtml(markdown, true);
  expect(html).toContain(`See ${uri} for <em>details</em>`);
  const start = /data-math-start="(\d+)"/.exec(html)?.[1];
  const end = /data-math-end="(\d+)"/.exec(html)?.[1];
  expect(markdown.slice(Number(start), Number(end))).toBe("$x^2$");
});

it.live("links a bare thread URI in prose to its thread, as apps/web (#68757)", () =>
  Effect.gen(function* () {
    const container = yield* mount(
      [
        "- See t3-thread://v2/env-1/thread:_review_ for _details_.",
        "- See t3-thread&#58;//v2/env-1/thread-2.",
        "- Not `t3-thread://v2/env-1/thread-3` in code.",
        "- Not https://example.org/?next=t3-thread://v2/env-1/thread-4 in a URL.",
      ].join("\n"),
    );
    yield* Effect.promise(() =>
      expectElement.poll(() => container.querySelectorAll(".t3-chat-thread-link").length).toBe(2),
    );
    expect(
      Array.from(container.querySelectorAll(".t3-chat-thread-link"), (anchor) =>
        anchor.getAttribute("href"),
      ),
    ).toEqual(["/linked/here/env-1/thread%3A_review_", "/linked/here/env-1/thread-2"]);
    expect(container.querySelector("li em")?.textContent).toBe("details");
  }),
);

it.live(
  "shows a file link's descriptive label as the link, with no file chip after it, as apps/web (#53085)",
  () =>
    Effect.gen(function* () {
      const container = yield* mount("See [State](/repo/src/state.ts) and [](/repo/src/view.ts)");
      yield* Effect.promise(() =>
        expectElement.poll(() => container.querySelectorAll(".t3-chat-file-link").length).toBe(1),
      );
      expect(container.querySelector(".t3-chat-file-link")?.textContent).toBe("view.ts");
      expect(container.textContent).toContain("See State and view.ts");
    }),
);

it.live(
  "shows a file image inside a descriptive link as its alt text, not a link inside the link, as apps/web (#53085)",
  () =>
    Effect.gen(function* () {
      const container = yield* mount(
        "[Get ![the manifest](/repo/manifest.json)](/repo/cases.zip) and [![](/repo/notes.json)](/repo/a.zip)",
      );
      yield* Effect.promise(() =>
        expectElement.poll(() => container.textContent).toContain("Get the manifest"),
      );
      expect(container.querySelector("a a")).toBeNull();
      expect(container.textContent).toContain("notes.json");
    }),
);

const HideMessage = UiSchema.TaggedEnum({ PressedHide: {} });

const HidingHost = Html.component({
  name: "WordsMarkdownHidingHost",
  props: Schema.Struct({ markdown: Schema.String }),
  model: Schema.Boolean,
  message: HideMessage,
})
  .make({
    init: () => true,
    update: { PressedHide: () => false },
    view: (h, shown) =>
      I18n(h, {
        props: {},
        view: () =>
          h.div.children(
            h.button.attr("type", "button").on("click", HideMessage.PressedHide()).children("Hide"),
            shown &&
              WordsMarkdown(h, {
                props: { markdown: h.props.markdown, theme: "light", className: "" },
              }),
          ),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

it.live("cancels an unfinished image download when its markdown closes, as apps/web (#54118)", () =>
  Effect.gen(function* () {
    const session = cdp();
    const paused = vi.fn<(event: { networkId?: string }) => void>();
    const failed = vi.fn();
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        session.on("Fetch.requestPaused", paused);
        session.on("Network.loadingFailed", failed);
        await session.send("Network.enable");
        await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-image.png" }] });
      }),
      () =>
        Effect.promise(async () => {
          session.off("Fetch.requestPaused", paused);
          session.off("Network.loadingFailed", failed);
          await session.send("Fetch.disable");
          await session.send("Network.disable");
        }),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(
      BrowserHost.mount(
        HidingHost,
        { markdown: `![pending](${location.origin}/pending-image.png)` },
        container,
      ),
    );
    yield* Effect.promise(() =>
      vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1), { timeout: 20_000 }),
    );
    const requestId = paused.mock.calls[0]?.[0].networkId;
    expect(requestId).toBeDefined();
    const image = container.querySelector("img");
    expect(image?.complete).toBe(false);
    yield* Effect.promise(() => page.getByRole("button", { name: "Hide" }).click());
    yield* Effect.promise(() =>
      vi.waitFor(
        () =>
          expect(failed).toHaveBeenCalledWith(
            expect.objectContaining({ requestId, canceled: true }),
          ),
        { timeout: 20_000 },
      ),
    );
    expect(image?.isConnected).toBe(false);
  }),
);

it.live("keeps a relative workflow run link in the app, as apps/web (#54101)", () =>
  Effect.gen(function* () {
    const container = yield* mount("[Open workflow run](/workflows?env=env-1&run=run-1)");
    const link = page.getByRole("link", { name: "Open workflow run" });
    yield* Effect.promise(() => expectElement.element(link).toBeVisible());
    expect(container.querySelectorAll("a[target=_blank]")).toHaveLength(0);
    const before = location.href;
    yield* Effect.addFinalizer(() => Effect.sync(() => history.replaceState(null, "", before)));
    yield* Effect.promise(() => link.click());
    expect(location.pathname).toBe("/workflows");
    expect(Object.fromEntries(new URLSearchParams(location.search))).toEqual({
      env: "env-1",
      run: "run-1",
    });
  }),
);

it.live("keeps the lines of a raw HTML code block split by <br>, as apps/web (#60105)", () =>
  Effect.gen(function* () {
    const container = yield* mount("<pre><code>npm install<br>npm test</code></pre>");
    yield* Effect.promise(() =>
      expectElement
        .poll(() => container.querySelector(".t3-chat-codeblock pre code")?.textContent, {
          timeout: 20_000,
        })
        .toBe("npm install\nnpm test"),
    );
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    container.querySelector<HTMLButtonElement>("[aria-label='Copy code']")?.click();
    expect(write).toHaveBeenCalledWith("npm install\nnpm test");
  }),
);

it.live("detects a compact raw HTML definition list's direction, as apps/web (#58494)", () =>
  Effect.gen(function* () {
    const container = yield* mount(
      "<dl><dt>Name</dt><dt>الاسم</dt><dt>العمر</dt><dd>ID</dd><dd>السن</dd><dd>المدينة</dd></dl>",
    );
    yield* Effect.promise(() =>
      expectElement.poll(() => container.querySelector("dl") !== null).toBe(true),
    );
    expect(container.querySelector("dl")?.getAttribute("dir")).toBe("rtl");
  }),
);

it.live(
  "isolates display math left to right inside a right-to-left block, as apps/web (#60799)",
  () =>
    Effect.gen(function* () {
      const container = yield* mount("> مرحبا بالعالم\n>\n> $$\\sqrt{x+1} + \\frac{a}{b}$$");
      yield* Effect.promise(() =>
        expectElement
          .poll(() => container.querySelector('[data-markdown-math="display"]') !== null)
          .toBe(true),
      );
      expect(container.querySelector("blockquote")?.getAttribute("dir")).toBe("rtl");
      expect(
        Array.from(container.querySelectorAll('[data-markdown-math="display"]'), (math) =>
          math.getAttribute("dir"),
        ),
      ).toEqual(["ltr"]);
    }),
);

it.live("keeps a Mermaid diagram's source visible until it draws, as apps/web (#56497)", () =>
  Effect.gen(function* () {
    const container = yield* mount("```mermaid\ngraph TD\n  A-->B\n```");
    const source = () => container.querySelector<HTMLPreElement>("pre.t3-highlights-pre");
    yield* Effect.promise(() => expectElement.poll(() => source()?.hidden).toBe(false));
    expect(source()?.textContent).toContain("A-->B");
    yield* Effect.promise(() =>
      expectElement
        .poll(() => container.querySelector("[data-markdown-mermaid] svg"), { timeout: 20_000 })
        .not.toBeNull(),
    );
    expect(source()?.hidden).toBe(true);
  }),
);

it("keeps IPv6 host brackets in Markdown links and autolinks without decoding the path or query, as apps/web (#61750)", () => {
  const href = (markdown: string) => {
    const template = document.createElement("template");
    template.innerHTML = renderWordsHtml(markdown);
    return template.content.querySelector("a")?.getAttribute("href");
  };
  expect(href("[Preview](http://[::1]:5173/)")).toBe("http://[::1]:5173/");
  expect(href("<https://[2001:db8::1]/a[b]?q=%5Bx%5D>")).toBe(
    "https://[2001:db8::1]/a%5Bb%5D?q=%5Bx%5D",
  );
  expect(href("[other](https://[::1]@example.test/)")).toBe("https://%5B::1%5D@example.test/");
  expect(href("[invalid](http://[dead:beef]/)")).toBe("http://%5Bdead:beef%5D/");
});

it.live.each([
  { kind: "mediaPage", url: "https://gitlab.example.com/group/app/-/issues/3" },
  { kind: "changeRequest", url: "https://gitlab.example.com/group/app/-/merge_requests/7" },
] as const)(
  "loads a GitLab body's root-relative uploads from its project, as apps/web (#61924, #23501): $kind",
  ({ kind, url }) =>
    Effect.gen(function* () {
      const upload = `/uploads/${"0".repeat(32)}/shot.png`;
      const container = yield* mount(
        `![shot](${upload}) [log](${upload.replace("shot.png", "run.log")})`,
        undefined,
        undefined,
        { kind, provider: "gitlab", url },
      );
      yield* Effect.promise(() =>
        expectElement.poll(() => container.querySelector("a[href*='run.log']")).toBeTruthy(),
      );
      expect(container.querySelector("a[href*='run.log']")?.getAttribute("href")).toBe(
        `https://gitlab.example.com/group/app${upload.replace("shot.png", "run.log")}`,
      );
      expect(container.innerHTML).toContain(`https://gitlab.example.com/group/app${upload}`);
    }),
);

it("renders a Codex question block that ends a reply without its delimiters, as apps/web (#63464)", () => {
  const reply =
    ":::question_for_user{recommend=1}\n\n### How often?\n\n1. **Weekly**\n   _Every Friday._\n\n:::";
  const html = renderWordsHtml(reply, false, false, true, true);
  expect(html).toContain("How often?</h3>");
  expect(html).toContain("<strong>Weekly</strong>");
  expect(html).not.toContain(":::");
  // Outside an agent's reply, as a sent message, it stays as written.
  expect(renderWordsHtml(reply, false, true)).toContain(":::question_for_user");
});

it.live("double-clicking inline code selects the whole snippet, as apps/web (#63559)", () =>
  Effect.gen(function* () {
    const container = yield* mount("Run `vp run check-types --filter web` first.");
    const code = page.elementLocator(container).getByText("vp run check-types --filter web");
    yield* Effect.promise(() => userEvent.dblClick(code));
    expect(document.getSelection()?.toString()).toBe("vp run check-types --filter web");
  }),
);

it.live.each(["changeRequest", "mediaPage"] as const)(
  "keeps issue and PR paths out of the viewer's workspace, as apps/web (#63665): %s",
  (kind) =>
    Effect.gen(function* () {
      const container = yield* mount(
        [
          "Check `~/.agents/skills` and `~/.cursor/skills`, then /tmp/example.ts.",
          "[local](src/main.ts) and [online](https://example.com/docs)",
          "![screenshot](./shot.png)",
        ].join("\n\n"),
        undefined,
        undefined,
        { kind, provider: "github", url: "https://github.com/o/r/pull/1" },
      );
      yield* Effect.promise(() =>
        expectElement.poll(() => container.querySelector("a")?.textContent).toBe("online"),
      );
      expect(container.textContent).toContain(
        "Check ~/.agents/skills and ~/.cursor/skills, then /tmp/example.ts.",
      );
      expect([...container.querySelectorAll("a, button")].map((link) => link.textContent)).toEqual([
        "online",
      ]);
      expect(container.querySelector("img[alt='screenshot']")).toBeNull();
    }),
);

it.live(
  "a quote whose reply the viewed thread's timeline shows opens there, as a fork's inherited one does, as apps/web (#71065)",
  () =>
    Effect.gen(function* () {
      const citation = {
        version: 1 as const,
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("side-chat"),
        messageId: MessageId.make("answer-0"),
        text: "Answer 0",
        start: 0,
        end: 8,
        prefix: "",
        suffix: "",
      };
      const container = yield* mount(`${serializeAssistantCitation(citation)} Explain this part`);
      const timeline = document.body.appendChild(document.createElement("div"));
      timeline.dataset.threadTimeline = "fork";
      const reply = timeline.appendChild(document.createElement("div"));
      reply.dataset.assistantCitationSource = "answer-0";
      timeline.append(container);
      yield* Effect.addFinalizer(() => Effect.sync(() => timeline.remove()));
      const opened: Array<string> = [];
      for (const threadId of ["fork", "side-chat"]) {
        const release = registerPopoutRoute(threadPath("env-1", threadId), () =>
          opened.push(threadId),
        );
        yield* Effect.addFinalizer(() => Effect.sync(release));
      }
      const card = () =>
        container.querySelector<HTMLAnchorElement>("[data-assistant-citation] a") ?? undefined;
      yield* Effect.promise(() => expectElement.poll(card).toBeTruthy());

      card()?.click();
      expect(opened).toEqual(["fork"]);
      // Without the reply in the timeline, it opens where it was taken.
      reply.remove();
      card()?.click();
      expect(opened).toEqual(["fork", "side-chat"]);
    }),
);
