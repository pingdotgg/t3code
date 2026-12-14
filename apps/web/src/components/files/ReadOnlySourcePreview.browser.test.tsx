import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";

import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";

import { PortalContainerProvider } from "../ui/portal-container";

// The pool starts its workers before showing any code, which can outlast a cold CI browser.
vi.mock(import("~/components/DiffWorkerPoolProvider"), () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

import ReadOnlySourcePreview from "./ReadOnlySourcePreview";

const LINE_COUNT = 301;
const text = `${Array.from({ length: LINE_COUNT }, (_, index) => `line ${index + 1}`).join("\n")}\n`;

// The browser ignores a copy event's data unless the event is cancelled, and copies the selection itself.
function copiedText(target: Element) {
  const clipboardData = new DataTransfer();
  const handled = !target.dispatchEvent(
    new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true, composed: true }),
  );
  return handled ? clipboardData.getData("text/plain") : null;
}

describe("ReadOnlySourcePreview", () => {
  it("opens a find field on mod+f after a click in the file, as the editable view does", async () => {
    const source = 'export const needle = "findme";\n';
    await getSyntaxHighlighterPromise("typescript");
    await using screen = await render(
      <>
        <p>Surrounding workspace chrome</p>
        <div className="flex h-100 flex-col">
          <ReadOnlySourcePreview name="other.ts" text={source} />
        </div>
      </>,
    );
    const root = screen.container.querySelector("diffs-container")!.shadowRoot!;
    const firstRow = () => root.querySelector("[data-line]");
    await vi.waitFor(() => expect(firstRow()?.textContent).toContain("needle"));

    await userEvent.click(firstRow()!);
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");

    let findInput: HTMLInputElement | undefined;
    await vi.waitFor(() => {
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      expect(active).toBeInstanceOf(HTMLInputElement);
      findInput = active as HTMLInputElement;
    });

    await userEvent.keyboard("findme");
    await vi.waitFor(() =>
      expect(Array.from(CSS.highlights.get("diffs-search-current") ?? [], String)).toEqual([
        "findme",
      ]),
    );

    // Mod+A inside the Find input keeps native input selection instead of selecting the file.
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    expect(findInput!.selectionStart).toBe(0);
    expect(findInput!.selectionEnd).toBe("findme".length);

    // Mod+A on a non-editable button inside the Find panel selects the source file, not page chrome.
    const searchPanel = screen.container.querySelector("[data-search-panel]")!;
    const matchCaseButton =
      searchPanel.shadowRoot!.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
    matchCaseButton.focus();
    expect(searchPanel.shadowRoot!.activeElement).toBe(matchCaseButton);
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    expect(document.getSelection()?.toString()).not.toContain("Surrounding workspace chrome");
    expect(copiedText(firstRow()!)).toBe(source);

    // Dispatching copy on the Find input after whole-file Select All must not be hijacked by SourceSelection.
    expect(copiedText(findInput!)).toBeNull();

    findInput!.focus();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-search-panel]")).toBeNull(),
    );
  });

  it("updates rendered text and search matches when text changes without remounting", async () => {
    await getSyntaxHighlighterPromise("typescript");
    await using screen = await render(
      <div className="flex h-100 flex-col">
        <ReadOnlySourcePreview name="stream.ts" text={"const first = 1;\n"} />
      </div>,
    );
    const root = screen.container.querySelector("diffs-container")!.shadowRoot!;
    await vi.waitFor(() => expect(root.textContent).toContain("first"));

    await screen.rerender(
      <div className="flex h-100 flex-col">
        <ReadOnlySourcePreview name="stream.ts" text={"const first = 1;\nconst second = 2;\n"} />
      </div>,
    );
    await vi.waitFor(() => expect(root.textContent).toContain("second"));

    await userEvent.click(root.querySelector("[data-line]")!);
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
    await vi.waitFor(() => {
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      expect(active).toBeInstanceOf(HTMLInputElement);
    });
    await userEvent.keyboard("second");
    await vi.waitFor(() =>
      expect(Array.from(CSS.highlights.get("diffs-search-current") ?? [], String)).toEqual([
        "second",
      ]),
    );
  });

  it("copies the whole file after Select All, wherever the preview is scrolled", async () => {
    // File paints nothing until the shared highlighter has loaded; once it has, mount renders synchronously.
    await getSyntaxHighlighterPromise("text");
    await using screen = await render(
      <>
        <p>Surrounding workspace chrome</p>
        <div className="flex h-100 flex-col">
          <ReadOnlySourcePreview name="notes.txt" text={text} wordWrap={false} />
        </div>
      </>,
    );
    const root = screen.container.querySelector("diffs-container")!.shadowRoot!;
    const rows = () => root.querySelectorAll("[data-line]");
    await vi.waitFor(() => expect(rows()[0]?.textContent).toBe("line 1"));
    // Only rows near the viewport are mounted, so the browser's own copy would stop there.
    expect(rows().length).toBeLessThan(LINE_COUNT);

    // Clicking the non-selectable line gutter focuses CodeView without placing a shadow caret.
    await userEvent.click(root.querySelector("[data-column-number]")!);
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    expect(document.getSelection()?.toString()).not.toContain("Surrounding workspace chrome");
    expect(copiedText(rows()[0]!)).toBe(text);
    expect(copiedText(document.activeElement!)).toBe(text);

    // One click inside the selection clears it, as it does anywhere else.
    await userEvent.click(rows()[2]!);
    expect(document.getSelection()?.isCollapsed).toBe(true);
    expect(copiedText(rows()[0]!)).toBeNull();

    document.getSelection()!.removeAllRanges();
    await userEvent.click(rows()[0]!);
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    expect(document.getSelection()?.toString()).not.toContain("Surrounding workspace chrome");
    expect(copiedText(rows()[0]!)).toBe(text);

    const scroller = screen.container.querySelector(".file-preview-virtualizer")!;
    scroller.scrollTop = scroller.scrollHeight;
    await vi.waitFor(() => expect(rows()[0]?.textContent).not.toBe("line 1"));
    expect(copiedText(rows()[0]!)).toBe(text);

    document.getSelection()!.removeAllRanges();
    await userEvent.click(rows()[rows().length - 1]!);
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    expect(copiedText(rows()[0]!)).toBe(text);

    // A selection that stops inside the mounted rows at either end stays the browser's to copy.
    const pre = root.querySelector("pre")!;
    const firstText = rows()[0]!.querySelector("span")!.firstChild!;
    const lastText = [...rows()]
      .findLast((row) => row.querySelector("span") !== null)!
      .querySelector("span")!.firstChild!;
    document.getSelection()!.setBaseAndExtent(pre, 0, lastText, 4);
    expect(copiedText(rows()[0]!)).toBeNull();
    document.getSelection()!.setBaseAndExtent(firstText, 4, pre, pre.childNodes.length);
    expect(copiedText(rows()[0]!)).toBeNull();
  });

  it.each([
    ["a lone carriage return", "\r"],
    ["a carriage return and line feed", "\r\n"],
  ])("copies the whole of a file whose lines end in %s", async (_name, ending) => {
    const contents = text.replaceAll("\n", ending);
    await getSyntaxHighlighterPromise("text");
    await using screen = await render(
      <div className="flex h-100 flex-col">
        <ReadOnlySourcePreview name="notes.txt" text={contents} wordWrap={false} />
      </div>,
    );
    const root = screen.container.querySelector("diffs-container")!.shadowRoot!;
    const rows = () => root.querySelectorAll("[data-line]");
    await vi.waitFor(() => expect(rows()[0]?.textContent).toBe("line 1"));

    await userEvent.click(rows()[0]!);
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    const scroller = screen.container.querySelector(".file-preview-virtualizer")!;
    scroller.scrollTop = scroller.scrollHeight;
    await vi.waitFor(() => expect(rows()[0]?.textContent).not.toBe("line 1"));
    expect(copiedText(rows()[0]!)).toBe(contents);
  });

  it.each([
    { contents: text, height: 400 },
    // Short enough that rows of the selection stay mounted with the preview scrolled to the bottom.
    { contents: text.split("\n").slice(0, 163).join("\n"), height: 800 },
  ])(
    "restores and copies a partial selection after scrolling away and back ($height px)",
    async ({ contents, height }) => {
      await getSyntaxHighlighterPromise("text");
      await using screen = await render(
        <div className="flex flex-col" style={{ height }}>
          <ReadOnlySourcePreview name="notes.txt" text={contents} wordWrap={false} />
        </div>,
      );
      const root = screen.container.querySelector("diffs-container")!.shadowRoot!;
      const rows = () => root.querySelectorAll("[data-line]");
      await vi.waitFor(() => expect(rows()[0]?.textContent).toBe("line 1"));

      const rowText = (line: number) =>
        [...rows()].find((row) => row.textContent === `line ${line}`)!.querySelector("span")!
          .firstChild!;
      document.getSelection()!.setBaseAndExtent(rowText(5), 0, rowText(20), "line 20".length);
      const selected = Array.from({ length: 16 }, (_, index) => `line ${index + 5}`).join("\n");

      const scroller = screen.container.querySelector(".file-preview-virtualizer")!;
      scroller.scrollTop = scroller.scrollHeight;
      await vi.waitFor(() => expect(rows()[0]?.textContent).not.toBe("line 1"));
      scroller.scrollTop = 0;
      await vi.waitFor(() => expect(rows()[0]?.textContent).toBe("line 1"));

      expect(document.getSelection()!.toString()).toBe(selected);
      expect(copiedText(rows()[0]!) ?? document.getSelection()!.toString()).toBe(selected);
    },
  );

  it("drops a selection scrolled out of the mounted window when a click lands on its edge", async () => {
    await getSyntaxHighlighterPromise("text");
    await using screen = await render(
      <div className="flex h-100 flex-col">
        <ReadOnlySourcePreview name="notes.txt" text={text} wordWrap={false} />
      </div>,
    );
    const root = screen.container.querySelector("diffs-container")!.shadowRoot!;
    const rows = () => root.querySelectorAll("[data-line]");
    await vi.waitFor(() => expect(rows()[0]?.textContent).toBe("line 1"));

    const rowText = (index: number) => rows()[index]!.querySelector("span")!.firstChild!;
    document.getSelection()!.setBaseAndExtent(rowText(4), 0, rowText(19), 4);
    const scroller = screen.container.querySelector(".file-preview-virtualizer")!;
    scroller.scrollTop = scroller.scrollHeight;
    await vi.waitFor(() => expect(rows()[0]?.textContent).not.toBe("line 1"));
    expect(copiedText(rows()[0]!)).toContain("line 5\n");

    // The first mounted row is where the scrolled-out selection is parked, far above the viewport.
    rows()[0]!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));
    document.getSelection()!.collapse(rowText(0), 0);
    expect(copiedText(rows()[0]!)).toBeNull();
  });

  it("copies a drag that autoscrolls past the edge of the preview", async () => {
    await getSyntaxHighlighterPromise("text");
    await using screen = await render(
      <div className="flex h-100 flex-col">
        <ReadOnlySourcePreview name="notes.txt" text={text} wordWrap={false} />
      </div>,
    );
    const root = screen.container.querySelector("diffs-container")!.shadowRoot!;
    const rows = () => root.querySelectorAll("[data-line]");
    await vi.waitFor(() => expect(rows()[0]?.textContent).toBe("line 1"));

    const start = rows()[4]!.querySelector("span")!.getBoundingClientRect();
    const scroller = screen.container.querySelector(".file-preview-virtualizer")!;
    const edge = scroller.getBoundingClientRect().bottom;
    const frame = window.frameElement?.getBoundingClientRect();
    const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
      cdp().send("Input.dispatchMouseEvent", {
        type,
        x: x + (frame?.left ?? 0),
        y: y + (frame?.top ?? 0),
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    await mouse("mousePressed", start.left + 1, start.top + 5);
    await mouse("mouseMoved", start.left + 30, edge - 5);
    // Held below the preview, the pointer is over no row while the browser scrolls the drag on.
    await mouse("mouseMoved", start.left + 30, edge + 60);
    await vi.waitFor(
      () => expect(Number(rows()[0]?.getAttribute("data-line"))).toBeGreaterThan(5),
      { timeout: 10_000 },
    );
    await mouse("mouseReleased", start.left + 30, edge + 60);

    const copied = copiedText(rows()[0]!)!;
    const from = text.indexOf("line 5\n");
    expect(copied).toBe(text.slice(from, from + copied.length));
    // The drag ends in the rows on screen, short of the last mounted one.
    const lastLine = 4 + copied.split("\n").length;
    expect(lastLine).toBeGreaterThan(20);
    expect(lastLine).toBeLessThan(Number(rows()[rows().length - 1]!.getAttribute("data-line")));
  });

  it("extends a selection with Shift+click after its anchor scrolls out of the mounted window", async () => {
    await getSyntaxHighlighterPromise("text");
    await using screen = await render(
      <div className="flex h-100 flex-col">
        <ReadOnlySourcePreview name="notes.txt" text={text} wordWrap={false} />
      </div>,
    );
    const root = screen.container.querySelector("diffs-container")!.shadowRoot!;
    const rows = () => root.querySelectorAll("[data-line]");
    await vi.waitFor(() => expect(rows()[0]?.textContent).toBe("line 1"));

    await userEvent.click(rows()[2]!.querySelector("span")!, { position: { x: 1, y: 5 } });
    const scroller = screen.container.querySelector(".file-preview-virtualizer")!;
    scroller.scrollTop = scroller.scrollHeight;
    await vi.waitFor(() => expect(rows()[0]?.textContent).not.toBe("line 1"));
    const lastSpan = [...rows()]
      .findLast((row) => row.querySelector("span") !== null)!
      .querySelector("span")!;
    await userEvent.click(lastSpan, {
      position: { x: 1, y: 5 },
      modifiers: ["Shift"],
    });

    const clicked = document.getSelection()!.getComposedRanges({ shadowRoots: [root] })[0]!;
    const lastLine = clicked.endContainer.textContent!;
    expect(Number(lastLine.replace("line ", ""))).toBeGreaterThan(250);
    expect(copiedText(rows()[0]!)).toBe(
      text.slice(text.indexOf("line 3\n"), text.indexOf(`${lastLine}\n`)),
    );
  });

  it("selects and copies a read-only source preview rendered in a pop-out window", async () => {
    const source = `${Array.from({ length: 80 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
    await getSyntaxHighlighterPromise("text");

    const frame = document.createElement("iframe");
    document.body.append(frame);
    using _frame = { [Symbol.dispose]: () => frame.remove() };
    const popoutWin = frame.contentWindow!;
    const popoutDoc = frame.contentDocument!;
    popoutDoc.body.style.margin = "0";
    popoutDoc.body.style.overflow = "hidden";
    // The preview mounts its rows by the window's height, so sizing has to settle first.
    void popoutWin.innerWidth;
    const resized = new Promise((resolve) => {
      popoutWin.addEventListener("resize", resolve, { once: true });
    });
    frame.style.width = "360px";
    frame.style.height = "320px";
    await resized;

    await using _screen = await render(
      createPortal(
        <PortalContainerProvider value={popoutDoc.body}>
          <div style={{ display: "flex", flexDirection: "column", height: "320px" }}>
            <ReadOnlySourcePreview name="popout.txt" text={source} wordWrap={false} />
          </div>
        </PortalContainerProvider>,
        popoutDoc.body,
      ),
    );

    const root = await vi.waitFor(() => {
      const shadow = popoutDoc.querySelector("diffs-container")?.shadowRoot;
      expect(shadow).toBeTruthy();
      return shadow!;
    });
    const rows = () => root.querySelectorAll<HTMLElement>("[data-line]");
    await vi.waitFor(() => expect(rows()[0]?.textContent).toBe("line 1"));

    const copied = () => {
      const clipboardData = new DataTransfer();
      const handled = !rows()[0]!.dispatchEvent(
        new ClipboardEvent("copy", {
          clipboardData,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      return handled ? clipboardData.getData("text/plain") : popoutDoc.getSelection()!.toString();
    };

    // Drag from line 2 to line 4 in the pop-out document.
    const startNode = rows()[1]!.querySelector("span")!.firstChild!;
    const endNode = rows()[3]!.querySelector("span")!.firstChild!;
    const scroller = popoutDoc.querySelector<HTMLElement>(".file-preview-virtualizer")!;
    scroller.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true }),
    );
    popoutDoc.getSelection()!.setBaseAndExtent(startNode, 0, endNode, 6);
    popoutDoc.dispatchEvent(new Event("selectionchange"));
    popoutWin.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, button: 0, isPrimary: true }),
    );
    popoutWin.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    expect(copied()).toBe("line 2\nline 3\nline 4");

    // Mod+A on the pop-out scroll container selects and copies the preview.
    scroller.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "a",
        ctrlKey: !navigator.platform.toLowerCase().includes("mac"),
        metaKey: navigator.platform.toLowerCase().includes("mac"),
        bubbles: true,
        cancelable: true,
        composed: true,
      }),
    );
    expect(copied()).toBe(source);
  });
});
