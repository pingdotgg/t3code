import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_SELECTION_PARAM,
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import {
  compileResolvedKeybindingRule,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { expect as expectElement } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { makeBrowserApp } from "../../../testkit/PlayApp.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { I18n } from "../../i18n/I18n.ts";
import * as Toast from "../../ui/Toast.ts";
import { MountHtmlRender } from "./frames.ts";
import { HtmlRenderFrame } from "./HtmlRenderFrame.ts";

// The bootstrap's size report: the page measured 640px tall at its frame's width.
const measuredPage = `<script>parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 640, width: innerWidth } }, "*")</script>`;

const Host = Html.component({
  name: "HtmlRenderHeightHost",
  props: Schema.Struct({ attachmentId: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div.class("w-[600px]").onMount(
      MountHtmlRender({
        src: "",
        locale: "",
        attachmentId: h.props.attachmentId,
        title: "Report",
        height: 120,
        theme: "light",
        environmentId: "local",
      }).pipe(Mount.map(() => Component.noop)),
    ),
});

// A real frame can't reach the fake server's origin, so the page is minted as a data URL.
const appLayer = (page: string, options: Parameters<typeof makeBrowserApp>[0] = {}) =>
  Layer.effect(
    ThreadApi.ThreadApi,
    Effect.map(Effect.service(ThreadApi.ThreadApi), (api) =>
      ThreadApi.ThreadApi.of({
        ...api,
        assetUrl: () => Effect.succeed(`data:text/html,${encodeURIComponent(page)}`),
      }),
    ),
  ).pipe(Layer.merge(ImageLightbox.layer), Layer.provideMerge(makeBrowserApp(options)));

// The frame mounts once its page's address resolves, so it lands after the mount returns.
const insertedFrame = (root: ParentNode, selector = "iframe") =>
  Effect.callback<HTMLIFrameElement>((resume) => {
    const found = root.querySelector<HTMLIFrameElement>(selector);
    if (found !== null) return resume(Effect.succeed(found));
    const observer = new MutationObserver(() => {
      const frame = root.querySelector<HTMLIFrameElement>(selector);
      if (frame === null) return;
      observer.disconnect();
      resume(Effect.succeed(frame));
    });
    observer.observe(root, { childList: true, subtree: true });
    return Effect.sync(() => observer.disconnect());
  });

const mountRender = (page: string, attachmentId = "render-1") =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    const services = yield* Layer.build(appLayer(page));
    yield* Layer.build(BrowserHost.mount(Host, { attachmentId }, container)).pipe(
      Effect.provide(services),
    );
    return () => container.firstElementChild?.getBoundingClientRect().height;
  });

it.live(
  "an inline page reopens at the height it measured for its width, as apps/web (#63670)",
  () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const height = yield* mountRender(measuredPage);
          yield* Effect.promise(() => expectElement.poll(height, { timeout: 10_000 }).toBe(640));
        }),
      );
      // Its page has not reported yet, and never will.
      const height = yield* mountRender("<p>Report</p>");
      expect(height()).toBe(640);
    }),
);

it.live(
  "a page that outgrows the cap reopens at its estimate, not the cap, as apps/web (#62650)",
  () =>
    Effect.gen(function* () {
      const tallPage = measuredPage.replace(
        "height: 640",
        `height: ${HTML_RENDER_MAX_FIT_HEIGHT * 2}`,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const height = yield* mountRender(tallPage, "render-tall");
          yield* Effect.promise(() =>
            expectElement.poll(height, { timeout: 10_000 }).toBe(HTML_RENDER_MAX_FIT_HEIGHT),
          );
        }),
      );
      const height = yield* mountRender("<p>Report</p>", "render-tall");
      expect(height()).toBe(120);
    }),
);

it.live("a link the frame cannot open is cancelled so the report stays, as apps/web (#63868)", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cancelled = Promise.withResolvers<boolean>();
      const onMessage = (event: MessageEvent) => {
        if (event.data?.linkClick) cancelled.resolve(event.data.cancelled);
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => window.addEventListener("message", onMessage)),
        () => Effect.sync(() => window.removeEventListener("message", onMessage)),
      );
      yield* mountRender(
        injectHtmlRenderBootstrap(`<!doctype html><html><body>
          <a href="t3-thread://v2/environment/thread">Open owner</a>
          <script>
            window.addEventListener("click", (event) => {
              parent.postMessage({ linkClick: true, cancelled: event.defaultPrevented }, "*");
            });
          </script>
        </body></html>`),
      );
      yield* Effect.promise(() =>
        page.frameLocator(page.getByTitle("Report")).getByRole("link").click(),
      );
      expect(yield* Effect.promise(() => cancelled.promise)).toBe(true);
    }),
  ),
);

it.live(
  "a page at an estimated height stays hidden until it reports its own, as apps/web (#63720)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* mountRender(measuredPage, "render-reveal");
        const frame = yield* insertedFrame(document.body, "iframe[title='Report']");
        expect(frame.classList.contains("opacity-0")).toBe(true);
        yield* Effect.promise(() =>
          expectElement
            .poll(() => frame.classList.contains("opacity-0"), { timeout: 10_000 })
            .toBe(false),
        );
      }),
    ),
);

const SelectionHost = Html.component({
  name: "HtmlRenderSelectionHost",
  props: Schema.Struct({}),
  model: Schema.String,
  message: Schema.String,
}).make({
  init: () => "",
  update: ($, cited) => $.set(cited),
  view: (h, cited) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            h.output.children(cited),
            HtmlRenderFrame(h, {
              props: {
                src: "",
                attachmentId: "render-selection",
                title: "Report",
                height: 200,
                theme: "light",
                selection: "cite-and-ask",
              },
              onEmit: (event) =>
                event._tag === "SelectedText" ? `${event.action}:${event.text}` : undefined,
            }),
          ],
        }),
    }),
});

it.live(
  "text selected in a published page offers Cite and Ask in side chat, as apps/web (#64466)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (container) => Effect.sync(() => container.remove()),
        );
        // The server adds this script to a page asked for with the selection parameter.
        const services = yield* Layer.build(
          appLayer(`<p>Quarterly revenue grew</p>${HTML_RENDER_SELECTION_SCRIPT}`),
        );
        yield* Layer.build(BrowserHost.mount(SelectionHost, {}, container)).pipe(
          Effect.provide(services),
        );
        expect((yield* insertedFrame(container)).src).toContain(HTML_RENDER_SELECTION_PARAM);
        yield* Effect.promise(() =>
          page
            .frameLocator(page.getByTitle("Report"))
            .getByText("Quarterly revenue grew")
            .tripleClick(),
        );
        const menu = page.getByRole("toolbar", { name: "Selection actions" });
        yield* Effect.promise(() =>
          expectElement
            .element(menu.getByRole("button", { name: "Ask in side chat" }))
            .toBeVisible(),
        );
        yield* Effect.promise(() =>
          menu.getByRole("button", { name: "Cite selection in composer" }).click(),
        );
        yield* Effect.promise(() =>
          expectElement
            .poll(() => container.querySelector("output")?.textContent)
            .toBe("cite:Quarterly revenue grew"),
        );
        expect(document.querySelector("[role=toolbar]")).toBeNull();
      }),
    ),
);

const openFullScreen = (html: string) =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    const services = yield* Layer.build(appLayer(html));
    yield* Layer.build(BrowserHost.mount(SelectionHost, {}, container)).pipe(
      Effect.provide(services),
    );
    yield* Effect.promise(() => page.getByRole("button", { name: "Open full screen" }).click());
  });

it.live(
  "Escape closes a full-screen page right after it opens, and the page takes focus once it reports its height, as apps/web (#69677)",
  () =>
    Effect.gen(function* () {
      // No page script reports a height or hands Escape back, so the dialog must keep focus.
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* openFullScreen("<p>Quarterly revenue grew</p>");
          const dialog = page.getByRole("dialog");
          yield* Effect.promise(() => expectElement.element(dialog).toHaveFocus());
          yield* Effect.promise(() => userEvent.keyboard("{Escape}"));
          yield* Effect.promise(() => expectElement.element(dialog).not.toBeInTheDocument());
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* openFullScreen(measuredPage);
          const frame = page.getByRole("dialog").getByTitle("Report");
          yield* Effect.promise(() => expectElement.element(frame).toHaveFocus());
        }),
      );
    }),
);

it.live(
  "a modified Escape leaves the full-screen page open and a plain one closes it, as apps/web (#69842)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (container) => Effect.sync(() => container.remove()),
        );
        const services = yield* Layer.build(appLayer("<p>Quarterly revenue grew</p>"));
        yield* Layer.build(BrowserHost.mount(SelectionHost, {}, container)).pipe(
          Effect.provide(services),
        );
        yield* Effect.promise(() => page.getByRole("button", { name: "Open full screen" }).click());
        const dialog = page.getByRole("dialog");
        const zoomIn = dialog.getByRole("button", { name: "Zoom in" });
        yield* Effect.promise(() => zoomIn.click());
        yield* Effect.promise(() => expectElement.element(zoomIn).toHaveFocus());
        yield* Effect.promise(() => userEvent.keyboard("{Control>}{Escape}{/Control}"));
        yield* Effect.promise(() => userEvent.keyboard("{Shift>}{Escape}{/Shift}"));
        yield* Effect.promise(() => expectElement.element(dialog).toBeInTheDocument());
        yield* Effect.promise(() => userEvent.keyboard("{Escape}"));
        yield* Effect.promise(() => expectElement.element(dialog).not.toBeInTheDocument());
      }),
    ),
);

const citeRule = compileResolvedKeybindingRule({
  key: "mod+shift+u",
  command: "chat.citeSelection",
});

it.live(
  "the Cite Selection shortcut pressed in a published page cites its selection on release, as apps/web (#64466)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (container) => Effect.sync(() => container.remove()),
        );
        const services = yield* Layer.build(
          appLayer(
            `${injectHtmlRenderBootstrap("<!doctype html><html><body><p>Quarterly revenue grew</p></body></html>")}${HTML_RENDER_SELECTION_SCRIPT}`,
            {
              primary: {
                serverConfig: {
                  keybindings: [...DEFAULT_RESOLVED_KEYBINDINGS, ...(citeRule ? [citeRule] : [])],
                },
              },
            },
          ),
        );
        yield* Layer.build(BrowserHost.mount(SelectionHost, {}, container)).pipe(
          Effect.provide(services),
        );
        yield* Effect.promise(() =>
          page
            .frameLocator(page.getByTitle("Report"))
            .getByText("Quarterly revenue grew")
            .tripleClick(),
        );
        const menu = page.getByRole("toolbar", { name: "Selection actions" });
        yield* Effect.promise(() => expectElement.element(menu).toBeVisible());
        const mac = /Mac/.test(navigator.platform);
        // Ctrl or Meta, with Shift.
        const chord = {
          modifiers: (mac ? 4 : 2) + 8,
          key: "U",
          code: "KeyU",
          windowsVirtualKeyCode: 85,
        };
        yield* Effect.promise(() =>
          cdp().send("Input.dispatchKeyEvent", { ...chord, type: "rawKeyDown" }),
        );
        // The page only reports the chord: the menu takes focus, and Cite waits for the release.
        yield* Effect.promise(() => expectElement.element(menu).toHaveFocus());
        expect(container.querySelector("output")?.textContent).toBe("");
        yield* Effect.promise(() =>
          cdp().send("Input.dispatchKeyEvent", { ...chord, type: "keyUp" }),
        );
        yield* Effect.promise(() =>
          expectElement
            .poll(() => container.querySelector("output")?.textContent)
            .toBe("cite:Quarterly revenue grew"),
        );
      }),
    ),
);

it.live(
  "the Cite menu closes when the page scrolls while the menu has focus, as apps/web (#66834)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (container) => Effect.sync(() => container.remove()),
        );
        const services = yield* Layer.build(
          appLayer(
            `${injectHtmlRenderBootstrap(`<!doctype html><html><body><div id="panel" style="height:100px;overflow:auto"><p style="margin:0 0 3000px">Quarterly revenue grew</p></div><script>
              addEventListener("message", ({ data }) => data === "scroll" && panel.scrollBy(0, 40));
            </script></body></html>`)}${HTML_RENDER_SELECTION_SCRIPT}`,
          ),
        );
        yield* Layer.build(BrowserHost.mount(SelectionHost, {}, container)).pipe(
          Effect.provide(services),
        );
        const frame = yield* insertedFrame(container);
        yield* Effect.promise(() =>
          page
            .frameLocator(page.getByTitle("Report"))
            .getByText("Quarterly revenue grew")
            .tripleClick(),
        );
        const cite = page
          .getByRole("toolbar", { name: "Selection actions" })
          .getByRole("button", { name: "Cite selection in composer" });
        yield* Effect.promise(() => expectElement.element(cite).toBeVisible());
        cite.element().focus();
        yield* Effect.promise(() => expectElement.element(cite).toHaveFocus());
        frame.contentWindow?.postMessage("scroll", "*");
        yield* Effect.promise(() => expectElement.element(cite).not.toBeInTheDocument());
      }),
    ),
);
