import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import { MarkdownHostPaths } from "../../lib/markdown/serverOrigin.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { LargeTextPreview } from "./LargeTextPreview.ts";
import { findMarkdownFragment, markdownPieces } from "./markdownPieces.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";

const PARAGRAPHS = 6_000;
const NEAR = 3;
const FAR = 5_500;
const text = Array.from(
  { length: PARAGRAPHS },
  (_, index) =>
    `Paragraph ${index} says ${index === NEAR || index === FAR ? "zanzibar" : "nothing"} worth finding here.\n\n`,
).join("");

const HostMessage = UiSchema.TaggedEnum({ PressedFind: {} });

// FilePreview's find shortcut, which bumps the request the preview passes down.
const Preview = Html.component({
  name: "ChunkedMarkdownPreview",
  props: Schema.Struct({ url: Schema.String, text: Schema.String }),
  model: Schema.Number,
  message: HostMessage,
}).make({
  init: () => 0,
  update: { PressedFind: ($) => $.model + 1 },
  view: (h, findRequest) =>
    h.div
      .class("flex h-[400px] w-[600px] flex-col")
      .on(
        "keydown",
        ({ key, meta, ctrl }) =>
          key === "f" && (meta || ctrl) ? HostMessage.PressedFind() : undefined,
        { preventDefault: true },
      )
      .children(
        LargeTextPreview(h, {
          props: {
            url: h.props.url,
            name: "notes.md",
            preview: h.props.text,
            sizeBytes: h.props.text.length,
            theme: "light",
            wrap: false,
            delimiter: null,
            markdownCwd: "/repo",
            findRequest,
          },
        }),
      ),
});

const Host = Html.component({
  name: "ChunkedMarkdownHost",
  props: Schema.Struct({ url: Schema.String, text: Schema.String }),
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
          Toast.Provider(h, {
            children: [Preview(h, { props: h.props })],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

const mountPreview = Effect.fnUntraced(function* (text: string) {
  const url = yield* Effect.acquireRelease(
    Effect.sync(() => URL.createObjectURL(new Blob([text], { type: "text/markdown" }))),
    (url) => Effect.sync(() => URL.revokeObjectURL(url)),
  );
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  );
  yield* Layer.build(BrowserHost.mount(Host, { url, text }, container));
  const paragraph = (index: number) =>
    [...container.querySelectorAll("p")].find((element) =>
      element.textContent?.startsWith(`Paragraph ${index} `),
    );
  yield* Effect.promise(() =>
    expectElement.poll(() => paragraph(0), { timeout: 20_000 }).toBeDefined(),
  );
  return { container, paragraph };
});

const TestLayer = makeBrowserApp();

it.live("draws a large Markdown file in pieces, and finds a word in a piece not drawn", () =>
  Effect.gen(function* () {
    const { paragraph, container } = yield* mountPreview(text);
    // Only the pieces in or near view are drawn: a few hundred of the file's paragraphs. Pieces
    // render in time slices, so on a busy machine the first frames can draw more until they fill.
    const paragraphs = () => container.querySelectorAll("p").length;
    yield* Effect.promise(() =>
      expectElement.poll(paragraphs, { timeout: 20_000 }).toBeLessThan(PARAGRAPHS / 5),
    );

    // Focus in the text, where a click on it leaves it.
    paragraph(0)?.closest<HTMLElement>("[data-virtual-list-viewport]")?.focus();
    yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
    const find = page.getByRole("searchbox", { name: "Find in file" });
    yield* Effect.promise(() => expectElement.element(find).toHaveFocus());
    const status = page.getByRole("search", { name: "Find in file" }).getByRole("status");
    // Spaces alone start no search: no count and no highlight over every space.
    yield* Effect.promise(() => userEvent.keyboard("   "));
    yield* Effect.promise(() => expectElement.element(status).not.toBeInTheDocument());
    expect(container.querySelector("[data-file-find-highlights]")).toBeNull();
    expect(CSS.highlights.get("t3-file-find")?.size ?? 0).toBe(0);
    yield* Effect.promise(() => find.fill("zanzibar"));
    // Every piece is counted, drawn or not.
    yield* Effect.promise(() =>
      expectElement.poll(() => status.element().textContent, { timeout: 20_000 }).toBe("1/2"),
    );
    yield* Effect.promise(() => userEvent.keyboard("{Enter}"));
    yield* Effect.promise(() => expectElement.element(status).toHaveTextContent("2/2"));

    // The far match's piece is drawn and scrolled to, with the match in view.
    const activeInView = () => {
      const [active] = CSS.highlights.get("t3-file-find-active")?.keys() ?? [];
      const scroller = paragraph(FAR)?.closest("[data-virtual-list-viewport]");
      if (!(active instanceof Range) || !scroller?.contains(active.startContainer)) return false;
      const box = scroller.getBoundingClientRect();
      const match = active.getBoundingClientRect();
      return active.toString() === "zanzibar" && match.top >= box.top && match.bottom <= box.bottom;
    };
    yield* Effect.promise(() => expectElement.poll(activeInView, { timeout: 20_000 }).toBe(true));
    expect(paragraphs()).toBeLessThan(PARAGRAPHS / 5);
    expect(paragraph(NEAR)).toBeUndefined();
  }).pipe(Effect.provide(TestLayer)),
);

it.live(
  "a link reaches a heading that starts with User Content, in a piece not drawn, as apps/web (#56562)",
  () =>
    Effect.gen(function* () {
      const headed = [
        "[Policy](#user-content-policy)\n\n",
        ...Array.from(
          { length: PARAGRAPHS },
          (_, index) =>
            `${index === FAR ? "## User Content Policy\n\n" : ""}Paragraph ${index} says nothing worth finding here.\n\n`,
        ),
      ].join("");
      const { container } = yield* mountPreview(headed);
      const heading = () =>
        [...container.querySelectorAll("h2")].find(
          (element) => element.textContent === "User Content Policy",
        );
      const atTop = () => {
        const target = heading();
        const scroller = target?.closest("[data-virtual-list-viewport]");
        if (!target || !scroller) return false;
        return (
          Math.abs(target.getBoundingClientRect().top - scroller.getBoundingClientRect().top) < 4
        );
      };
      expect(heading()).toBeUndefined();
      yield* Effect.promise(() => userEvent.click(page.getByRole("link", { name: "Policy" })));
      yield* Effect.promise(() => expectElement.poll(atTop, { timeout: 20_000 }).toBe(true));
    }).pipe(Effect.provide(TestLayer)),
);

it.live("Find counts a file link's chip in a piece not drawn, as apps/web (#50954)", () =>
  Effect.gen(function* () {
    const linked = Array.from(
      { length: PARAGRAPHS },
      (_, index) =>
        `Paragraph ${index} says ${index === NEAR || index === FAR ? "see [](docs/zanzibar.md)" : "nothing"} here.\n\n`,
    ).join("");
    const { paragraph } = yield* mountPreview(linked);
    paragraph(0)?.closest<HTMLElement>("[data-virtual-list-viewport]")?.focus();
    yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
    yield* Effect.promise(() => userEvent.keyboard("zanzibar.md"));
    const status = page.getByRole("search", { name: "Find in file" }).getByRole("status");
    yield* Effect.promise(() =>
      expectElement.poll(() => status.element().textContent, { timeout: 20_000 }).toBe("1/2"),
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.live(
  "Find matches typeset formulas in drawn and undrawn pieces and tints them, as apps/web (#68720)",
  () =>
    Effect.gen(function* () {
      const typeset = Array.from(
        { length: PARAGRAPHS },
        (_, index) =>
          `Paragraph ${index} says ${index === NEAR || index === FAR ? "$E = mc^2$" : "nothing"} here.\n\n`,
      ).join("");
      const { paragraph, container } = yield* mountPreview(typeset);
      paragraph(0)?.closest<HTMLElement>("[data-virtual-list-viewport]")?.focus();
      yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
      yield* Effect.promise(() => userEvent.keyboard("says $E = mc^2$"));
      const status = page.getByRole("search", { name: "Find in file" }).getByRole("status");
      yield* Effect.promise(() =>
        expectElement.poll(() => status.element().textContent, { timeout: 20_000 }).toBe("1/2"),
      );
      const formula = paragraph(NEAR)?.querySelector<HTMLElement>("[data-markdown-math]");
      expect(formula?.dataset["fileFindMatch"]).toBe("active");
      yield* Effect.promise(() => userEvent.keyboard("{Enter}"));
      yield* Effect.promise(() => expectElement.element(status).toHaveTextContent("2/2"));
      // The far piece is drawn for its match, and its formula takes the active tint.
      const farFormula = () =>
        paragraph(FAR)?.querySelector<HTMLElement>("[data-markdown-math]")?.dataset[
          "fileFindMatch"
        ];
      yield* Effect.promise(() =>
        expectElement.poll(farFormula, { timeout: 20_000 }).toBe("active"),
      );
      expect(container.querySelector("[data-file-find-highlights]")).not.toBeNull();
    }).pipe(Effect.provide(TestLayer)),
);

const LoadMessage = UiSchema.TaggedEnum({ LoadedHostPaths: {} });

// The thread's host settings arrive after the file is drawn and searched.
const LateHostPaths = Html.component({
  name: "ChunkedMarkdownLateHostPaths",
  props: Schema.Struct({ url: Schema.String, text: Schema.String }),
  model: Schema.NullOr(Schema.Boolean),
  message: LoadMessage,
})
  .make({
    init: () => null,
    update: { LoadedHostPaths: () => false },
    view: (h, windowsDrivePaths) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              h.button.on("click", () => LoadMessage.LoadedHostPaths()).children("Load host"),
              MarkdownHostPaths(h, {
                props: { windowsDrivePaths, homeDirectory: null },
                view: () => Preview(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

it.live("Find counts again when the host's link settings load, as apps/web (#66976)", () =>
  Effect.gen(function* () {
    const linked = Array.from(
      { length: PARAGRAPHS },
      (_, index) =>
        `Paragraph ${index} says ${index === NEAR || index === FAR ? "see C:\\repo\\zanzibar.md" : "nothing"} here.\n\n`,
    ).join("");
    const url = yield* Effect.acquireRelease(
      Effect.sync(() => URL.createObjectURL(new Blob([linked], { type: "text/markdown" }))),
      (url) => Effect.sync(() => URL.revokeObjectURL(url)),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(LateHostPaths, { url, text: linked }, container));
    const viewport = () =>
      container.querySelector<HTMLElement>("[data-virtual-list-viewport]") ?? undefined;
    yield* Effect.promise(() => expectElement.poll(viewport, { timeout: 20_000 }).toBeDefined());
    viewport()?.focus();
    yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
    const status = page.getByRole("search", { name: "Find in file" }).getByRole("status");
    // Until the host says it can't open drive paths, each path is a chip named by its file.
    yield* Effect.promise(() => userEvent.keyboard("repo"));
    yield* Effect.promise(() =>
      expectElement.poll(() => status.element().textContent, { timeout: 20_000 }).toBe("0/0"),
    );
    yield* Effect.promise(() => userEvent.click(page.getByRole("button", { name: "Load host" })));
    yield* Effect.promise(() =>
      expectElement.poll(() => status.element().textContent, { timeout: 20_000 }).toBe("1/2"),
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.live(
  "copying a page-wide Select All that ends in the last drawn row copies the whole file, as apps/web (#57019)",
  () =>
    Effect.gen(function* () {
      const { container } = yield* mountPreview(text);
      const list = container.querySelector('[data-slot="virtual-list"]');
      const drawn = list?.querySelectorAll("p") ?? [];
      const last = drawn[drawn.length - 1]?.lastChild;
      if (!list || !last) throw new Error("no drawn rows");
      // Chromium can end a page-wide Select All in the last row's text rather than past the list.
      const range = document.createRange();
      range.setStartBefore(container);
      range.setEnd(last, last.textContent?.length ?? 0);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      const event = new ClipboardEvent("copy", {
        bubbles: true,
        cancelable: true,
        clipboardData: new DataTransfer(),
      });
      list.dispatchEvent(event);
      selection?.removeAllRanges();
      const copied = event.clipboardData?.getData("text/plain") ?? "";
      expect(copied).toContain("Paragraph 0 says");
      expect(copied).toContain(`Paragraph ${PARAGRAPHS - 1} says`);
    }).pipe(Effect.provide(TestLayer)),
);

it.live(
  "a selection dragged down a long preview keeps its first piece drawn, as apps/web (#57019)",
  () =>
    Effect.gen(function* () {
      const { container, paragraph } = yield* mountPreview(text);
      const viewport = paragraph(0)?.closest<HTMLElement>("[data-virtual-list-viewport]");
      const start = paragraph(0)?.firstChild;
      if (!viewport || !start) throw new Error("no drawn rows");
      const selection = document.getSelection();
      // Drag the selection down several screens, its focus on the lowest drawn paragraph each time.
      for (let step = 0; step < 8; step += 1) {
        const drawn = container.querySelectorAll("p");
        const end = drawn[drawn.length - 1]?.lastChild;
        if (!end) throw new Error("no drawn rows");
        selection?.setBaseAndExtent(start, 0, end, end.textContent?.length ?? 0);
        yield* Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));
        viewport.scrollTop += viewport.clientHeight * 3;
        yield* Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      }
      expect(viewport.scrollTop).toBeGreaterThan(viewport.clientHeight * 10);
      expect(paragraph(0)).toBeDefined();
      selection?.removeAllRanges();
    }).pipe(Effect.provide(TestLayer)),
);

const filler = `${"Words. ".repeat(1200)}\n\n`;

/** Whether `element` sits at the top of the preview's scroller. */
const atTop = (element: Element | undefined) => {
  const scroller = element?.closest("[data-virtual-list-viewport]");
  if (!element || !scroller) return false;
  return Math.abs(element.getBoundingClientRect().top - scroller.getBoundingClientRect().top) < 4;
};

/** Whether `element` shows in the preview's scroller. */
const inView = (element: Element | undefined) => {
  const scroller = element?.closest("[data-virtual-list-viewport]");
  if (!element || !scroller) return false;
  const box = scroller.getBoundingClientRect();
  const { top, bottom } = element.getBoundingClientRect();
  return top >= box.top && bottom <= box.bottom;
};

it.live(
  "resolves references, footnotes and repeated headings across the pieces of a file, as apps/web (#65162)",
  () =>
    Effect.gen(function* () {
      const file = `# Setup\n\nParagraph 0 sees [the docs][docs], a note[^a] and [the second setup](#setup-1).\n\n${filler.repeat(6)}# Setup\n\nAgain[^a].\n\n${filler.repeat(6)}[docs]: https://example.com/docs\n[^a]: Details live here.\n`;
      const pieces = markdownPieces(file);
      expect(findMarkdownFragment(pieces, "#setup")).toEqual({ index: 0, id: "setup" });
      expect(findMarkdownFragment(pieces, "#setup-1")?.index).toBeGreaterThan(0);
      expect(findMarkdownFragment(pieces, "#missing")).toBeNull();

      const { container } = yield* mountPreview(file);
      expect(page.getByRole("link", { name: "the docs" }).element().getAttribute("href")).toBe(
        "https://example.com/docs",
      );
      const note = () =>
        [...container.querySelectorAll("li")].find((item) =>
          item.textContent?.includes("Details live here."),
        );
      // Not drawn once the list settles on the pieces in view (see the test above).
      yield* Effect.promise(() => expectElement.poll(note, { timeout: 20_000 }).toBeUndefined());
      // The reference's link is an inline box with no height, which the pointer can't press.
      container.querySelector<HTMLElement>("a[data-footnote-ref]")?.click();
      yield* Effect.promise(() =>
        expectElement.poll(() => inView(note()), { timeout: 20_000 }).toBe(true),
      );

      const second = () =>
        [...container.querySelectorAll("h1")].find(
          (heading) => heading.textContent === "Setup" && heading.id.endsWith("setup-1"),
        );
      const scroller = container.querySelector<HTMLElement>("[data-virtual-list-viewport]");
      if (!scroller) throw new Error("no scroller");
      // The reader scrolls back up: a wheel ends the list's hold on the footnote it jumped to.
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
      scroller.scrollTop = 0;
      yield* Effect.promise(() =>
        expectElement
          .poll(() => page.getByRole("link", { name: "the second setup" }).query(), {
            timeout: 20_000,
          })
          .not.toBeNull(),
      );
      yield* Effect.promise(() =>
        userEvent.click(page.getByRole("link", { name: "the second setup" })),
      );
      yield* Effect.promise(() =>
        expectElement.poll(() => atTop(second()), { timeout: 20_000 }).toBe(true),
      );
    }).pipe(Effect.provide(TestLayer)),
);

it("prefers the id a link names over an earlier one that only an older link form matches, as apps/web (#65162)", () => {
  const pieces = markdownPieces(
    `# Deployment\n\n${filler}# User Content Deployment\n\n<a id="#topic">Topic</a>`,
  );
  expect(findMarkdownFragment(pieces, "#user-content-deployment")).toEqual({
    index: pieces.length - 1,
    id: "user-content-deployment",
  });
  expect(findMarkdownFragment(pieces, "#%23topic")?.id).toBe("#topic");
  expect(findMarkdownFragment(markdownPieces("# Deployment"), "#user-content-deployment")).toEqual({
    index: 0,
    id: "deployment",
  });
});

it("drops unsafe link protocols, as apps/web (#65162)", () => {
  const [piece] = markdownPieces(
    `[a](javascript:alert(1)) <a href="javascript:alert(1)">b</a> [c][c]\n\n[c]: javascript:alert(1)`,
  );
  const template = document.createElement("template");
  template.innerHTML = piece?.html ?? "";
  const links = [...template.content.querySelectorAll("a")];
  expect(links).toHaveLength(3);
  for (const link of links) expect(link.getAttribute("href") ?? "").toBe("");
});

it("cuts inside a wrapper around the whole file, and shows one huge block as text, as apps/web (#65162)", () => {
  const code = "    x = 1\n".repeat(20_000);
  const pieces = markdownPieces(
    `<div align="center" id="top">\n\n${`${filler}## Part\n\n`.repeat(3)}\`\`\`py\n${code}\`\`\`\n\n</div>\n\nEnd`,
  );
  expect(pieces.length).toBeGreaterThan(4);
  const wrappers = pieces.flatMap((piece) => {
    const template = document.createElement("template");
    template.innerHTML = piece.html;
    return [...template.content.querySelectorAll("div")];
  });
  expect(wrappers.map((wrapper) => wrapper.getAttribute("align"))).toEqual(
    pieces.slice(0, -1).map(() => "center"),
  );
  expect(wrappers.filter((wrapper) => wrapper.id !== "")).toHaveLength(1);
  expect(pieces.flatMap((piece) => piece.plainText ?? [])).toEqual([code.trimEnd()]);
});
