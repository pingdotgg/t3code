import {
  FILE_PREVIEW_SCROLL_SCRIPT,
  HTML_RENDER_ESCAPE_SCRIPT,
  injectHtmlRenderBootstrap,
  readFilePreviewScroll,
} from "@t3tools/shared/htmlRender";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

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
        formStateKey="env:html:fullscreen"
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

  it("restores form input when the page mounts again, as after a thread switch", async () => {
    // The page reports its fields on load and after every edit, including restored ones. Its
    // startup input event must not erase saved input, its note handler rebuilds a later field, a
    // native pick fills a later field silently, and ticking "more" adds a field before itself.
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body>
      <textarea name="note"></textarea>
      <input name="extra">
      <select name="tags" multiple><option>x</option><option>y</option><option>z</option></select>
      <input type="radio" name="pick" value="a" aria-label="Pick a" checked>
      <input type="radio" name="pick" value="b" aria-label="Pick b">
      <input name="choice" value="a">
      <div id="more-slot"></div>
      <input type="checkbox" name="more">
      <output id="echo"></output>
      <script>
        var note = document.querySelector("textarea");
        var tags = document.querySelector("select");
        var extra = function() { return document.querySelector('input[name="extra"]'); };
        var detail = function() { return document.querySelector('input[name="detail"]'); };
        note.addEventListener("input", function() {
          document.getElementById("echo").textContent = note.value;
          extra().replaceWith(extra().cloneNode());
        });
        // A real click fires change only on the radio it checks; restore must match.
        var uncheckedPickChanges = 0;
        // Fills a later field without an input event, so its value only exists after this handler.
        document.addEventListener("change", function(event) {
          if (event.target.name === "pick" && !event.target.checked) uncheckedPickChanges++;
          if (event.target.name === "pick") {
            document.querySelector('input[name="choice"]').value = event.target.value;
          }
          if (event.target.name === "more" && event.target.checked && !detail()) {
            document.getElementById("more-slot").innerHTML = '<input name="detail">';
          }
        });
        // Deferred like the bootstrap's own report, so the host has the snapshot before the test sees this.
        function report() { setTimeout(send); }
        function send() {
          window.parent.postMessage({
            type: "fields",
            note: note.value,
            extra: extra().value,
            tags: Array.from(tags.selectedOptions, function(option) { return option.value; }),
            pick: document.querySelector('input[name="pick"]:checked').value,
            choice: document.querySelector('input[name="choice"]').value,
            uncheckedPickChanges: uncheckedPickChanges,
            more: document.querySelector('input[name="more"]').checked,
            detail: detail() ? detail().value : null,
            echo: document.getElementById("echo").textContent
          }, "*");
        }
        document.addEventListener("input", report);
        document.addEventListener("change", report);
        window.addEventListener("message", function(event) {
          if (event.source !== window.parent || event.data.type !== "edit") return;
          note.value = "keep this";
          note.dispatchEvent(new Event("input", { bubbles: true }));
          extra().value = "two";
          extra().dispatchEvent(new Event("input", { bubbles: true }));
          tags.options[1].selected = true;
          tags.options[2].selected = true;
          tags.dispatchEvent(new Event("change", { bubbles: true }));
          var more = document.querySelector('input[name="more"]');
          more.checked = true;
          more.dispatchEvent(new Event("change", { bubbles: true }));
          detail().value = "shown";
          detail().dispatchEvent(new Event("input", { bubbles: true }));
        });
        note.dispatchEvent(new Event("input", { bubbles: true }));
      </script></body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    let fields: unknown;
    const messages = new AbortController();
    using _messages = { [Symbol.dispose]: () => messages.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.type === "fields") fields = event.data;
      },
      { signal: messages.signal },
    );
    const edited = {
      type: "fields",
      note: "keep this",
      extra: "two",
      tags: ["y", "z"],
      pick: "b",
      choice: "b",
      uncheckedPickChanges: 0,
      more: true,
      detail: "shown",
      echo: "keep this",
    };

    {
      await using screen = await render(
        <HtmlRenderDocument src={src} title="Form" formStateKey="env:form" />,
      );
      await vi.waitFor(() =>
        expect(fields).toEqual({
          type: "fields",
          note: "",
          extra: "",
          tags: [],
          pick: "a",
          choice: "a",
          uncheckedPickChanges: 0,
          more: false,
          detail: null,
          echo: "",
        }),
      );
      const frame = screen.getByTitle("Form").element() as HTMLIFrameElement;
      frame.contentWindow?.postMessage({ type: "edit" }, "*");
      await vi.waitFor(() => expect(fields).toEqual({ ...edited, pick: "a", choice: "a" }));
      // Native input runs microtasks between listeners, unlike a scripted dispatchEvent.
      await page.frameLocator(screen.getByTitle("Form")).getByLabelText("Pick b").click();
      await vi.waitFor(() => expect(fields).toEqual(edited));
    }

    fields = undefined;
    await using _screen = await render(
      <HtmlRenderDocument src={src} title="Form" formStateKey="env:form" />,
    );
    await vi.waitFor(() => expect(fields).toEqual(edited));
  });

  it("saves a form reset, which changes fields without input events", async () => {
    // The marker sits outside the form, so restoring it proves a restore ran and shows the saved note.
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body>
      <form><input name="note"></form>
      <input name="marker">
      <script>
        var note = document.querySelector('input[name="note"]');
        var marker = document.querySelector('input[name="marker"]');
        // Deferred like the bootstrap's own report, so the host has the snapshot before the test sees this.
        function report() {
          setTimeout(function() {
            window.parent.postMessage({ type: "reset-fields", note: note.value, marker: marker.value }, "*");
          });
        }
        document.addEventListener("input", report);
        window.addEventListener("message", function(event) {
          if (event.source !== window.parent || event.data.type !== "edit") return;
          note.value = "typed";
          note.dispatchEvent(new Event("input", { bubbles: true }));
          marker.value = "restored";
          marker.dispatchEvent(new Event("input", { bubbles: true }));
          // A later task, so the reset lands after the bootstrap has saved the typed note.
          setTimeout(function() {
            document.querySelector("form").reset();
            report();
          });
        });
      </script></body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    let fields: unknown;
    const messages = new AbortController();
    using _messages = { [Symbol.dispose]: () => messages.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.type === "reset-fields") fields = event.data;
      },
      { signal: messages.signal },
    );
    const afterReset = { type: "reset-fields", note: "", marker: "restored" };

    {
      await using screen = await render(
        <HtmlRenderDocument src={src} title="Reset" formStateKey="env:reset" />,
      );
      const frame = screen.getByTitle("Reset").element() as HTMLIFrameElement;
      // Retry the edit until the page is listening; it is idempotent.
      await vi.waitFor(() => {
        frame.contentWindow?.postMessage({ type: "edit" }, "*");
        expect(fields).toEqual(afterReset);
      });
    }

    fields = undefined;
    await using _screen = await render(
      <HtmlRenderDocument src={src} title="Reset" formStateKey="env:reset" />,
    );
    await vi.waitFor(() => expect(fields).toEqual(afterReset));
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
