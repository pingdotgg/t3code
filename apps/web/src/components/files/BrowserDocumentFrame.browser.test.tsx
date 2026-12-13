import {
  FILE_PREVIEW_SCROLL_SCRIPT,
  FRAME_QUOTE_SCRIPT,
  HTML_RENDER_ESCAPE_SCRIPT,
  injectHtmlRenderBootstrap,
  readFilePreviewScroll,
} from "@t3tools/shared/htmlRender";
import { type AssistantCitation, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

import { readSnapshot } from "~/lib/citationSnapshots";
import { revealFrameQuote } from "~/lib/frameQuotes";
import { AssistantSelectionToolbar } from "../chat/AssistantSelectionToolbar";
import { HtmlRenderDialog } from "../chat/HtmlRenderDialog";
import { BrowserDocumentFrame, HtmlRenderDocument } from "./BrowserDocumentFrame";

const links = vi.hoisted(() => ({
  openLink: vi.fn(async () => undefined),
  openChangeRequestLink: vi.fn(() => false),
  openIssueLink: vi.fn(() => true),
}));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => links.openLink }));
vi.mock("~/lib/openPullRequestLink", () => ({
  useOpenChangeRequestLink: () => links.openChangeRequestLink,
}));
vi.mock("~/lib/openIssueLink", () => ({ useOpenIssueLink: () => links.openIssueLink }));

const sizeChanged = (height: number) => ({
  jsonrpc: "2.0",
  method: "ui/notifications/size-changed",
  params: { height },
});

describe("HtmlRenderDocument", () => {
  it.each(["opacity:0", "mask-image:linear-gradient(transparent,transparent)"])(
    "rejects a selection spanning concealed text (%s)",
    async (style) => {
      const html =
        `<p>Before <span style="${style}"><b>SECRET</b></span> After</p>
        <script>addEventListener('pointerup',()=>getSelection().selectAllChildren(document.querySelector('p')),true)</script>` +
        FRAME_QUOTE_SCRIPT;
      const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
      const reports: unknown[] = [];
      const events = new AbortController();
      using _events = { [Symbol.dispose]: () => events.abort() };
      window.addEventListener(
        "message",
        (e) => {
          if (e.data?.t3 === "t3-frame-selection") reports.push(e.data.value);
        },
        { signal: events.signal },
      );
      await using screen = await render(
        <iframe title="Masked" sandbox="allow-scripts" src={src} />,
      );
      await page
        .frameLocator(screen.getByTitle("Masked"))
        .getByText(/Before/)
        .click();
      const delivered = new Promise<void>((resolve) =>
        window.addEventListener("message", () => resolve(), { once: true }),
      );
      window.postMessage("after-selection", "*");
      await delivered;
      expect(reports).toEqual([]);
    },
  );

  it.each([false, true])(
    "cites only on host confirmation and verifies the quote on reveal (fullscreen: %s)",
    async (fullscreen) => {
      const html =
        injectHtmlRenderBootstrap(`
        <div style="height:600px"></div>
        <div style="margin-bottom:1100px;background:blue">Context</div>
        <p><span>Passage</span></p>
        <div contenteditable style="background:red">Private</div>
        <div style="position:relative;color:red;font-size:25px">
          Covered sentinel<div style="position:absolute;inset:0;background:black;pointer-events:none"></div>
        </div>
        <div style="clip-path:inset(100%);color:red;font-size:25px">Clipped sentinel</div>
        <div style="filter:blur(30px);color:red;font-size:25px">Blurred sentinel</div>
        <div style="height:2400px"></div>
      `) + FRAME_QUOTE_SCRIPT;
      const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
      const viewport = document.createElement("div");
      const onCite = vi.fn((_quote: AssistantCitation) => true);
      const onClose = vi.fn();
      const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
      const common = { src, threadRef, citationMessageId: MessageId.make("item") };
      await using _screen = await render(
        <>
          {fullscreen ? (
            <HtmlRenderDialog
              {...common}
              htmlRender={{ attachmentId: "report", title: "Report", height: 300 }}
              onClose={onClose}
            />
          ) : (
            <HtmlRenderDocument {...common} title="Report" citationRevision="report" />
          )}
          <AssistantSelectionToolbar viewport={viewport} threadRef={threadRef} onCite={onCite} />
        </>,
        { container: viewport },
      );
      const frame = page.getByTitle("Report");
      await page.frameLocator(frame).getByText("Passage").dblClick();
      const cite = page.getByRole("button", { name: "Cite selection" });
      await expect.element(cite).toBeVisible();
      expect(onCite).not.toHaveBeenCalled();
      expect(Boolean(cite.element().closest('[role="dialog"]'))).toBe(fullscreen);
      await cite.click();
      expect(onCite).toHaveBeenCalledOnce();
      const quote = onCite.mock.calls[0]![0];
      expect(quote).toMatchObject({
        ...threadRef,
        messageId: "item",
        text: "Passage",
        source: { kind: "html", title: "Report", revision: "report" },
      });
      const original = await readSnapshot(quote);
      if (!original || !("image" in original)) throw new Error("Missing viewport capture");
      expect(original.image).toMatch(/^data:image\/png;base64,/);
      expect(original.image.length).toBeLessThanOrEqual(2_097_152);
      expect(original.focusY).toBeCloseTo(0.5, 1);
      const image = new Image();
      image.src = original.image;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
      let context = false,
        marked = false,
        exposed = false;
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i]!,
          g = pixels[i + 1]!,
          b = pixels[i + 2]!;
        if (r === 0 && b === 255) context = true;
        if (r === 255 && g === 0) exposed = true;
        if (
          Math.abs(Math.floor(i / 4 / image.width) - original.focusY * image.height) < 2 &&
          r > g &&
          g > b
        )
          marked = true;
      }
      expect({ context, marked, exposed }).toEqual({
        context: true,
        marked: true,
        exposed: false,
      });
      if (fullscreen) expect(onClose).toHaveBeenCalledOnce();
      else {
        expect(await revealFrameQuote(viewport, quote)).toBe(true);
        expect(await revealFrameQuote(viewport, { ...quote, text: "Changed" })).toBe(false);
      }
    },
  );
  it("focuses the fullscreen document and closes on an unhandled Escape", async () => {
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    const html =
      injectHtmlRenderBootstrap(`<!doctype html><html><body><script>
      parent.postMessage("Preview loaded", "*");
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || document.body.dataset.escaped) return;
        event.preventDefault();
        document.body.dataset.escaped = "true";
        parent.postMessage("Preview handled Escape", "*");
      });
    </script></body></html>`) + HTML_RENDER_ESCAPE_SCRIPT;
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onClose = vi.fn();
    await using _screen = await render(
      <HtmlRenderDialog
        src={src}
        htmlRender={{ attachmentId: "report", title: "Report", height: 300 }}
        onClose={onClose}
      />,
    );

    const frame = page.getByRole("dialog").getByTitle("Report");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview loaded"));
    await expect.element(frame).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview handled Escape"));
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("reports the page's first height and ignores messages from other windows", async () => {
    using pageUrl = (() => {
      const page = `<script>parent.postMessage(${JSON.stringify(sizeChanged(321))}, "*");</script>`;
      const url = URL.createObjectURL(new Blob([page], { type: "text/html" }));
      return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    })();
    const onContentHeight = vi.fn();
    await using _screen = await render(
      <HtmlRenderDocument src={pageUrl.url} title="Report" onContentHeight={onContentHeight} />,
    );

    await vi.waitFor(() => expect(onContentHeight).toHaveBeenCalledWith(321));

    // Listeners run in registration order, so once this one sees the message the frame's has too.
    const delivered = new Promise<void>((resolve) =>
      window.addEventListener("message", () => resolve(), { once: true }),
    );
    window.postMessage(sizeChanged(999), "*");
    await delivered;
    expect(onContentHeight).toHaveBeenCalledTimes(1);
  });

  it("opens a clicked issue link beside the thread, as chat Markdown does", async () => {
    const issueUrl = "https://github.com/pingdotgg/t3code/issues/41939";
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body><a href="${issueUrl}">Issue #41939</a></body></html>`,
    );
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Links" threadRef={threadRef} />,
    );

    await page.frameLocator(screen.getByTitle("Links")).getByRole("link").click();

    // The frame tries the pull request handler first, then settles the click in the same call.
    await vi.waitFor(() => expect(links.openChangeRequestLink).toHaveBeenCalled());
    expect(links.openLink).not.toHaveBeenCalled();
    expect(links.openIssueLink).toHaveBeenCalledWith(
      expect.anything(),
      issueUrl,
      threadRef.environmentId,
    );
  });
});

const scrollIntoViewPage = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
  .fill { height: 1400px; }
  .panel { height: 200px; overflow: auto; }
  .card { height: 100px; overflow: hidden; }
  .gap { height: 600px; }
  .card .gap { height: 300px; }
</style></head><body>
  <nav id="top">Index</nav>
  <div class="fill"></div>
  <div class="panel" id="panel"><div class="gap"></div>
    <div class="card" id="card"><div class="gap"></div><p id="deep">Deep</p></div>
  </div>
<script>
  addEventListener("message", function(event) {
    if (event.data?.type !== "scroll-into-view") return;
    document.getElementById(event.data.id).scrollIntoView({ block: "nearest" });
    parent.postMessage({
      type: "scrolled",
      id: event.data.id,
      card: document.getElementById("card").scrollTop,
      panel: document.getElementById("panel").scrollTop,
      page: document.scrollingElement.scrollTop,
    }, "*");
  });
</script></body></html>`);

// Inline chat frames are fitted and contained; the expanded view keeps native scrolling, since
// its dialog scroller is how the page's own navigation reaches a section.
it.each([{ name: "a fitted inline frame", containScroll: true, fitted: true }])(
  "scrolls only what it should when a page script scrolls into view in $name",
  async (frameCase) => {
    const src = URL.createObjectURL(new Blob([scrollIntoViewPage], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const scroller = document.createElement("div");
    scroller.style.cssText = "height: 400px; overflow: auto; width: 728px;";
    const scrolled = vi.fn();
    const messages = new AbortController();
    using _messages = { [Symbol.dispose]: () => messages.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.type === "scrolled") scrolled(event.data);
      },
      { signal: messages.signal },
    );
    const contentHeight = vi.fn((height: number) => {
      if (frameCase.fitted) scroller.style.setProperty("--content-height", `${height}px`);
    });
    await using screen = await render(
      <>
        <style>{`iframe[title="Index"] {
        display: block; width: 100%; height: var(--content-height, 300px); border: 0;
      }`}</style>
        <div style={{ height: 600 }} />
        <HtmlRenderDocument
          src={src}
          title="Index"
          containScroll={frameCase.containScroll}
          onContentHeight={contentHeight}
        />
        <div style={{ height: 100 }} />
      </>,
      { container: scroller },
    );

    const frame = screen.getByTitle("Index").element() as HTMLIFrameElement;
    await vi.waitFor(() => expect(contentHeight).toHaveBeenCalled());
    if (frameCase.fitted) {
      await vi.waitFor(() => expect(frame.getBoundingClientRect().height).toBeGreaterThan(1400));
    }
    scroller.scrollTop = scroller.scrollHeight;
    const scrollTop = scroller.scrollTop;

    frame.contentWindow?.postMessage({ type: "scroll-into-view", id: "deep" }, "*");
    await vi.waitFor(() =>
      expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ id: "deep" })),
    );
    const deep = scrolled.mock.lastCall?.[0];
    // Every scroller inside the page moves, as the browser would: the clipped card, its panel,
    // and in a capped frame the page itself.
    expect(deep.card).toBeGreaterThan(0);
    expect(deep.panel).toBeGreaterThan(0);
    if (!frameCase.fitted) expect(deep.page).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBe(scrollTop);

    frame.contentWindow?.postMessage({ type: "scroll-into-view", id: "top" }, "*");
    await vi.waitFor(() =>
      expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ id: "top" })),
    );
    if (frameCase.containScroll) expect(scroller.scrollTop).toBe(scrollTop);
    else expect(scroller.scrollTop).toBeLessThan(scrollTop);
  },
);

describe("BrowserDocumentFrame", () => {
  it("opens the next revision where the reader left the page", async () => {
    // The first page scrolls itself, as a reader would; the second is served without scrolling.
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second] = pages.urls as [string, string];
    const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
    const onMessage = (event: MessageEvent) => {
      const scroll = readFilePreviewScroll(event.data);
      if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
    };
    window.addEventListener("message", onMessage);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("message", onMessage) };
    const frame = (revision: string, src: string) => (
      <div className="flex h-75 w-100 flex-col">
        <BrowserDocumentFrame
          src={src}
          title="Report"
          pdf={false}
          documentKey={`report:${revision}`}
          documentId="report"
        />
      </div>
    );
    await using screen = await render(frame("1", first));
    const iframes = () => Array.from(screen.container.querySelectorAll("iframe"));
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("2", second));
    await vi.waitFor(() => expect(iframes().map((element) => element.src)).toEqual([second]));
    const shown = iframes()[0]!.contentWindow;
    expect(
      reports.filter((report) => report.source === shown).map((report) => report.y),
      "the next revision was uncovered before it took the reader's position",
    ).toContain(1200);
  });
});
