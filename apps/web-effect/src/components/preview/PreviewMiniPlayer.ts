import { ThreadId } from "@t3tools/contracts";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { PanelRight } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Icons } from "../Icons.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "../panel/chrome.ts";
import { LucideIcon } from "../../ui/Lucide.ts";
import * as PreviewApi from "../../services/PreviewApi.ts";
import * as DesktopPreviewHost from "../../services/desktop/DesktopPreviewHost.ts";
import { HostedBrowserPage } from "../desktop/preview/hostedBrowserPage.ts";
import { ServerBrowserEvent, StreamServerBrowser } from "./serverBrowser.ts";
import {
  FloatPreviewMiniPlayer,
  forgetPreviewMiniPlayerPlacement,
  MINI_PLAYER_DRAG_ATTRIBUTE,
  MINI_PLAYER_RESIZE_ATTRIBUTE,
} from "./previewMiniPlayerFrame.ts";
import type { PreviewMiniPlayerResizeDirection } from "./previewMiniPlayerLayout.ts";

export const PreviewMiniPlayerProps = Schema.Struct({
  threadId: ThreadId,
  tabId: Schema.String,
  title: Schema.String,
});
export type PreviewMiniPlayerProps = typeof PreviewMiniPlayerProps.Type;

export const PreviewMiniPlayerMessage = UiSchema.TaggedEnum({
  PressedClose: {},
  PressedExpand: {},
  ReportedBrowser: { event: ServerBrowserEvent },
  ReceivedDesktopHosted: { hosted: Schema.Boolean },
  ReceivedRecording: { recording: Schema.Boolean },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
});
export type PreviewMiniPlayerMessage = typeof PreviewMiniPlayerMessage.Type;

const RESIZE_HANDLES: ReadonlyArray<{
  readonly direction: PreviewMiniPlayerResizeDirection;
  readonly className: string;
}> = [
  { direction: "north", className: "inset-x-0 -top-1 h-2 cursor-ns-resize" },
  { direction: "south", className: "inset-x-0 -bottom-1 h-2 cursor-ns-resize" },
  { direction: "west", className: "inset-y-0 -left-1 w-2 cursor-ew-resize" },
  { direction: "east", className: "inset-y-0 -right-1 w-2 cursor-ew-resize" },
  { direction: "northwest", className: "-left-2 -top-2 size-4 cursor-nwse-resize" },
  { direction: "northeast", className: "-right-2 -top-2 size-4 cursor-nesw-resize" },
  { direction: "southwest", className: "-bottom-2 -left-2 size-4 cursor-nesw-resize" },
  { direction: "southeast", className: "-bottom-2 -right-2 size-4 cursor-nwse-resize" },
];

/** The page size a player keeps the shape of before its stream reports one. */
const DEFAULT_SOURCE = { width: 1_280, height: 800 } as const;

const ForgetPlacement = Command.make(
  "ForgetPreviewMiniPlayerPlacement",
  { args: { threadId: Schema.String } },
  ({ threadId }) =>
    Effect.sync(() => {
      forgetPreviewMiniPlayerPlacement(threadId);
      return Component.noop;
    }),
);

export const PreviewMiniPlayerEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  /** Moves the tab back into the right panel. */
  RequestedExpand: { tabId: Schema.String },
});
export type PreviewMiniPlayerEvents = typeof PreviewMiniPlayerEvents.Type;

/**
 * apps/web's floating preview over the chat, for a server-hosted tab: the same stream as the
 * panel's browser tab, watched without taking control. The thread view places it.
 */
export const PreviewMiniPlayer = Html.component({
  name: "PreviewMiniPlayer",
  props: PreviewMiniPlayerProps,
  model: Schema.Struct({
    tooltip: OpenTooltip,
    /** Whether the desktop app draws this tab in its webview; null until known. */
    desktopHosted: Schema.NullOr(Schema.Boolean),
    recording: Schema.Boolean,
    /** The streamed page's size; null until the stream reports it. */
    viewport: Schema.NullOr(Schema.Struct({ width: Schema.Number, height: Schema.Number })),
  }),
  message: PreviewMiniPlayerMessage,
  events: PreviewMiniPlayerEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ tooltip: null, desktopHosted: null, recording: false, viewport: null }),
  update: {
    PressedClose: ($) =>
      $.emit(PreviewMiniPlayerEvents.RequestedClose()).run(
        ForgetPlacement.make({ threadId: $.props.threadId }),
      ),
    PressedExpand: ($) =>
      $.emit(PreviewMiniPlayerEvents.RequestedExpand({ tabId: $.props.tabId })).run(
        ForgetPlacement.make({ threadId: $.props.threadId }),
      ),
    ReportedBrowser: ($, { event }) =>
      event._tag === "ChangedViewport" && event.width > 0 && event.height > 0
        ? $.evolve({ viewport: { width: event.width, height: event.height } })
        : $.model,
    ReceivedDesktopHosted: ($, { hosted }) => $.evolve({ desktopHosted: hosted }),
    ReceivedRecording: ($, { recording }) => $.evolve({ recording }),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
  },
  subscriptions: ({ props }) => [
    Subscription.make("mini-recording", [props.threadId, props.tabId], () =>
      Stream.unwrap(
        Effect.map(DesktopPreviewHost.DesktopPreviewHost, (host) =>
          host
            .recording(props.threadId, props.tabId)
            .pipe(
              Stream.map((recording) => PreviewMiniPlayerMessage.ReceivedRecording({ recording })),
            ),
        ),
      ),
    ),
    Subscription.make("mini-desktop-hosted", [props.threadId, props.tabId], () =>
      Stream.fromEffect(
        Effect.gen(function* () {
          const preview = yield* PreviewApi.PreviewApi;
          const host = yield* DesktopPreviewHost.DesktopPreviewHost;
          const hosted =
            (yield* host.hostsEnvironment(yield* preview.environmentId)) &&
            (yield* host.hosting(props.threadId, props.tabId));
          return PreviewMiniPlayerMessage.ReceivedDesktopHosted({ hosted });
        }),
      ),
    ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const tips: Tips<PreviewMiniPlayerMessage> = {
      openId: model.tooltip,
      onOpen: (id) => PreviewMiniPlayerMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => PreviewMiniPlayerMessage.RequestedCloseTooltip({ id }),
    };
    const source = model.viewport ?? DEFAULT_SOURCE;
    // Covers the chat canvas: the player is placed and clamped inside it.
    return h.div
      .class("pointer-events-none absolute inset-0 z-20")
      .onMount(
        FloatPreviewMiniPlayer({
          threadId: h.props.threadId,
          sourceWidth: source.width,
          sourceHeight: source.height,
        }).pipe(Mount.map(() => Component.noop)),
      )
      .children(
        h.section
          .attr("aria-label", h.props.title || m(msg("Browser")))
          .class(
            "pointer-events-none invisible absolute rounded-xl select-none data-placed:visible",
          )
          .children(
            // apps/web's MiniPlayerShell: a small grab handle in the corner whose pill of
            // actions shows on hover, focus or a tap; the page fills the whole frame.
            h.div
              .key("handle")
              .attr(MINI_PLAYER_DRAG_ATTRIBUTE, "")
              .class(
                "group pointer-events-auto absolute top-2 right-2 z-[49] size-3 touch-none cursor-grab active:cursor-grabbing pointer-coarse:-m-2.5 pointer-coarse:size-8",
              )
              .children(
                h.div
                  .attr("role", model.recording ? "status" : undefined)
                  .attr("aria-label", model.recording ? m(msg("Recording preview")) : undefined)
                  .attr("aria-hidden", model.recording ? undefined : "true")
                  .class(
                    "absolute top-0 right-0 size-2 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 group-data-pill-open:opacity-0 pointer-coarse:top-2.5 pointer-coarse:right-2.5",
                  )
                  .children(
                    h.span.class(
                      "block size-2 rounded-full shadow-sm ring-1 ring-background/70",
                      model.recording
                        ? "bg-destructive motion-safe:animate-status-pulse"
                        : "bg-foreground/25",
                    ),
                  ),
                h.div
                  .class(
                    "pointer-events-none absolute top-0 right-0 flex h-8 cursor-grab items-center gap-0.5 rounded-lg border border-border/80 bg-popover/92 p-0.5 opacity-0 shadow-lg/20 backdrop-blur-xl transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-data-pill-open:pointer-events-auto group-data-pill-open:opacity-100 active:cursor-grabbing pointer-coarse:top-2.5 pointer-coarse:right-2.5",
                  )
                  .children(
                    model.recording &&
                      h.span
                        .attr("aria-hidden", "true")
                        .class("flex size-6 shrink-0 items-center justify-center")
                        .children(
                          h.span.class(
                            "size-2 rounded-full bg-destructive motion-safe:animate-status-pulse",
                          ),
                        ),
                    IconButton(h, tips, {
                      id: "expand",
                      label: m(msg("Open preview in right panel")),
                      tooltip: m(msg("Open in right panel")),
                      onPress: PreviewMiniPlayerMessage.PressedExpand(),
                      size: "icon-xs",
                      children: LucideIcon(h, PanelRight, { size: 16 }),
                    }),
                    IconButton(h, tips, {
                      id: "close",
                      label: m(msg("Close floating preview")),
                      onPress: PreviewMiniPlayerMessage.PressedClose(),
                      size: "icon-xs",
                      children: Icons.x(h, 16),
                    }),
                  ),
              ),
            h.div
              .key("backing")
              .class("absolute inset-0 z-[47] rounded-[inherit] bg-muted shadow-2xl/35"),
            model.desktopHosted === null
              ? h.div
                  .key("content")
                  .class("pointer-events-auto absolute inset-0 z-[48] rounded-[inherit]")
              : model.desktopHosted
                ? h.div
                    .key(`mini-native:${h.props.tabId}`)
                    .class(
                      "pointer-events-auto absolute inset-0 z-[48] overflow-hidden rounded-[inherit] bg-background",
                    )
                    .onMount(
                      HostedBrowserPage({
                        threadId: h.props.threadId,
                        tabId: h.props.tabId,
                        snapshot: null,
                        command: null,
                      }).pipe(Mount.map(() => Component.noop)),
                    )
                : h.div
                    .key(`mini:${h.props.tabId}`)
                    .class(
                      "pointer-events-auto absolute inset-0 z-[48] overflow-hidden rounded-[inherit] bg-background",
                    )
                    .onMount(
                      StreamServerBrowser({
                        threadId: h.props.threadId,
                        tabId: h.props.tabId,
                        command: null,
                        inputLabel: m(msg("Browser page")),
                        followSize: false,
                      }).pipe(
                        Mount.map((event) => PreviewMiniPlayerMessage.ReportedBrowser({ event })),
                      ),
                    ),
            h.div
              .key("ring")
              .class(
                "pointer-events-none absolute inset-0 z-[49] rounded-[inherit] ring-1 ring-border/80 ring-inset",
              ),
            ...RESIZE_HANDLES.map(({ direction, className }) =>
              h.div
                .key(`resize:${direction}`)
                .attr("role", "presentation")
                .attr(MINI_PLAYER_RESIZE_ATTRIBUTE, direction)
                .class("pointer-events-auto absolute z-[49] touch-none", className),
            ),
          ),
      );
  },
});
