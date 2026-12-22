import { Component, UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import { I18n } from "../i18n/I18n.ts";
import { ImageLightbox } from "../ui/ImageLightbox.ts";
import { restorePastedMarkdownLinks } from "@t3tools/shared/markdownClipboard";

import { MarkdownHostPaths, MarkdownServerOrigin } from "./markdown/serverOrigin.ts";
import { markdownPlainText, renderWordsHtml, WordsMarkdown } from "./wordsMarkdown.ts";

const Host = Html.component({
  name: "WordsMarkdownHost",
  props: Schema.Struct({
    markdown: Schema.String,
    serverOrigin: Schema.optional(Schema.String),
    windowsDrivePaths: Schema.optional(Schema.Boolean),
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
                    props: { markdown: h.props.markdown, theme: "light", className: "" },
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
      },
      container,
    ),
  );
  return container;
});

it.live("labels a gitignore fence as gitignore while it highlights as ini, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* mount("```gitignore\n# deps\nnode_modules/\n```");
    // Plain-text fallback paints every token one colour; ini colours the comment apart.
    yield* Effect.promise(() =>
      expectElement
        .poll(
          () =>
            new Set(
              Array.from(
                container.querySelectorAll<HTMLElement>("pre span[style]"),
                (span) => span.style.color,
              ).filter(Boolean),
            ).size,
          { timeout: 20_000 },
        )
        .toBeGreaterThan(1),
    );
    expect(container.querySelector("[data-language]")?.getAttribute("data-language")).toBe(
      "gitignore",
    );
    expect(container.querySelector("[aria-label='Language: ini']")).toBeNull();
  }),
);

it.live("keeps the punctuation after a file chip on the chip's line, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* mount("Open /Users/me/b.ts:3. Then `/Users/me/c.ts`, done");
    yield* Effect.promise(() =>
      expectElement.poll(() => container.querySelectorAll(".t3-chat-file-link").length).toBe(2),
    );
    expect(
      Array.from(container.querySelectorAll(".t3-chat-file-link"), (chip) => {
        const group = chip.parentElement;
        return group !== null && getComputedStyle(group).whiteSpace === "nowrap"
          ? group.textContent?.slice(-1)
          : null;
      }),
    ).toEqual([".", ","]);
  }),
);

it.live("a plain Windows file path in chat becomes a file link, as apps/web (#56306)", () =>
  Effect.gen(function* () {
    const container = yield* mount("Open C:\\Users\\me\\app.ts, then run it");
    yield* Effect.promise(() =>
      expectElement.poll(() => container.querySelectorAll(".t3-chat-file-link").length).toBe(1),
    );
    expect(container.querySelector(".t3-chat-file-link")?.textContent).toContain("app.ts");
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

it("reads inline HTML text run together and a Codex template as its card, as apps/web's minimap", () => {
  expect(
    markdownPlainText(
      "Press <kbd><kbd>Ctrl</kbd>+<kbd>C</kbd></kbd>, then <b>`vp test`.</b>",
      false,
    ),
  ).toBe("Press Ctrl+C, then vp test.");
  expect(
    markdownPlainText(
      "<mark>**Note**: run</mark> <u>`vp test`.</u> <small>See *docs*.</small>",
      false,
    ),
  ).toBe("Note: run vp test. See docs.");
  expect(
    markdownPlainText(
      'See :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} and :codex-followup[**run** `vp test`]{prompt="Run the tests"}.\n\n::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/skills/hello" display_name="Hello World" artifact_kind="document"}',
      false,
    ),
  ).toBe("See app.ts and run vp test. Hello World (Document template)");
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

it("keeps adjacent badge labels apart, linked or not, as apps/web's minimap (#61233)", () => {
  expect(
    markdownPlainText(
      "[![build](https://x/b.svg)](https://x/ci)[![coverage](https://x/c.svg)](https://x/cov)![](https://x/e.svg)![license](https://x/l.svg)",
      false,
    ),
  ).toBe("build coverage license");
});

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
          `- [Short](${origin}/env-1/thread-1)`,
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
      ).toEqual(Array.from({ length: 3 }, () => "/linked/here/env-1/thread-1"));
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

it("a pasted link keeps query-like text that follows it outside the URL, as apps/web", () => {
  expect(
    restorePastedMarkdownLinks(
      "See https://example.com/api/?view=full",
      '<p>See <a href="https://example.com/api/">https://example.com/api/</a>?view=full</p>',
    ),
  ).toBe("See [https://example.com/api/](https://example.com/api/)?view=full");
});

it.live("names a code block by its fence title in place of the language, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* mount(
      '```ts title="src/app.ts"\nconst a = 1;\n```\n\n```py\nx = 1\n```',
    );
    yield* Effect.promise(() =>
      expectElement.poll(() => container.querySelectorAll(".t3-chat-codeblock").length).toBe(2),
    );
    const headers = Array.from(
      container.querySelectorAll(".t3-chat-codeblock-language"),
      (label) => label.textContent,
    );
    expect(headers).toEqual(["src/app.ts", ""]);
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

it.live("gives each block its own words' direction and isolates inline code, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* mount("مرحبا بالعالم `npm i`\n\nHello world\n\n- שלום\n- עולם");
    yield* Effect.promise(() =>
      expectElement.poll(() => container.querySelectorAll("p").length).toBe(2),
    );
    const [arabic, english] = Array.from(container.querySelectorAll("p"));
    expect(arabic?.getAttribute("dir")).toBe("rtl");
    expect(english?.getAttribute("dir")).toBe("ltr");
    expect(container.querySelector("ul")?.getAttribute("dir")).toBe("rtl");
    expect(arabic?.querySelector("code")?.getAttribute("dir")).toBe("ltr");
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

it.live("keeps prose direction separate from inline math, as apps/web", () =>
  Effect.gen(function* () {
    const dirOf = (markdown: string) =>
      Effect.gen(function* () {
        const container = yield* mount(markdown);
        yield* Effect.promise(() =>
          expectElement
            .poll(() => container.querySelector("[data-markdown-math]") !== null)
            .toBe(true),
        );
        return container.querySelector("p, ul")?.getAttribute("dir");
      });
    expect(yield* dirOf("المتغيرات $a$، $b$، $c$")).toBe("rtl");
    expect(yield* dirOf("- المتغيرات: $a$، $b$، $c$\n- القيم: $x$، $y$، $z$")).toBe("rtl");
    expect(yield* dirOf("١٠ - $x$ = ٧؟")).toBe("ltr");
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
