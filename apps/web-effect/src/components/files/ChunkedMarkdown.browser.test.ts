import { Component, UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { LargeTextPreview } from "./LargeTextPreview.ts";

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

const TestLayer = LayersFixtures.makeBrowser();

it.live("draws a large Markdown file in pieces, and finds a word in a piece not drawn", () =>
  Effect.gen(function* () {
    const { paragraph, container } = yield* mountPreview(text);
    // Only the pieces in or near view are drawn: a few hundred of the file's paragraphs.
    const paragraphs = () => container.querySelectorAll("p").length;
    expect(paragraphs()).toBeLessThan(PARAGRAPHS / 10);

    // Focus in the text, where a click on it leaves it.
    paragraph(0)?.closest<HTMLElement>("[data-virtual-list-viewport]")?.focus();
    yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
    const find = page.getByRole("searchbox", { name: "Find in file" });
    yield* Effect.promise(() => expectElement.element(find).toHaveFocus());
    yield* Effect.promise(() => userEvent.keyboard("zanzibar"));
    const status = page.getByRole("search", { name: "Find in file" }).getByRole("status");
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
    expect(paragraphs()).toBeLessThan(PARAGRAPHS / 10);
    expect(paragraph(NEAR)).toBeUndefined();
  }).pipe(Effect.provide(TestLayer)),
);

it.live("arrow and page keys scroll the preview opening the file focuses, as apps/web", () =>
  Effect.gen(function* () {
    const { container } = yield* mountPreview(text);
    const target = container.querySelector<HTMLElement>("[data-file-content-focus]");
    expect(target?.matches("[data-workspace-focus-default][data-virtual-list-viewport]")).toBe(
      true,
    );
    target?.focus();
    expect(document.activeElement).toBe(target);
    yield* Effect.promise(() => userEvent.keyboard("{PageDown}"));
    yield* Effect.promise(() =>
      expectElement.poll(() => target?.scrollTop ?? 0).toBeGreaterThan(0),
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.live("a #heading link scrolls to its heading, in a piece not drawn too, as apps/web", () =>
  Effect.gen(function* () {
    const headed = [
      "# Contents\n\n- [Near section](#near-section)\n- [Far section](#far-section)\n\n",
      ...Array.from(
        { length: PARAGRAPHS },
        (_, index) =>
          `${index === NEAR ? "## Near section\n\n" : index === FAR ? "## Far section\n\n" : ""}Paragraph ${index} says nothing worth finding here.\n\n`,
      ),
    ].join("");
    const { container } = yield* mountPreview(headed);
    const hash = location.hash;
    const heading = (name: string) =>
      [...container.querySelectorAll("h2")].find((element) => element.textContent === name);
    const atTop = (name: string) => {
      const target = heading(name);
      const scroller = target?.closest("[data-virtual-list-viewport]");
      if (!target || !scroller) return false;
      return (
        Math.abs(target.getBoundingClientRect().top - scroller.getBoundingClientRect().top) < 4
      );
    };

    yield* Effect.promise(() => userEvent.click(page.getByRole("link", { name: "Near section" })));
    yield* Effect.promise(() => expectElement.poll(() => atTop("Near section")).toBe(true));
    expect(heading("Near section")?.id).toBe("user-content-near-section");

    // The far heading's piece is not drawn until the link asks for it.
    expect(heading("Far section")).toBeUndefined();
    heading("Near section")?.closest("[data-virtual-list-viewport]")?.scrollTo({ top: 0 });
    yield* Effect.promise(() => userEvent.click(page.getByRole("link", { name: "Far section" })));
    yield* Effect.promise(() =>
      expectElement.poll(() => atTop("Far section"), { timeout: 20_000 }).toBe(true),
    );
    // The fragment never reaches the URL, where desktop keeps its route.
    expect(location.hash).toBe(hash);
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

it.live("heading links number repeated headings across the whole file, as apps/web", () =>
  Effect.gen(function* () {
    const headed = [
      "[First setup](#setup-1) [Second setup](#setup-2)\n\n## Setup\n\n",
      ...Array.from(
        { length: PARAGRAPHS },
        (_, index) =>
          `${index === NEAR ? "## Setup\n\n" : ""}Paragraph ${index} says nothing worth finding here.\n\n`,
      ),
      // A later explicit id takes the bare slug, so the headings are setup-1 and setup-2.
      '<a id="setup">Explicit</a>\n',
    ].join("");
    const { container } = yield* mountPreview(headed);
    const setups = () =>
      [...container.querySelectorAll("h2")].filter((element) => element.textContent === "Setup");
    const scroller = () => container.querySelector("[data-virtual-list-viewport]");
    const atTop = (target: Element | undefined) =>
      target !== undefined &&
      Math.abs(
        target.getBoundingClientRect().top - (scroller()?.getBoundingClientRect().top ?? NaN),
      ) < 4;

    yield* Effect.promise(() => userEvent.click(page.getByRole("link", { name: "Second setup" })));
    yield* Effect.promise(() => expectElement.poll(() => atTop(setups()[1])).toBe(true));
    scroller()?.scrollTo({ top: 0 });
    yield* Effect.promise(() => userEvent.click(page.getByRole("link", { name: "First setup" })));
    yield* Effect.promise(() => expectElement.poll(() => atTop(setups()[0])).toBe(true));
  }).pipe(Effect.provide(TestLayer)),
);

it.live(
  "Cmd/Ctrl+F in the text takes an open find's focus and selects its query, as apps/web",
  () =>
    Effect.gen(function* () {
      const { paragraph } = yield* mountPreview(text);
      const focusText = () => {
        const viewport = paragraph(0)?.closest<HTMLElement>("[data-virtual-list-viewport]");
        viewport?.focus();
        expect(document.activeElement).toBe(viewport);
      };
      focusText();
      yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
      const find = page.getByRole("searchbox", { name: "Find in file" });
      yield* Effect.promise(() => expectElement.element(find).toHaveFocus());
      yield* Effect.promise(() => userEvent.keyboard("zanzibar"));

      focusText();
      yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
      yield* Effect.promise(() => expectElement.element(find).toHaveFocus());
      const input = find.element();
      const selected = () =>
        input instanceof HTMLInputElement ? [input.selectionStart, input.selectionEnd] : null;
      expect(selected()).toEqual([0, "zanzibar".length]);

      // In the field too, the shortcut selects the query again.
      yield* Effect.promise(() => userEvent.keyboard("{ArrowRight}"));
      expect(selected()).toEqual(["zanzibar".length, "zanzibar".length]);
      yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
      yield* Effect.promise(() => expectElement.poll(selected).toEqual([0, "zanzibar".length]));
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
