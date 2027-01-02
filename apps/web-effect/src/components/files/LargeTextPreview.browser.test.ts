import * as Component from "effect/ui/Component";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";

import { I18n } from "../../i18n/I18n.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { LargeTextPreview } from "./LargeTextPreview.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";

const LINES = 30_000;
const text = Array.from(
  { length: LINES },
  (_, index) => `  package-${index}: { version: 1.0.${index}, resolution: sha512 }\n`,
).join("");
const MEGABYTE = 1024 * 1024;

const Host = Html.component({
  name: "LargeTextPreviewHost",
  props: Schema.Struct({ url: Schema.String }),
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
            children: [
              h.div.class("flex h-[400px] w-[600px] flex-col").children(
                LargeTextPreview(h, {
                  props: {
                    url: h.props.url,
                    name: "pnpm-lock.yaml",
                    preview: text.slice(0, MEGABYTE),
                    sizeBytes: text.length,
                    theme: "dark",
                    wrap: false,
                    delimiter: null,
                    markdownCwd: null,
                  },
                }),
              ),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

const renderedLines = (container: Element) =>
  [...container.querySelectorAll("diffs-container")].flatMap((file) => [
    ...(file.shadowRoot?.querySelectorAll("[data-line]") ?? []),
  ]);

it.live("draws only the lines in view of a large file, and all of it once downloaded", () =>
  Effect.gen(function* () {
    const url = yield* Effect.acquireRelease(
      Effect.sync(() => URL.createObjectURL(new Blob([text]))),
      (url) => Effect.sync(() => URL.revokeObjectURL(url)),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, { url }, container));

    yield* Effect.promise(() =>
      expectElement
        .poll(() => renderedLines(container).length, { timeout: 20_000 })
        .toBeGreaterThan(0),
    );
    const scroller = container.querySelector<HTMLElement>('[aria-label="File contents"]');
    expect(scroller).not.toBeNull();
    // The whole file arrived: the scroll range covers every line, not the first megabyte's.
    yield* Effect.promise(() =>
      expectElement
        .poll(() => scroller?.scrollHeight ?? 0, { timeout: 20_000 })
        .toBeGreaterThan(LINES * 15),
    );
    expect(renderedLines(container).length).toBeLessThan(500);

    scroller?.scrollTo({ top: scroller.scrollHeight });
    yield* Effect.promise(() =>
      expectElement
        .poll(
          () =>
            renderedLines(container).some((line) =>
              line.textContent?.includes(`package-${LINES - 1}:`),
            ),
          { timeout: 20_000 },
        )
        .toBe(true),
    );
    expect(renderedLines(container).length).toBeLessThan(500);

    // A hidden panel tab keeps its view: showing it again draws the same lines where they were.
    const top = scroller?.scrollTop ?? 0;
    const file = container.querySelector("diffs-container");
    container.hidden = true;
    yield* Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    container.hidden = false;
    yield* Effect.promise(() =>
      expectElement
        .poll(() => renderedLines(container).length, { timeout: 20_000 })
        .toBeGreaterThan(0),
    );
    expect(container.querySelector('[aria-label="File contents"]')).toBe(scroller);
    expect(container.querySelector("diffs-container")).toBe(file);
    expect(scroller?.scrollTop).toBe(top);
  }).pipe(Effect.provide(makeBrowserApp())),
);

const csv = "name,count\n" + Array.from({ length: 500 }, (_, i) => `item,${i}`).join("\n");

const CsvHost = Html.component({
  name: "LargeTextPreviewCsvHost",
  props: Schema.Struct({ url: Schema.String, text: Schema.optional(Schema.String) }),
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
            children: [
              h.div.class("flex h-[400px] w-[600px] flex-col").children(
                LargeTextPreview(h, {
                  props: {
                    url: h.props.url,
                    name: "items.csv",
                    preview: h.props.text ?? csv,
                    sizeBytes: (h.props.text ?? csv).length,
                    theme: "dark",
                    wrap: false,
                    delimiter: ",",
                    markdownCwd: null,
                    ...(h.props.text === undefined ? {} : { text: h.props.text }),
                  },
                }),
              ),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

const mountCsv = (props: { readonly url: string; readonly text?: string }) =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(CsvHost, props, container));
    const table = yield* Effect.promise(() =>
      expectElement
        .poll(() => container.querySelector<HTMLElement>('[role="table"] [role="row"]'), {
          timeout: 20_000,
        })
        .not.toBeNull()
        .then(() => container.querySelector<HTMLElement>('[role="table"]')!),
    );
    return { container, table };
  });

const selectAllKey = (key: string) => {
  const mac = /mac/i.test(navigator.platform);
  return new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    code: "KeyA",
    key,
    ...(mac ? { metaKey: true } : { ctrlKey: true }),
  });
};

const copyEvent = () => {
  const clipboardData = new DataTransfer();
  return {
    clipboardData,
    event: new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData }),
  };
};

it.live("Select All then Copy reads every row of a downloaded CSV through the worker", () =>
  Effect.gen(function* () {
    const url = yield* Effect.acquireRelease(
      Effect.sync(() => URL.createObjectURL(new Blob([csv]))),
      (url) => Effect.sync(() => URL.revokeObjectURL(url)),
    );
    // Without the async clipboard the file is staged for the next native copy, as apps/web.
    const descriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }),
      ),
      () =>
        Effect.sync(() => descriptor && Object.defineProperty(navigator, "clipboard", descriptor)),
    );
    const { container, table } = yield* mountCsv({ url });
    yield* Effect.promise(() =>
      expectElement
        .poll(() => container.textContent?.includes("500 rows"), { timeout: 20_000 })
        .toBe(true),
    );
    table.dispatchEvent(selectAllKey("a"));
    expect(table.ownerDocument.getSelection()?.toString()).not.toContain("item\t499");
    const first = copyEvent();
    expect(table.dispatchEvent(first.event)).toBe(false);
    expect(first.clipboardData.getData("text/plain")).toBe("");
    yield* Effect.promise(() =>
      expectElement
        .poll(() => document.body.textContent?.includes("File ready to copy. Press Copy again."), {
          timeout: 20_000,
        })
        .toBe(true),
    );
    const second = copyEvent();
    expect(table.dispatchEvent(second.event)).toBe(false);
    expect(second.clipboardData.getData("text/plain")).toBe(csv);
  }).pipe(Effect.provide(makeBrowserApp())),
);

it.live("copies selected CSV cells as rows and columns", () =>
  Effect.gen(function* () {
    const lines = [
      "name,city,note",
      'Ann,,"tab\there"',
      'Bob,Rome,"say ""hi""\nbye"',
      "שלום,=1+1,-5",
      "-1 item,-1:30,-5%",
    ];
    const text = lines.join("\n");
    const url = yield* Effect.acquireRelease(
      Effect.sync(() => URL.createObjectURL(new Blob([text]))),
      (url) => Effect.sync(() => URL.revokeObjectURL(url)),
    );
    const { container, table } = yield* mountCsv({ url, text });
    const cell = (row: number, column: number) => {
      const line = row ? `[data-preview-row="${row}"]` : '[role="row"]:not([data-preview-row])';
      const node = table.querySelector(`${line} [aria-colindex="${column}"]`);
      if (!node) throw new Error(`Cell ${row}:${column} is not on the page`);
      return node;
    };
    // The worker sends the rows it has indexed, then every row once indexing ends: the last
    // row's text is there only once the final page is drawn.
    yield* Effect.promise(() =>
      expectElement
        .poll(
          () => container.querySelector('[data-preview-row="4"] [aria-colindex="3"]')?.textContent,
          { timeout: 20_000 },
        )
        .toBe("-5%"),
    );
    /** What Copy writes for the selection, or null when the browser copies itself. */
    const copy = (from: [Element, number], to: [Element, number]) => {
      const point = ([node, offset]: [Element, number]) =>
        [node.firstChild ?? node, offset] as const;
      document.getSelection()!.setBaseAndExtent(...point(from), ...point(to));
      const { clipboardData, event } = copyEvent();
      return from[0].dispatchEvent(event) ? null : clipboardData.getData("text/plain");
    };
    expect(copy([cell(0, 1), 0], [cell(3, 3), 2])).toBe(
      'name\tcity\tnote\r\nAnn\t\t"tab\there"\r\nBob\tRome\t"say ""hi""\nbye"\r\nשלום\t\'=1+1\t-5',
    );
    // A half-selected cell gives its selected half, and the first row keeps its columns.
    expect(copy([cell(2, 2), 2], [cell(3, 1), 2])).toBe('\tme\t"say ""hi""\nbye"\r\nשל');
    // Only a plain signed number goes without the apostrophe.
    expect(copy([cell(4, 1), 0], [cell(4, 3), 3])).toBe("'-1 item\t-1:30\t-5%");
    // One cell stays the browser's.
    expect(copy([cell(2, 1), 0], [cell(2, 1), 2])).toBeNull();
  }).pipe(Effect.provide(makeBrowserApp())),
);

const logText = "first\n\nthird\n\n\n\tsixth\n";

const PlainHost = Html.component({
  name: "LargeTextPreviewPlainHost",
  props: Schema.Struct({ url: Schema.String }),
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
            children: [
              h.div.class("flex h-[400px] w-[600px] flex-col").children(
                LargeTextPreview(h, {
                  props: {
                    url: h.props.url,
                    name: "notes.log",
                    preview: logText,
                    // Past the full-text viewer's limit, so the worker's line list draws it.
                    sizeBytes: 65 * MEGABYTE,
                    theme: "dark",
                    wrap: false,
                    delimiter: null,
                    markdownCwd: null,
                    isLocalFile: true,
                  },
                }),
              ),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

it.live(
  "keeps blank lines when copying selected lines of a large text file, as apps/web (#67204)",
  () =>
    Effect.gen(function* () {
      const url = yield* Effect.acquireRelease(
        Effect.sync(() => URL.createObjectURL(new Blob([logText]))),
        (url) => Effect.sync(() => URL.revokeObjectURL(url)),
      );
      // The worker's pages are held back, as on a busy machine where frames run between the
      // worker's line count and its first page.
      const held: Array<() => void> = [];
      const RealWorker = globalThis.Worker;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          globalThis.Worker = class extends RealWorker {
            override addEventListener(
              type: string,
              listener: EventListenerOrEventListenerObject,
              options?: boolean | AddEventListenerOptions,
            ) {
              if (type !== "message" || typeof listener !== "function")
                return super.addEventListener(type, listener, options);
              super.addEventListener(
                type,
                (event) =>
                  (event as MessageEvent).data?.type === "page"
                    ? held.push(() => listener.call(this, event))
                    : listener.call(this, event),
                options,
              );
            }
          };
        }),
        () => Effect.sync(() => (globalThis.Worker = RealWorker)),
      );
      const frame = Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(PlainHost, { url }, container));
      const lines = () => [
        ...container.querySelectorAll('[aria-label="notes.log"] .whitespace-pre'),
      ];
      yield* Effect.promise(() =>
        expectElement.poll(() => held.length, { timeout: 20_000 }).toBeGreaterThan(0),
      );
      yield* frame;
      yield* frame;
      // As apps/web, the file shows loading, not blank numbered lines, until its first page.
      expect(lines()).toHaveLength(0);
      expect(container.querySelector('[aria-label="Loading file"]')).not.toBeNull();
      for (const release of held.splice(0)) release();
      yield* Effect.promise(() =>
        expectElement
          .poll(() => lines().map((line) => line.textContent), { timeout: 20_000 })
          .toEqual(["first", "", "third", "", "", "\tsixth"]),
      );
      const selection = document.getSelection()!;
      selection.setBaseAndExtent(lines()[0]!.firstChild!, 0, lines()[5]!.firstChild!, 6);
      expect(selection.toString()).toBe("first\n\nthird\n\n\n\tsixth");
      // A redraw (a scroll, another page) keeps the drawn lines, and the selection in them.
      for (const release of held.splice(0)) release();
      container.querySelector('[aria-label="notes.log"]')!.dispatchEvent(new Event("scroll"));
      yield* frame;
      yield* frame;
      expect(selection.toString()).toBe("first\n\nthird\n\n\n\tsixth");
    }).pipe(Effect.provide(makeBrowserApp())),
);
