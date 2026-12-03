import { ThreadId } from "@t3tools/contracts";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Icons } from "../Icons.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "../panel/chrome.ts";
import { PanelIcons } from "../panel/panelIcons.ts";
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
const HEADER_HEIGHT = 32;
const DEFAULT_PLAYER_WIDTH = 320;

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
    const page = model.viewport ?? DEFAULT_SOURCE;
    // The header rides on top of the page, so the shape counts it at the default width.
    const source = {
      width: page.width,
      height: page.height + (HEADER_HEIGHT * page.width) / DEFAULT_PLAYER_WIDTH,
    };
    // Covers the conversation area: the player is placed and clamped inside it.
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
            "pointer-events-auto invisible absolute rounded-xl border border-border bg-card shadow-lg select-none data-placed:visible",
          )
          .children(
            h.div
              .key("content")
              .class("flex size-full flex-col overflow-hidden rounded-[inherit]")
              .children(
                h.div
                  .attr(MINI_PLAYER_DRAG_ATTRIBUTE, "")
                  .class(
                    "flex h-8 shrink-0 cursor-grab touch-none items-center gap-1 border-b border-border px-2 active:cursor-grabbing",
                  )
                  .children(
                    PanelIcons.globe(h, 12),
                    h.span
                      .class("min-w-0 flex-1 truncate text-xs text-muted-foreground")
                      .children(h.props.title),
                    model.recording
                      ? h.span
                          .attr("role", "status")
                          .attr("aria-label", m(msg("Recording preview")))
                          .class("size-2 shrink-0 rounded-full bg-destructive")
                      : null,
                    IconButton(h, tips, {
                      id: "expand",
                      label: m(msg("Open preview in right panel")),
                      tooltip: m(msg("Open in right panel")),
                      onPress: PreviewMiniPlayerMessage.PressedExpand(),
                      size: "icon-micro",
                      children: PanelIcons.maximize(h, 11),
                    }),
                    IconButton(h, tips, {
                      id: "close",
                      label: m(msg("Close floating preview")),
                      onPress: PreviewMiniPlayerMessage.PressedClose(),
                      size: "icon-micro",
                      children: Icons.x(h, 11),
                    }),
                  ),
                model.desktopHosted === null
                  ? h.div.class("relative min-h-0 flex-1 bg-background")
                  : model.desktopHosted
                    ? h.div
                        .key(`mini-native:${h.props.tabId}`)
                        .class("relative min-h-0 flex-1 bg-background")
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
                        .class("relative min-h-0 flex-1 bg-background")
                        .onMount(
                          StreamServerBrowser({
                            threadId: h.props.threadId,
                            tabId: h.props.tabId,
                            command: null,
                            inputLabel: m(msg("Browser page")),
                          }).pipe(
                            Mount.map((event) =>
                              PreviewMiniPlayerMessage.ReportedBrowser({ event }),
                            ),
                          ),
                        ),
              ),
            ...RESIZE_HANDLES.map(({ direction, className }) =>
              h.div
                .key(`resize:${direction}`)
                .attr("role", "presentation")
                .attr(MINI_PLAYER_RESIZE_ATTRIBUTE, direction)
                .class("absolute z-10 touch-none", className),
            ),
          ),
      );
  },
});
