import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import * as Toast from "../../ui/Toast.ts";
import { readPdfBinaryAsset } from "./pdfDocument.ts";
import { PdfPreview } from "./PdfPreview.ts";

/** Page 1's title is drawn in two runs with a font change, so pdf.js splits it into two spans. */
const PLANNING_PAGES = [
  {
    box: "0 0 612 140",
    text: "BT /F1 24 Tf 30 70 Td (Quarter) Tj /F2 24 Tf (ly outlook) Tj ET",
  },
  { box: "0 0 612 792", text: "BT /F1 24 Tf 30 700 Td (ISTANBUL office) Tj ET" },
];

function testPdf(pages: ReadonlyArray<{ box: string; text: string }> = PLANNING_PAGES) {
  const fonts = 3 + pages.length * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ")}] >>`,
    ...pages.flatMap(({ box, text }, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Resources << /Font << /F1 ${fonts} 0 R /F2 ${fonts + 1} 0 R >> >> /Contents ${4 + index * 2} 0 R >>`,
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
  ];
  let source = "%PDF-1.4\n";
  const offsets: Array<number> = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(source.length);
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = source.length;
  source += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Blob([source], { type: "application/pdf" });
}

const Host = Html.component({
  name: "PdfPreviewHost",
  props: Schema.Struct({ url: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            h.div.class("flex h-[600px] w-[500px] flex-col").children(
              PdfPreview(h, {
                props: {
                  url: h.props.url,
                  name: "Planning PDF",
                  save: { threadId: null, cwd: "/repo", relativePath: "docs/planning.pdf" },
                },
              }),
            ),
          ],
        }),
    }),
});

const mountPdf = (pdf: Blob) =>
  Effect.gen(function* () {
    const url = yield* Effect.acquireRelease(
      Effect.sync(() => URL.createObjectURL(pdf)),
      (url) => Effect.sync(() => URL.revokeObjectURL(url)),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, { url }, container));
    return container;
  });

it.live("pages a PDF and finds split runs, marking them, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* mountPdf(testPdf());
    const text = () => container.textContent ?? "";
    yield* Effect.promise(() =>
      expectElement.poll(text, { timeout: 20_000 }).toContain("1 / 2 pages"),
    );
    const region = container.querySelector<HTMLElement>('[role="region"]');
    expect(region?.getAttribute("aria-label")).toBe("Planning PDF");
    // apps/web's pdfActions: Save file sits in the PDF's toolbar, after Zoom in.
    const toolbarButtons = Array.from(
      container.querySelectorAll("button"),
      (button) => button.getAttribute("aria-label") ?? "",
    );
    expect(toolbarButtons.indexOf("Save file")).toBeGreaterThan(toolbarButtons.indexOf("Zoom in"));
    yield* Effect.promise(() =>
      expectElement
        .poll(() => region?.querySelector('canvas[aria-label="Page 1"]') !== null, {
          timeout: 20_000,
        })
        .toBe(true),
    );

    region?.focus();
    yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
    const find = yield* Effect.promise(() =>
      expectElement
        .poll(() => container.querySelector<HTMLInputElement>('[role="searchbox"]'))
        .not.toBeNull(),
    ).pipe(Effect.map(() => container.querySelector<HTMLInputElement>('[role="searchbox"]')));
    expect(find?.getAttribute("aria-label")).toBe("Find in PDF");
    expect(document.activeElement).toBe(find);

    yield* Effect.promise(() => userEvent.type(find ?? document.body, "quarterly outlook"));
    const status = () => container.querySelector('[role="status"]')?.textContent ?? "";
    yield* Effect.promise(() => expectElement.poll(status, { timeout: 20_000 }).toBe("1/1"));
    yield* Effect.promise(() =>
      expectElement
        .poll(
          () =>
            Array.from(
              region?.querySelectorAll(".pdf-find-match") ?? [],
              (span) => span.textContent,
            ),
          { timeout: 20_000 },
        )
        .toEqual(["Quarter", "ly outlook"]),
    );

    // Escape closes Find, which clears the marks and hands focus back to the pages.
    yield* Effect.promise(() => userEvent.keyboard("{Escape}"));
    yield* Effect.promise(() =>
      expectElement.poll(() => container.querySelector('[role="searchbox"]')).toBeNull(),
    );
    yield* Effect.promise(() =>
      expectElement.poll(() => region?.querySelectorAll(".pdf-find-match").length).toBe(0),
    );
    expect(document.activeElement).toBe(region);
  }).pipe(Effect.provide(LayersFixtures.makeBrowser())),
);

it.live("Shift+Enter goes back through matching pages, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* mountPdf(
      testPdf(
        [1, 2, 3].map((page) => ({
          box: "0 0 612 792",
          text: `BT /F1 24 Tf 30 700 Td (Budget page ${page}) Tj ET`,
        })),
      ),
    );
    const text = () => container.textContent ?? "";
    yield* Effect.promise(() =>
      expectElement.poll(text, { timeout: 20_000 }).toContain("1 / 3 pages"),
    );
    container.querySelector<HTMLElement>('[role="region"]')?.focus();
    yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
    yield* Effect.promise(() =>
      expectElement
        .poll(() => container.querySelector('[role="searchbox"]') === document.activeElement)
        .toBe(true),
    );
    yield* Effect.promise(() => userEvent.keyboard("budget"));
    const status = () => container.querySelector('[role="status"]')?.textContent ?? "";
    yield* Effect.promise(() => expectElement.poll(status, { timeout: 20_000 }).toBe("1/3"));
    yield* Effect.promise(() => userEvent.keyboard("{Shift>}{Enter}{/Shift}"));
    yield* Effect.promise(() => expectElement.poll(status).toBe("3/3"));
    yield* Effect.promise(() => expectElement.poll(text).toContain("3 / 3 pages"));
    yield* Effect.promise(() => userEvent.keyboard("{Enter}"));
    yield* Effect.promise(() => expectElement.poll(status).toBe("1/3"));
    yield* Effect.promise(() => userEvent.keyboard("{Enter}"));
    yield* Effect.promise(() => expectElement.poll(status).toBe("2/3"));
  }).pipe(Effect.provide(LayersFixtures.makeBrowser())),
);

it("decodes inlined PDF binary assets without fetch, which desktop's CSP blocks for data URLs, as apps/web (#62150)", async () => {
  const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
  const dataUrl = `data:application/octet-stream;base64,${btoa(String.fromCharCode(...bytes))}`;
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));

  expect(await readPdfBinaryAsset(dataUrl, "cmaps")).toEqual(bytes);
  expect(fetch).not.toHaveBeenCalled();
});
