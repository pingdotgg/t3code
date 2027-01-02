import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import { HTML_RENDER_FULLSCREEN_PARAM, htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, type M as Messages } from "gt-i18n";
import { Maximize2, MessagesSquare, Minus, Plus, Quote, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { Button, buttonClass, PlainButton } from "../../ui/Button.ts";
import { Root as DialogRoot, events as dialogEvents } from "../../ui/Dialog.ts";
import { mergeClasses } from "../../ui/internal.ts";
import { LucideIcon } from "../../ui/Lucide.ts";
import * as Toast from "../../ui/Toast.ts";
import * as Tooltip from "../../ui/Tooltip.ts";

import { nativeTitlebarHeight } from "../../lib/nativeTitlebar.ts";
import {
  intersectSelectionRects,
  resolveSelectionToolbarPosition,
  selectionClipRects,
} from "../../lib/selectionActions.ts";
import { HTML_RENDER_SELECTION_MENU, HtmlRenderSelection, MountHtmlRender } from "./frames.ts";
import { forgetCite, releasesCite } from "./htmlRenderShortcuts.ts";

// apps/web HtmlRenderFrame + HtmlRenderDialog: an agent's page inline, with a full-screen viewer.

const Theme = Schema.Literals(["dark", "light"]);

export const HtmlRenderFrameEvents = UiSchema.TaggedEnum({
  /** The full-screen viewer opened or closed; the row must stay rendered while it is open. */
  ChangedFullscreen: { fullscreen: Schema.Boolean },
  /** Cite or Ask in side chat on the text selected in the page. */
  SelectedText: { text: Schema.String, action: Schema.Literals(["cite", "ask"]) },
});
export type HtmlRenderFrameEvents = typeof HtmlRenderFrameEvents.Type;

export const HtmlRenderFrameMessage = UiSchema.TaggedEnum({
  PressedOpenFullScreen: {},
  /** Escape with a modifier, which the full-screen dialog leaves to other shortcuts. */
  PressedModifiedEscape: {},
  SucceededOpenFullScreen: { src: Schema.String },
  FailedOpenFullScreen: {},
  RequestedCloseFullScreen: {},
  PressedZoomOut: {},
  PressedZoomIn: {},
  PressedResetZoom: {},
  ChangedSelection: { selection: Schema.NullOr(HtmlRenderSelection), fullscreen: Schema.Boolean },
  PressedCite: {},
  PressedAskInSideChat: {},
  DismissedSelection: {},
});
const Msg = HtmlRenderFrameMessage;

/**
 * apps/web HtmlRenderDocument's selection menu placement: beside the page's selection, inside the
 * frame's visible part. The page reports its own unzoomed pixels; the menu's box is the frame's.
 */
const PlaceSelectionMenu = Mount.make(
  "PlaceHtmlRenderSelectionMenu",
  { args: { selection: HtmlRenderSelection } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const place = ({ selection }: { readonly selection: HtmlRenderSelection }) => {
        const frame = node.parentElement?.querySelector("iframe");
        if (frame === null || frame === undefined) return;
        const view = node.ownerDocument.defaultView ?? window;
        const box = frame.getBoundingClientRect();
        const zoom = box.width / frame.offsetWidth || 1;
        const position = resolveSelectionToolbarPosition({
          bounds: intersectSelectionRects(box, selectionClipRects(frame.parentElement)),
          viewport: { width: view.innerWidth, height: view.innerHeight },
          selection: {
            top: box.top + selection.top * zoom,
            bottom: box.top + selection.bottom * zoom,
          },
          anchorLeft: box.left + selection.left * zoom,
          size: node.getBoundingClientRect(),
        });
        node.style.left = `${(position.x - box.left) / zoom}px`;
        node.style.top = `${(position.y - box.top) / zoom}px`;
      };
      place(initial);
      // The Cite Selection shortcut the page handed over presses Cite once its key is released here.
      const view = node.ownerDocument.defaultView ?? window;
      const onKeyUp = (event: KeyboardEvent) => {
        if (releasesCite(node, event, view.navigator.platform)) {
          node.querySelector<HTMLButtonElement>(`[${CITE_BUTTON}]`)?.click();
        }
      };
      const onFocusOut = () => forgetCite(node);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          node.addEventListener("keyup", onKeyUp);
          node.addEventListener("focusout", onFocusOut);
        }),
        () =>
          Effect.sync(() => {
            node.removeEventListener("keyup", onKeyUp);
            node.removeEventListener("focusout", onFocusOut);
          }),
      );
      yield* Stream.runForEach(changes, (next) => Effect.sync(() => place(next)));
      return Component.noop;
    }),
);

const CITE_BUTTON = "data-html-render-cite";

const selectionMenu = <M>(
  h: Html.H<M>,
  m: Messages,
  selection: HtmlRenderSelection,
  asks: boolean,
  messages: { readonly cite: M; readonly ask: M; readonly dismiss: M },
) => {
  const tooLong = selection.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  return (
    h.div
      .key("selection-menu")
      .attr("role", "toolbar")
      .attr("tabindex", "-1")
      .attr("aria-label", m(msg("Selection actions")))
      .attr(HTML_RENDER_SELECTION_MENU, "")
      .class(
        "absolute z-50 flex w-max max-w-full flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg",
      )
      .onMount(PlaceSelectionMenu({ selection }))
      // Keeps focus, and so the selection, in the page.
      .on("pointerdown", () => undefined, { preventDefault: "always" })
      .on("keydown", ({ key }) => (key === "Escape" ? messages.dismiss : undefined), {
        preventDefault: true,
      })
      .children(
        Button(h, { size: "sm", variant: "ghost", disabled: tooLong, onPress: messages.cite })
          .attr(CITE_BUTTON, "")
          .attr(
            "aria-label",
            tooLong
              ? m(msg("Selection is too long to cite"))
              : m(msg("Cite selection in composer")),
          )
          .children(
            LucideIcon(h, Quote).attr("aria-hidden", "true"),
            h.span.children(
              tooLong
                ? m(msg("Shorten selection"))
                : m(msg({ context: "verb, button that quotes the selected text" })`Cite`),
            ),
          ),
        asks &&
          Button(h, {
            size: "sm",
            variant: "ghost",
            disabled: tooLong,
            onPress: messages.ask,
          }).children(
            LucideIcon(h, MessagesSquare).attr("aria-hidden", "true"),
            h.span.children(m(msg("Ask in side chat"))),
          ),
      )
  );
};

/** The page's URL for the viewer: the guest route as it is, or a fresh asset URL. */
export class MintPageUrl extends Command.Service<MintPageUrl>()(
  "t3/thread/HtmlRender/MintPageUrl",
  {
    args: { src: Schema.String, attachmentId: Schema.String, title: Schema.String },
    success: HtmlRenderFrameMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ src, attachmentId, title }) =>
        (src.length > 0
          ? Effect.succeed(src)
          : api.assetUrl({
              _tag: "attachment",
              attachmentId,
              fileName: htmlRenderFileName(title),
              mimeType: "text/html",
              disposition: "inline",
            })
        ).pipe(
          Effect.match({
            onSuccess: (url) => {
              const fullscreenUrl = new URL(url, window.location.href);
              fullscreenUrl.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
              return Msg.SucceededOpenFullScreen({ src: fullscreenUrl.href });
            },
            onFailure: () => Msg.FailedOpenFullScreen(),
          }),
        );
    }),
  );
}

// apps/web dialog-styles' media variant and button.tsx's `media-close` / `overlay` looks.
const MEDIA_BACKDROP =
  "fixed inset-0 z-50 transition-all duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0 bg-black/75 backdrop-blur-none";
const MEDIA_VIEWPORT =
  "fixed inset-0 z-50 grid grid-rows-1 justify-items-center place-items-center px-4 max-[8rem]:px-0 pb-6 pt-[calc(var(--media-dialog-titlebar-height,0px)+1.5rem)] [-webkit-app-region:no-drag]";
const MEDIA_POPUP =
  "-translate-y-[calc(1.25rem*var(--nested-dialogs))] relative row-start-1 flex min-h-0 w-auto min-w-0 max-h-[92vh] max-w-[92vw] scale-[calc(1-0.1*var(--nested-dialogs))] flex-col overflow-visible rounded-none border border-transparent bg-transparent p-0 opacity-[calc(1-0.1*var(--nested-dialogs))] shadow-none outline-none transition-[scale,opacity,translate] duration-200 ease-in-out will-change-transform data-nested:data-ending-style:translate-y-8 data-nested:data-starting-style:translate-y-8 data-nested-dialog-open:origin-top data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 [-webkit-app-region:no-drag]";
const MEDIA_CLOSE =
  "[--control-icon-color:currentColor] border-transparent bg-black/65 text-white shadow-sm ring-1 ring-white/20 [:hover,[data-pressed]]:bg-black/80 focus-visible:ring-white";
const OVERLAY = "border-transparent bg-black/70 text-white/65 [:hover,[data-pressed]]:bg-black/90";

const overlayButton = <M>(h: Html.H<M>, size: "icon-sm" | "sm", onPress: M, disabled: boolean) =>
  PlainButton(h, {
    onPress,
    props: { disabled, type: "button" },
    element: h.button
      .attr("data-slot", "button")
      .class(mergeClasses(buttonClass({ size, variant: "ghost" }), OVERLAY)),
  });

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
const ZOOM_STEP = 0.25;

/**
 * The page an agent published with `html_render`, with apps/web's "Open full screen" button. The
 * viewer zooms by dividing the page's layout width, so the page reflows to fill the card at every
 * level and only the card scrolls.
 */
export const HtmlRenderFrame = Html.component({
  name: "HtmlRenderFrame",
  props: Schema.Struct({
    /** A ready URL, such as the guest render route; "" mints asset URLs for `attachmentId`. */
    src: Schema.String,
    attachmentId: Schema.String,
    title: Schema.String,
    height: Schema.Number,
    theme: Theme,
    /** The thread's machine, under which the page's measured heights are remembered. */
    environmentId: Schema.optional(Schema.String),
    /** A selection in the page offers Cite, and with "cite-and-ask" Ask in side chat too. */
    selection: Schema.optional(Schema.Literals(["cite", "cite-and-ask"])),
  }),
  // The viewer's URL is fetched and short-lived, so history never brings it back.
  model: Schema.Struct({
    expandedSrc: Schema.NullOr(Schema.String),
    zoom: Schema.Number,
    selected: Schema.NullOr(
      Schema.Struct({ ...HtmlRenderSelection.fields, fullscreen: Schema.Boolean }),
    ),
  }),
  message: Msg,
  events: HtmlRenderFrameEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: () => ({ expandedSrc: null, zoom: 1, selected: null }),
    update: {
      PressedModifiedEscape: ($) => $.model,
      PressedOpenFullScreen: ($) =>
        $.run(
          MintPageUrl.make({
            src: $.props.src,
            attachmentId: $.props.attachmentId,
            title: $.props.title,
          }),
        ),
      SucceededOpenFullScreen: ($, { src }) =>
        $.evolve({ expandedSrc: () => src, zoom: () => 1 }).emit(
          HtmlRenderFrameEvents.ChangedFullscreen({ fullscreen: true }),
        ),
      FailedOpenFullScreen: ($) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: `html-render-unavailable:${$.props.attachmentId}`,
            variant: "error",
            title: m(msg("Page unavailable")),
            description: m(msg("Reconnect to the environment and try again.")),
          }),
        );
      },
      RequestedCloseFullScreen: ($) =>
        $.model.expandedSrc === null
          ? $
          : $.evolve({ expandedSrc: () => null, selected: () => null }).emit(
              HtmlRenderFrameEvents.ChangedFullscreen({ fullscreen: false }),
            ),
      ChangedSelection: ($, { selection, fullscreen }) =>
        $.evolve({ selected: () => (selection === null ? null : { ...selection, fullscreen }) }),
      PressedCite: ($) => {
        const selected = $.model.selected;
        if (selected === null || selected.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH)
          return $;
        // apps/web: the viewer gives way to the composer or side chat the text went to.
        const next = $.evolve({
          selected: () => null,
          expandedSrc: (src) => (selected.fullscreen ? null : src),
        }).emit(HtmlRenderFrameEvents.SelectedText({ text: selected.text, action: "cite" }));
        return selected.fullscreen && $.model.expandedSrc !== null
          ? next.emit(HtmlRenderFrameEvents.ChangedFullscreen({ fullscreen: false }))
          : next;
      },
      PressedAskInSideChat: ($) => {
        const selected = $.model.selected;
        if (selected === null || selected.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH)
          return $;
        // apps/web: the viewer gives way to the composer or side chat the text went to.
        const next = $.evolve({
          selected: () => null,
          expandedSrc: (src) => (selected.fullscreen ? null : src),
        }).emit(HtmlRenderFrameEvents.SelectedText({ text: selected.text, action: "ask" }));
        return selected.fullscreen && $.model.expandedSrc !== null
          ? next.emit(HtmlRenderFrameEvents.ChangedFullscreen({ fullscreen: false }))
          : next;
      },
      DismissedSelection: ($) => $.evolve({ selected: () => null }),
      PressedZoomOut: ($) => $.evolve({ zoom: (zoom) => Math.max(MIN_ZOOM, zoom - ZOOM_STEP) }),
      PressedZoomIn: ($) => $.evolve({ zoom: (zoom) => Math.min(MAX_ZOOM, zoom + ZOOM_STEP) }),
      PressedResetZoom: ($) => $.evolve({ zoom: () => 1 }),
    },
    view: (h, model) => {
      const props = h.props;
      const locale = h.reads.i18n.locale ?? "";
      const m = messagesFor(locale);
      const openLabel = m(msg("Open full screen"));
      const expandedSrc = model.expandedSrc;
      const selectable = props.selection !== undefined;
      const selected = model.selected;
      const citeShortcut = (fullscreen: boolean) =>
        selectable &&
        selected !== null &&
        selected.fullscreen === fullscreen &&
        selected.text.length <= ASSISTANT_CITATION_MAX_TEXT_LENGTH;
      const menu = (fullscreen: boolean) =>
        selectable &&
        selected !== null &&
        selected.fullscreen === fullscreen &&
        selectionMenu(h, m, selected, props.selection === "cite-and-ask", {
          cite: Msg.PressedCite(),
          ask: Msg.PressedAskInSideChat(),
          dismiss: Msg.DismissedSelection(),
        });
      return h.div.class("group/html-render relative").children(
        h.div.class("block").onMount(
          MountHtmlRender({
            src: props.src,
            locale,
            attachmentId: props.attachmentId,
            title: props.title,
            height: props.height,
            theme: props.theme,
            ...(props.environmentId === undefined ? {} : { environmentId: props.environmentId }),
            ...(selectable ? { selectable } : {}),
            ...(citeShortcut(false) ? { citeShortcut: true } : {}),
          }).pipe(
            Mount.map((event) =>
              event._tag === "ChangedSelection"
                ? Msg.ChangedSelection({ selection: event.selection, fullscreen: false })
                : Component.noop,
            ),
          ),
        ),
        menu(false),
        h.div
          .class(
            "absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100",
          )
          .children(
            Tooltip.Trigger(h, {
              key: "open-full-screen",
              label: openLabel,
              side: "left",
              render: (trigger) =>
                Button(h, {
                  element: trigger(h.button),
                  size: "icon-xs",
                  variant: "glass",
                  onPress: Msg.PressedOpenFullScreen(),
                })
                  .attr("aria-label", openLabel)
                  .children(LucideIcon(h, Maximize2, { size: 14 })),
            }),
          ),
        expandedSrc !== null &&
          DialogRoot(h, {
            key: "full-screen",
            props: { open: true },
            onEmit: dialogEvents(h, { onClose: () => Msg.RequestedCloseFullScreen() }),
            view: (dialog) =>
              h.div.class("contents").children(
                dialog.portal(h.div)?.children(
                  dialog.backdrop(h.div.class(MEDIA_BACKDROP)),
                  dialog
                    .viewport(
                      h.div
                        .class(MEDIA_VIEWPORT)
                        .attr(
                          "style",
                          `--media-dialog-titlebar-height:${nativeTitlebarHeight()}px`,
                        ),
                    )
                    .children(
                      dialog
                        // The popup holds focus until the page reports its height; then the frame takes it.
                        .popup(dialog.initialFocus(h.div.class(MEDIA_POPUP)))
                        // A modified Escape is another shortcut, so the dialog stays open for it.
                        .on(
                          "keydown",
                          ({ key, shift, ctrl, alt, meta }) =>
                            key === "Escape" && (shift || ctrl || alt || meta)
                              ? Msg.PressedModifiedEscape()
                              : undefined,
                          { preventDefault: true },
                        )
                        .children(
                          dialog
                            .title(h.h2)
                            .class("sr-only")
                            .children(m(msg`Expanded ${{ title: props.title }} preview`)),
                          // 1144px is the widest the server measures a page; pages are written for
                          // the reply column and stretch badly beyond it.
                          h.div.class("relative w-[min(92vw,1176px)]").children(
                            PlainButton(h, { element: dialog.close(h.button) })
                              .attr("type", "button")
                              .attr("aria-label", m(msg("Close")))
                              .class(
                                mergeClasses(
                                  buttonClass({ size: "icon-xs", variant: "ghost" }),
                                  MEDIA_CLOSE,
                                  "absolute right-0 -top-10 z-20",
                                ),
                              )
                              .children(LucideIcon(h, X)),
                            h.div
                              .class(
                                "max-h-[min(86vh,calc(100vh-160px))] scrollbar-gutter-stable overflow-y-auto overscroll-contain rounded-lg bg-background p-4 shadow-2xl ring-1 ring-border/70",
                              )
                              .children(
                                h.div
                                  .class("relative")
                                  .style({ zoom: String(model.zoom) })
                                  .children(
                                    h.div.class("block").onMount(
                                      MountHtmlRender({
                                        src: expandedSrc,
                                        locale,
                                        attachmentId: props.attachmentId,
                                        title: props.title,
                                        height: props.height,
                                        theme: props.theme,
                                        containScroll: false,
                                        fullscreen: true,
                                        ...(selectable ? { selectable } : {}),
                                        ...(citeShortcut(true) ? { citeShortcut: true } : {}),
                                      }).pipe(
                                        Mount.map((event) =>
                                          event._tag === "ChangedSelection"
                                            ? Msg.ChangedSelection({
                                                selection: event.selection,
                                                fullscreen: true,
                                              })
                                            : Msg.RequestedCloseFullScreen(),
                                        ),
                                      ),
                                    ),
                                    menu(true),
                                  ),
                              ),
                            h.div
                              .class(
                                "mt-2 flex min-w-0 items-center justify-center gap-3 text-xs text-white/80",
                              )
                              .children(
                                h.span
                                  .class("truncate")
                                  .attr("dir", textDirection(props.title))
                                  .children(props.title),
                                h.div.class("flex shrink-0 items-center gap-1").children(
                                  overlayButton(
                                    h,
                                    "icon-sm",
                                    Msg.PressedZoomOut(),
                                    model.zoom === MIN_ZOOM,
                                  )
                                    .attr("aria-label", m(msg("Zoom out")))
                                    .children(LucideIcon(h, Minus)),
                                  overlayButton(h, "sm", Msg.PressedResetZoom(), false)
                                    .attr("aria-label", m(msg("Reset zoom")))
                                    .children(`${Math.round(model.zoom * 100)}%`),
                                  overlayButton(
                                    h,
                                    "icon-sm",
                                    Msg.PressedZoomIn(),
                                    model.zoom === MAX_ZOOM,
                                  )
                                    .attr("aria-label", m(msg("Zoom in")))
                                    .children(LucideIcon(h, Plus)),
                                ),
                              ),
                          ),
                        ),
                    ),
                ) ?? null,
              ),
          }),
      );
    },
  })
  .pipe(Component.provide([MintPageUrl.layer]));
