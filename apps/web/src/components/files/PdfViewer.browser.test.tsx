import { expect, it, vi } from "vite-plus/test";
import { useState } from "react";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";

// Vite serves the worker module through its transform with an inline source map (6.8 MB for
// a 1.3 MB file), which dominated this test under CPU contention. A blob of the raw file is the
// same code without the dev-server cost.
vi.mock(import("pdfjs-dist/build/pdf.worker.min.mjs?url"), async () => {
  const { default: source } = await import("pdfjs-dist/build/pdf.worker.min.mjs?raw");
  return {
    default: URL.createObjectURL(new Blob([source], { type: "text/javascript" })),
  };
});

// Holds one page's Find text until the test opens it, so a scan can be observed mid-flight.
const findGate = vi.hoisted(() => ({ page: 0, open: () => {}, opened: Promise.resolve() }));
const textReads = vi.hoisted(() => ({ count: 0 }));
vi.mock(import("./pdfDocument"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    openPdf: (bytes) => {
      const task = actual.openPdf(bytes);
      const promise = task.promise.then((document) => {
        const getPage = document.getPage.bind(document);
        document.getPage = async (number) => {
          const page = await getPage(number);
          // pdf.js returns the same page object on every call, so wrap it once.
          if (Object.hasOwn(page, "getTextContent")) return page;
          const getTextContent = page.getTextContent.bind(page);
          page.getTextContent = async (params) => {
            textReads.count++;
            if (number === findGate.page) await findGate.opened;
            return getTextContent(params);
          };
          return page;
        };
        return document;
      });
      return Object.defineProperty(task, "promise", { value: promise });
    },
  };
});

import PdfViewer, { type PdfViewState } from "./PdfViewer";
import { readPdfBinaryAsset } from "./pdfDocument";

// Page 1 is a short banner whose title is drawn in two runs with a font change, so pdf.js
// splits it into two text spans. Page 2 is a letter page rotated a quarter turn.
function testPdf(
  pages: { box: string; rotate: number; text: string; annots?: string }[] = [
    {
      box: "0 0 612 140",
      rotate: 0,
      text: "BT /F1 24 Tf 30 70 Td (Quarter) Tj /F2 24 Tf (ly outlook) Tj ET",
    },
    { box: "0 0 612 792", rotate: 90, text: "BT /F1 24 Tf 30 700 Td (Budget and risks) Tj ET" },
  ],
) {
  const fonts = 3 + pages.length * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ")}] >>`,
    ...pages.flatMap(({ box, rotate, text, annots = "" }, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Rotate ${rotate}${annots && ` /Annots [${annots}]`} /Resources << /Font << /F1 ${fonts} 0 R /F2 ${fonts + 1} 0 R >> >> /Contents ${4 + index * 2} 0 R >>`,
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
  ];
  let source = "%PDF-1.4\n";
  const offsets: number[] = [];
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

it("fits the width, then finds split and rotated text and jumps to its page", async () => {
  textReads.count = 0;
  const url = URL.createObjectURL(testPdf());
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:500px;height:600px";
    container.role = "dialog";
    container.tabIndex = -1;
    await using screen = await render(<PdfViewer src={url} title="Planning PDF" />, {
      container,
    });
    // The milestone is pdf.js booting its worker and parsing the document, not a frame count.
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    const region = screen.container.querySelector<HTMLElement>('[role="region"]')!;
    // Fit width follows the measured viewport, which settles once the scrollbar appears.
    await vi.waitFor(() => {
      const canvas = region.querySelector('canvas[aria-label="Page 1"]')!;
      expect(canvas.getBoundingClientRect().width).toBe(region.clientWidth - 32);
      expect(region.scrollWidth).toBe(region.clientWidth);
    });

    const find = screen.getByRole("searchbox", { name: "Find in PDF" });
    await expect.element(find).not.toBeInTheDocument();
    // A file dialog opens with focus outside the viewer.
    container.focus();
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
    await expect.element(find).toHaveFocus();
    await find.fill("quarterly outlook");
    await expect.element(screen.getByRole("status")).toHaveTextContent("1/1");
    await vi.waitFor(() =>
      expect(
        Array.from(region.querySelectorAll(".pdf-find-match"), (span) => span.textContent),
      ).toEqual(["Quarter", "ly outlook"]),
    );
    await vi.waitFor(() => expect(textReads.count).toBe(2));

    await find.fill("budget");
    await expect.element(screen.getByText("2 / 2 pages")).toBeVisible();
    await expect.element(screen.getByRole("status")).toHaveTextContent("1/1");
    // Refining the query reuses each page's text from the first search.
    expect(textReads.count).toBe(2);
    const rotated = await vi.waitFor(() => {
      const span = Array.from(region.querySelectorAll("[data-pdf-text-layer] span")).find(
        (node) => node.textContent === "Budget and risks",
      );
      expect(span).toBeDefined();
      return span!;
    });
    // The rotated page's text runs top to bottom inside the page, so a selection lands on it.
    const textBounds = rotated.getBoundingClientRect();
    const pageBounds = rotated.closest("[data-pdf-text-layer]")!.getBoundingClientRect();
    expect(textBounds.height).toBeGreaterThan(textBounds.width);
    expect(textBounds.width).toBeGreaterThan(0);
    expect(textBounds.left).toBeGreaterThanOrEqual(pageBounds.left - 1);
    expect(textBounds.top).toBeGreaterThanOrEqual(pageBounds.top - 1);
    expect(textBounds.right).toBeLessThanOrEqual(pageBounds.right + 1);
    expect(textBounds.bottom).toBeLessThanOrEqual(pageBounds.bottom + 1);
    expect(getComputedStyle(rotated).userSelect).toBe("text");
    const range = document.createRange();
    range.selectNodeContents(rotated);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.toString()).toBe("Budget and risks");
    selection.removeAllRanges();

    await userEvent.keyboard("{Escape}");
    await expect.element(find).not.toBeInTheDocument();
    await vi.waitFor(() => expect(region.querySelector(".pdf-find-match")).toBeNull());
    await expect.element(screen.getByRole("region", { name: "Planning PDF" })).toHaveFocus();
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
    await expect.element(find).toHaveFocus();
    await expect.element(find).toHaveValue("");
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("uses Shift+Enter to go backward through matching PDF pages", async () => {
  const pdf = testPdf(
    [1, 2, 3].map((page) => ({
      box: "0 0 612 792",
      rotate: 0,
      text: `BT /F1 24 Tf 30 700 Td (Budget page ${page}) Tj ET`,
    })),
  );
  const url = URL.createObjectURL(pdf);
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:500px;height:600px";
    await using screen = await render(<PdfViewer src={url} title="Budget PDF" />, { container });
    await expect.element(screen.getByText("1 / 3 pages"), { timeout: 10_000 }).toBeVisible();
    (screen.getByRole("region", { name: "Budget PDF" }).element() as HTMLElement).focus();
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
    const find = screen.getByRole("searchbox", { name: "Find in PDF" });
    await find.fill("budget");
    const status = screen.getByRole("status");
    await expect.element(status).toHaveTextContent("1/3");
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await expect.element(status).toHaveTextContent("3/3");
    await expect.element(screen.getByText("3 / 3 pages")).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(status).toHaveTextContent("1/3");
    await userEvent.keyboard("{Enter}");
    await expect.element(status).toHaveTextContent("2/3");
    await userEvent.keyboard("{ControlOrMeta>}g{/ControlOrMeta}");
    await expect.element(status).toHaveTextContent("3/3");
    await userEvent.keyboard("{ControlOrMeta>}{Shift>}G{/Shift}{/ControlOrMeta}");
    await expect.element(status).toHaveTextContent("2/3");
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("offers to load a large remote PDF and reports an unavailable PDF separately", async () => {
  const url = "https://files.example.test/planning.pdf";
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(
    async () =>
      new Response(testPdf(), {
        headers: { "content-length": String(51 * 1024 * 1024) },
      }),
  );
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    input === url ? fetch(input, init) : originalFetch(input, init),
  );
  try {
    await using screen = await render(
      <PdfViewer src={url} title="Remote PDF" actions={<button type="button">Save file</button>} />,
    );
    const saveFile = screen.getByRole("button", { name: "Save file", exact: true });
    await expect
      .element(screen.getByText("This file is too large to preview.", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("51.0 MB", { exact: true })).toBeVisible();
    await expect.element(saveFile).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Next page" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Zoom in" })).not.toBeInTheDocument();
    const region = screen.getByRole("region", { name: "Remote PDF" });
    (region.element() as HTMLElement).focus();
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
    await expect
      .element(screen.getByRole("searchbox", { name: "Find in PDF" }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Load anyway" }).click();
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    await expect.element(saveFile).toBeVisible();

    await screen.rerender(<PdfViewer key="local" src={url} title="Local PDF" isLocalFile />);
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(3);

    fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await screen.rerender(<PdfViewer key="missing" src={url} title="Missing PDF" />);
    await expect
      .element(screen.getByText("This file is unavailable.", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Load anyway" }))
      .not.toBeInTheDocument();
    // The document had not loaded when the connection came back.
    await screen.rerender(<PdfViewer key="missing" src={url} title="Missing PDF" reconnects={1} />);
    await expect.element(screen.getByRole("button", { name: "Load anyway" })).toBeVisible();

    fetch
      .mockResolvedValueOnce(new Response(null, { status: 413 }))
      .mockResolvedValueOnce(
        new Response(null, { headers: { "content-length": String(75 * 1024 * 1024) } }),
      );
    await screen.rerender(<PdfViewer key="probe" src={url} title="PDF with no size header" />);
    await expect.element(screen.getByText("75.0 MB", { exact: true })).toBeVisible();
    expect(fetch).toHaveBeenLastCalledWith(url, expect.objectContaining({ method: "HEAD" }));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("zooms on a trackpad pinch, which Chromium sends as a ctrl wheel", async () => {
  const url = URL.createObjectURL(testPdf());
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:500px;height:600px";
    await using screen = await render(<PdfViewer src={url} title="Pinch PDF" />, { container });
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    const region = screen.container.querySelector<HTMLElement>('[role="region"]')!;
    const page = await vi.waitFor(() => {
      const canvas = region.querySelector<HTMLCanvasElement>('canvas[aria-label="Page 1"]')!;
      expect(canvas.getBoundingClientRect().width).toBe(region.clientWidth - 32);
      return canvas;
    });
    const fitted = page.getBoundingClientRect().width;
    const { left, top } = page.getBoundingClientRect();

    const pinch = new WheelEvent("wheel", {
      deltaY: -50,
      ctrlKey: true,
      clientX: left + 20,
      clientY: top + 20,
      bubbles: true,
      cancelable: true,
    });
    page.dispatchEvent(pinch);

    // Without preventDefault the browser zooms the whole app instead of the PDF.
    expect(pinch.defaultPrevented).toBe(true);
    await expect
      .element(screen.getByRole("button", { name: "Fit width" }))
      .not.toHaveTextContent("Fit width");
    await vi.waitFor(() =>
      expect(
        region.querySelector('canvas[aria-label="Page 1"]')!.getBoundingClientRect().width,
      ).toBeGreaterThan(fitted),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("zooms on a Safari trackpad pinch, which arrives as gesture events", async () => {
  const url = URL.createObjectURL(testPdf());
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:500px;height:600px";
    await using screen = await render(<PdfViewer src={url} title="Gesture PDF" />, { container });
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    const region = screen.container.querySelector<HTMLElement>('[role="region"]')!;
    const page = await vi.waitFor(() => {
      const canvas = region.querySelector<HTMLCanvasElement>('canvas[aria-label="Page 1"]')!;
      expect(canvas.getBoundingClientRect().width).toBe(region.clientWidth - 32);
      return canvas;
    });
    const fitted = page.getBoundingClientRect().width;
    const { left, top } = page.getBoundingClientRect();
    const gesture = (type: string, scale: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { scale, clientX: left + 20, clientY: top + 20 });
      page.dispatchEvent(event);
      return event;
    };

    expect(gesture("gesturestart", 1).defaultPrevented).toBe(true);
    expect(gesture("gesturechange", 1.2).defaultPrevented).toBe(true);
    await expect
      .element(screen.getByRole("button", { name: "Fit width" }))
      .not.toHaveTextContent("Fit width");
    await vi.waitFor(() =>
      expect(
        region.querySelector('canvas[aria-label="Page 1"]')!.getBoundingClientRect().width,
      ).toBeGreaterThan(fitted),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("keeps the point under a pinch in place when the parent stores each view change", async () => {
  const url = URL.createObjectURL(
    testPdf([
      { box: "0 0 612 792", rotate: 0, text: "BT /F1 24 Tf 30 700 Td (One) Tj ET" },
      { box: "0 0 612 792", rotate: 0, text: "BT /F1 24 Tf 30 700 Td (Two) Tj ET" },
    ]),
  );
  // Like BrowserDocumentFrame: the parent re-renders the viewer on every view change.
  function Host() {
    const [view, setView] = useState<PdfViewState>({ page: 0, offset: 0, zoom: null, left: 0 });
    return <PdfViewer src={url} title="Host PDF" initialView={view} onViewChange={setView} />;
  }
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:500px;height:600px";
    await using screen = await render(<Host />, { container });
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    const region = screen.container.querySelector<HTMLElement>('[role="region"]')!;
    const canvas = () => region.querySelector<HTMLCanvasElement>('canvas[aria-label="Page 1"]')!;
    await vi.waitFor(() =>
      expect(canvas().getBoundingClientRect().width).toBe(region.clientWidth - 32),
    );
    const start = canvas().getBoundingClientRect();
    const x = start.left + start.width / 2;
    const y = start.top + start.height * 0.6;
    // Screen position of the page point that started under the pointer.
    const fraction = (y - start.top) / start.height;
    const pointY = () => {
      const { top, height } = canvas().getBoundingClientRect();
      return top + fraction * height;
    };

    for (let step = 0; step < 3; step++) {
      const width = canvas().getBoundingClientRect().width;
      canvas().dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: -25,
          ctrlKey: true,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        }),
      );
      await vi.waitFor(() => expect(canvas().getBoundingClientRect().width).toBeGreaterThan(width));
    }

    expect(Math.abs(pointY() - y)).toBeLessThan(3);
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("keeps toolbar button positions stable across fit-width and manual zoom levels", async () => {
  const url = URL.createObjectURL(testPdf());
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:500px;height:400px";
    await using screen = await render(<PdfViewer src={url} title="Zoom stability PDF" />, {
      container,
    });
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();

    const fitButton = screen.getByRole("button", { name: "Fit width" });
    const zoomOut = screen.getByRole("button", { name: "Zoom out" });
    const zoomIn = screen.getByRole("button", { name: "Zoom in" });
    const prevPage = screen.getByRole("button", { name: "Previous page" });
    const nextPage = screen.getByRole("button", { name: "Next page" });

    const measure = () => {
      const origin = container.getBoundingClientRect().left;
      return {
        prevLeft: prevPage.element().getBoundingClientRect().left - origin,
        nextLeft: nextPage.element().getBoundingClientRect().left - origin,
        zoomOutLeft: zoomOut.element().getBoundingClientRect().left - origin,
        fitLeft: fitButton.element().getBoundingClientRect().left - origin,
        fitWidth: fitButton.element().getBoundingClientRect().width,
        zoomInLeft: zoomIn.element().getBoundingClientRect().left - origin,
      };
    };

    await expect.element(fitButton).toHaveTextContent("Fit width");
    expect(getComputedStyle(fitButton.element().firstElementChild!).fontVariantNumeric).toContain(
      "tabular-nums",
    );
    const baseline = measure();

    const seenLabels = new Set<string>([fitButton.element().textContent?.trim() ?? ""]);

    await zoomOut.click();
    await expect.element(fitButton).not.toHaveTextContent("Fit width");
    const firstZoomLabel = fitButton.element().textContent?.trim() ?? "";
    expect(firstZoomLabel).toMatch(/^\d+%$/);
    seenLabels.add(firstZoomLabel);
    expect(measure()).toEqual(baseline);

    await zoomOut.click();
    await vi.waitFor(() => {
      const label = fitButton.element().textContent?.trim() ?? "";
      expect(seenLabels.has(label)).toBe(false);
    });
    seenLabels.add(fitButton.element().textContent?.trim() ?? "");
    expect(measure()).toEqual(baseline);

    await zoomIn.click();
    await zoomIn.click();
    await zoomIn.click();
    await vi.waitFor(() => {
      const label = fitButton.element().textContent?.trim() ?? "";
      expect(Number.parseInt(label, 10)).toBeGreaterThanOrEqual(100);
    });
    expect(measure()).toEqual(baseline);

    await fitButton.click();
    await expect.element(fitButton).toHaveTextContent("Fit width");
    expect(measure()).toEqual(baseline);
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("decodes inlined PDF binary assets without fetch, which desktop's CSP blocks for data URLs", async () => {
  const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
  const dataUrl = `data:application/octet-stream;base64,${btoa(String.fromCharCode(...bytes))}`;
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));

  expect(await readPdfBinaryAsset(dataUrl, "cmaps")).toEqual(bytes);
  expect(fetch).not.toHaveBeenCalled();
});
