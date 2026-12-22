import { expect, it, vi } from "vite-plus/test";
import { useState } from "react";
import { userEvent } from "vite-plus/test/browser";

import { RightPanelSheet } from "~/components/RightPanelSheet";
import { isMacPlatform } from "~/lib/utils";
import { act, render } from "../../../test/render";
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
function setup(page: number) {
  findGate.page = page;
  findGate.opened = new Promise((resolve) => (findGate.open = resolve));
}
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

    await find.fill(" ");
    await expect.element(screen.getByRole("status")).toHaveTextContent("0/0");
    await vi.waitFor(() => expect(region.querySelector(".pdf-find-match")).toBeNull());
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
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("keeps the painted page while its width changes, then repaints it without a blank frame", async () => {
  const url = URL.createObjectURL(testPdf());
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:500px;height:600px";
    await using screen = await render(<PdfViewer src={url} title="Resized PDF" />, { container });
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    const region = screen.container.querySelector<HTMLElement>('[role="region"]')!;
    const canvas = region.querySelector<HTMLCanvasElement>('canvas[aria-label="Page 1"]')!;
    const bitmapWidth = () =>
      Math.ceil((region.clientWidth - 32) * Math.min(2, window.devicePixelRatio));
    await vi.waitFor(() => expect(canvas.width).toBe(bitmapWidth()));
    const painted = canvas.width;

    // A canvas loses its pixels when its bitmap is resized, so read them as soon as that happens.
    const repainted = new Promise<number[]>((resolve) =>
      new MutationObserver(() =>
        resolve(Array.from(canvas.getContext("2d")!.getImageData(0, 0, 1, 1).data)),
      ).observe(canvas, { attributeFilter: ["width"] }),
    );
    const resized = new Promise((resolve) => new ResizeObserver(resolve).observe(container));
    container.style.width = "400px";
    await resized;
    expect(canvas.getBoundingClientRect().width).toBe(region.clientWidth - 32);
    expect(canvas.width).toBe(painted);

    expect(await repainted).toEqual([255, 255, 255, 255]);
    expect(canvas.width).toBe(bitmapWidth());
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("keeps the page in view, with its painted canvas, when the pane narrows", async () => {
  const page = { box: "0 0 612 792", rotate: 0, text: "BT /F1 24 Tf 30 700 Td (Text) Tj ET" };
  const url = URL.createObjectURL(testPdf(Array.from({ length: 6 }, () => page)));
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:500px;height:300px";
    await using screen = await render(
      <PdfViewer
        src={url}
        title="Narrowed PDF"
        initialView={{ page: 3, offset: 100, zoom: null, left: 0 }}
      />,
      { container },
    );
    await expect.element(screen.getByText("4 / 6 pages"), { timeout: 10_000 }).toBeVisible();
    const region = screen.container.querySelector<HTMLElement>('[role="region"]')!;
    const canvas = region.querySelector<HTMLCanvasElement>('canvas[aria-label="Page 4"]')!;
    await vi.waitFor(() => expect(canvas.width).toBeGreaterThan(300));

    container.style.width = "300px";
    await vi.waitFor(() => {
      const top = region.getBoundingClientRect().top;
      const box = canvas.getBoundingClientRect();
      expect(box.width).toBe(region.clientWidth - 32);
      expect(box.top).toBeLessThanOrEqual(top);
      expect(box.bottom).toBeGreaterThan(top);
    });
    await expect.element(screen.getByText("4 / 6 pages")).toBeVisible();
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("jumps to the first hit while still counting and keeps later manual navigation", async () => {
  setup(4);
  const page = (text: string) => ({
    box: "0 0 612 792",
    rotate: 0,
    text: `BT /F1 24 Tf 30 700 Td (${text}) Tj ET`,
  });
  const url = URL.createObjectURL(
    testPdf([page("Intro"), page("Needle one"), page("Needle two"), page("Closing")]),
  );
  try {
    await using screen = await render(
      <div className="flex h-[300px] w-[320px]">
        <PdfViewer src={url} title="Searched PDF" />
      </div>,
    );
    await expect.element(screen.getByText("1 / 4 pages")).toBeVisible();
    await screen.getByRole("searchbox", { name: "Find in PDF" }).fill("needle");
    await expect.element(screen.getByText("2 / 4 pages")).toBeVisible();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Searching…");

    await screen.getByRole("button", { name: "Next page", exact: true }).click();
    await expect.element(screen.getByText("3 / 4 pages")).toBeVisible();
    findGate.open();
    await expect.element(screen.getByRole("status")).toHaveTextContent("1/2");
    await expect.element(screen.getByText("3 / 4 pages")).toBeVisible();
  } finally {
    findGate.open();
    URL.revokeObjectURL(url);
  }
});

it("loads a PDF that had not loaded from its new URL once the connection is back", async () => {
  const url = URL.createObjectURL(testPdf());
  const fetch = vi.spyOn(window, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
  const viewer = (src: string, reconnects: number) => (
    <div className="flex h-[300px] w-[320px]">
      <PdfViewer src={src} title="Cut PDF" reconnects={reconnects} />
    </div>
  );
  try {
    await using screen = await render(viewer("/gone.pdf", 0));
    const failure = screen.getByText("The file could not be loaded. Close it and try again.");
    await expect.element(failure).toBeVisible();
    fetch.mockRestore();
    await screen.rerender(viewer(url, 0));
    await expect.element(failure).toBeVisible();
    await screen.rerender(viewer(url, 1));
    await expect.element(screen.getByText("1 / 2 pages")).toBeVisible();
    await screen.rerender(viewer("/gone.pdf", 2));
    await expect.element(screen.getByText("1 / 2 pages")).toBeVisible();
  } finally {
    fetch.mockRestore();
    URL.revokeObjectURL(url);
  }
});

it("restores page, within-page offset and zoom after a remount", async () => {
  const url = URL.createObjectURL(testPdf());
  const viewer = (mount: number, positionKey: string) => (
    <div className="flex h-[300px] w-[320px]">
      <PdfViewer key={mount} src={url} title="Restored PDF" positionKey={positionKey} />
    </div>
  );
  try {
    await using screen = await render(viewer(1, "restore:a"));
    await expect.element(screen.getByText("1 / 2 pages")).toBeVisible();
    await screen.getByRole("button", { name: "Zoom in", exact: true }).click();
    await screen.getByRole("button", { name: "Next page", exact: true }).click();
    await expect.element(screen.getByText("2 / 2 pages")).toBeVisible();
    const region = () => screen.getByRole("region", { name: "Restored PDF" }).element();
    const top = region().scrollTop + 40;
    const scrolled = new Promise((resolve) =>
      region().addEventListener("scroll", resolve, { once: true }),
    );
    region().scrollTop = top;
    await scrolled;
    await vi.waitFor(() => expect(region().scrollTop).toBeCloseTo(top, 0));
    const zoom = screen.container.textContent!.match(/\d+%/)![0];

    await screen.rerender(viewer(2, "restore:a"));
    await expect.element(screen.getByText("2 / 2 pages")).toBeVisible();
    await vi.waitFor(() => expect(region().scrollTop).toBeCloseTo(top, 0));
    await vi.waitFor(() => expect(screen.container.textContent).toContain(zoom));

    await screen.getByRole("button", { name: "Fit width", exact: true }).click();
    await vi.waitFor(() => {
      const canvas = region().querySelector("canvas")!;
      expect(canvas.getBoundingClientRect().width).toBe(region().clientWidth - 32);
    });
    const fitTop = region().scrollTop;
    await screen.rerender(viewer(3, "restore:a"));
    await expect.element(screen.getByText("2 / 2 pages")).toBeVisible();
    await vi.waitFor(() => {
      expect(region().querySelector("canvas")!.getBoundingClientRect().width).toBe(
        region().clientWidth - 32,
      );
      expect(region().scrollTop).toBeCloseTo(fitTop, 0);
    });

    await screen.rerender(viewer(4, "restore:b"));
    await expect.element(screen.getByText("1 / 2 pages")).toBeVisible();
    await expect.element(screen.getByText("Fit width")).toBeVisible();
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("follows a link to another page and exposes a web link", async () => {
  const url = URL.createObjectURL(
    testPdf([
      {
        box: "0 0 612 792",
        rotate: 0,
        text: "BT /F1 24 Tf 30 700 Td (See p. 2) Tj 0 -60 Td (Website) Tj ET",
        annots: [
          "<< /Type /Annot /Subtype /Link /Rect [30 690 200 730] /Border [0 0 0] /Dest [5 0 R /XYZ 0 792 0] >>",
          "<< /Type /Annot /Subtype /Link /Rect [30 630 200 670] /Border [0 0 0] /A << /S /URI /URI (https://example.com/) >> >>",
        ].join(" "),
      },
      { box: "0 0 612 792", rotate: 0, text: "BT /F1 24 Tf 30 700 Td (Target) Tj ET" },
    ]),
  );
  try {
    await using screen = await render(
      <div className="flex h-[300px] w-[320px]">
        <PdfViewer src={url} title="Linked PDF" />
      </div>,
    );
    await expect.element(screen.getByText("1 / 2 pages")).toBeVisible();
    const region = screen.getByRole("region", { name: "Linked PDF" }).element();
    const web = await vi.waitFor(() => {
      const link = region.querySelector<HTMLAnchorElement>('a[href="https://example.com/"]');
      expect(link).not.toBeNull();
      return link!;
    });
    expect(getComputedStyle(web).cursor).toBe("pointer");
    const internal = await vi.waitFor(() => {
      const link = Array.from(region.querySelectorAll<HTMLAnchorElement>("a")).find(
        (anchor) => anchor !== web,
      );
      expect(link).toBeDefined();
      return link!;
    });
    internal.click();
    await expect.element(screen.getByText("2 / 2 pages")).toBeVisible();
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("Cmd/Ctrl+A after clicking the page text selects only the PDF", async () => {
  const url = URL.createObjectURL(testPdf());
  try {
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        <div style={{ display: "flex", width: 500, height: 600 }}>
          <PdfViewer src={url} title="Planning PDF" />
        </div>
      </>,
    );
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    const region = screen.container.querySelector<HTMLElement>('[role="region"]')!;
    const title = await vi.waitFor(() => {
      const span = Array.from(region.querySelectorAll("[data-pdf-text-layer] span")).find(
        (node) => node.textContent === "Quarter",
      );
      expect(span).toBeDefined();
      return span as HTMLElement;
    });
    await userEvent.click(title);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("Quarter");
    expect(selection).not.toContain("Transcript text from the chat thread.");
    expect(selection).not.toContain("1 / 2 pages");
  } finally {
    window.getSelection()?.removeAllRanges();
    URL.revokeObjectURL(url);
  }
});

it("Escape in Find in PDF clears it without closing the panel sheet", async () => {
  const url = URL.createObjectURL(testPdf());
  const onCloseSheet = vi.fn();
  try {
    await using screen = await render(
      <RightPanelSheet animationDurationMs={0} open onClose={onCloseSheet}>
        <PdfViewer src={url} title="Planning PDF" />
      </RightPanelSheet>,
    );
    const find = screen.getByRole("searchbox", { name: "Find in PDF" });
    await find.fill("quarterly");
    for (const composition of [
      { key: "Escape", isComposing: true, keyCode: 27 },
      { key: "Escape", isComposing: false, keyCode: 229 },
    ]) {
      // Safari ends the composition just before the Escape keydown.
      await act(() => {
        find.element().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        find
          .element()
          .dispatchEvent(new KeyboardEvent("keydown", { ...composition, bubbles: true }));
      });
      await expect.element(find).toHaveValue("quarterly");
    }
    expect(find.element().getAttribute("type")).toBe("text");

    await userEvent.keyboard("{Escape}");
    await expect.element(find).toHaveValue("");
    // Holding Escape repeats the keydown, which must not also close the sheet.
    await act(() => {
      find
        .element()
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true }),
        );
    });
    expect(onCloseSheet).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onCloseSheet).toHaveBeenCalledOnce());
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("retries an incorrect password and renders the encrypted PDF", async () => {
  const { default: src } = await import("../../../test/fixtures/file-passwords/locked.pdf?url");
  const container = document.createElement("div");
  container.style.cssText = "display:flex;width:500px;height:400px";
  await using screen = await render(<PdfViewer src={src} title="Locked PDF" />, { container });
  const password = screen.getByLabelText("File password");
  await expect.element(password).toBeVisible();
  await expect.element(password).not.toHaveFocus();
  await password.fill("wrong");
  await screen.getByRole("button", { name: "Unlock" }).click();
  await expect.element(screen.getByText("Incorrect password. Try again.")).toBeVisible();
  await expect.element(password).toHaveFocus();
  await password.fill("open me");
  await userEvent.keyboard(
    isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
  );
  const input = password.element() as HTMLInputElement;
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, "open me".length]);
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("Unlocked PDF")).toBeVisible();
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

it("decodes inlined PDF binary assets without fetch, which desktop's CSP blocks for data URLs", async () => {
  const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
  const dataUrl = `data:application/octet-stream;base64,${btoa(String.fromCharCode(...bytes))}`;
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));

  expect(await readPdfBinaryAsset(dataUrl, "cmaps")).toEqual(bytes);
  expect(fetch).not.toHaveBeenCalled();
});
