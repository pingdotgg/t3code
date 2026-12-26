import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { type PreviewEvent, type PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { PanelRight, PictureInPicture2 } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Icons } from "../Icons.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "../panel/chrome.ts";
import { LucideIcon } from "../../ui/Lucide.ts";
import { Toast } from "../../ui/index.ts";
import * as PreviewApi from "../../services/PreviewApi.ts";
import * as DesktopPreviewHost from "../../services/desktop/DesktopPreviewHost.ts";
import { HostedBrowserPage } from "../desktop/preview/hostedBrowserPage.ts";
import { previewStreamControlLabel } from "@t3tools/client-runtime/preview/server-browser-stream";
import { BrowserAction } from "../../domain/preview.ts";
import { Button } from "../../ui/Button.ts";
import { ServerBrowserCommand, ServerBrowserEvent, StreamServerBrowser } from "./serverBrowser.ts";
import {
  FloatPreviewMiniPlayer,
  forgetPreviewMiniPlayerPlacement,
  MINI_PLAYER_DRAG_ATTRIBUTE,
  MINI_PLAYER_RESIZE_ATTRIBUTE,
} from "./previewMiniPlayerFrame.ts";
import type { PreviewMiniPlayerResizeDirection } from "./previewMiniPlayerLayout.ts";
import { MeasurePageArea } from "./ViewportResizeHandles.ts";
import {
  canPopOutPreview,
  closeServerPictureInPicture,
  openServerPictureInPicture,
  serverPictureInPictureChanges,
  serverPictureInPictureKey,
  supportsServerPictureInPicture,
} from "./serverPictureInPicture.ts";

export const PreviewMiniPlayerProps = Schema.Struct({
  /** False for another thread's browser, which the host's panel cannot hold. */
  expandable: Schema.optional(Schema.Boolean),
  threadId: ThreadId,
  tabId: Schema.String,
  title: Schema.String,
});
export type PreviewMiniPlayerProps = typeof PreviewMiniPlayerProps.Type;

export const PreviewMiniPlayerMessage = UiSchema.TaggedEnum({
  PressedClose: {},
  PressedExpand: {},
  ReportedBrowser: { event: ServerBrowserEvent },
  MeasuredControlBar: { height: Schema.Number },
  ReceivedDesktopHosted: { hosted: Schema.Boolean },
  ReceivedRecording: { recording: Schema.Boolean },
  PressedPictureInPicture: {},
  PressedToggleControl: {},
  ReceivedServerPictureInPicture: { poppedOut: Schema.Boolean },
  ReceivedDesktopPictureInPicture: { available: Schema.Boolean, open: Schema.Boolean },
  FailedPictureInPicture: { desktop: Schema.Boolean, description: Schema.NullOr(Schema.String) },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  EndedSession: { openerTabId: Schema.NullOr(Schema.String) },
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

/** Marks the streamed page's element, so a pop-out can seed its window with the visible frame. */
const STREAM_ATTRIBUTE = "data-mini-player-stream";

const streamedCanvas = (key: string) => {
  if (typeof document === "undefined") return null;
  for (const element of document.querySelectorAll<HTMLElement>(`[${STREAM_ATTRIBUTE}]`)) {
    if (element.getAttribute(STREAM_ATTRIBUTE) === key) return element.querySelector("canvas");
  }
  return null;
};

class PictureInPictureFailed extends Schema.TaggedError<PictureInPictureFailed>()(
  "PictureInPictureFailed",
  { cause: Schema.Defect() },
) {}

/**
 * apps/web's toggleNativePictureInPicture. A streamed tab's window opens inside the click's user
 * activation, which this body keeps until its first wait; the desktop floats its own webview.
 */
class TogglePictureInPicture extends Command.Service<TogglePictureInPicture>()(
  "t3/preview/TogglePictureInPicture",
  {
    args: {
      threadId: ThreadId,
      tabId: Schema.String,
      desktop: Schema.Boolean,
      open: Schema.Boolean,
      locale: Schema.String,
    },
    success: Schema.Union([PreviewMiniPlayerMessage, Component.Noop]),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi.PreviewApi;
      const host = yield* DesktopPreviewHost.DesktopPreviewHost;
      const context = yield* Effect.context<never>();
      const mintAccess = () =>
        Effect.runPromiseWith(context)(
          preview.streamAccess.pipe(Effect.option, Effect.map(Option.getOrNull)),
        );
      return ({ threadId, tabId, desktop, open, locale }) => {
        const toggle: Effect.Effect<void, PictureInPictureFailed> = desktop
          ? host
              .setPictureInPicture(threadId, tabId, open)
              .pipe(Effect.mapError((error) => new PictureInPictureFailed({ cause: error.cause })))
          : open
            ? Effect.tryPromise({
                try: () =>
                  openServerPictureInPicture({
                    threadId,
                    tabId,
                    seed: streamedCanvas(serverPictureInPictureKey(threadId, tabId)),
                    mintAccess,
                  }),
                catch: (cause) => new PictureInPictureFailed({ cause }),
              })
            : Effect.sync(closeServerPictureInPicture);
        return toggle.pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              PreviewMiniPlayerMessage.FailedPictureInPicture({
                desktop,
                description: thrownErrorMessage(error.cause, messagesFor(locale)),
              }),
          }),
        );
      };
    }),
  );
}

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
  /** The tab's session ended; a popup's opener, still open, floats in its place. */
  EndedSession: { openerTabId: Schema.NullOr(Schema.String) },
  /** Moves the tab back into the right panel. */
  RequestedExpand: { tabId: Schema.String },
});
export type PreviewMiniPlayerEvents = typeof PreviewMiniPlayerEvents.Type;

type PreviewSessions = Readonly<Record<string, PreviewSessionSnapshot>>;

const withPreviewEvent = (sessions: PreviewSessions, event: PreviewEvent): PreviewSessions => {
  if (event.type === "closed") {
    const { [event.tabId]: _closed, ...rest } = sessions;
    return rest;
  }
  return event.type === "failed" ? sessions : { ...sessions, [event.tabId]: event.snapshot };
};

/**
 * Once `tabId`'s session ends: the tab whose page opened it as a popup, while that tab is still
 * open, else null. Undefined while the session runs.
 */
export const endedSessionOpener = (
  previous: PreviewSessions,
  sessions: PreviewSessions,
  tabId: string,
) => {
  const closed = previous[tabId];
  if (closed === undefined || sessions[tabId] !== undefined) return undefined;
  const opener = closed.openerTabId;
  return opener !== undefined && sessions[opener] !== undefined ? opener : null;
};

/**
 * apps/web's floating preview over the chat, for a server-hosted tab: the same stream as the
 * panel's browser tab, watched without taking control. The thread view places it.
 */
const PreviewMiniPlayerNoDeps = Html.component({
  name: "PreviewMiniPlayer",
  props: PreviewMiniPlayerProps,
  model: Schema.Struct({
    tooltip: OpenTooltip,
    /** Whether the desktop app draws this tab in its webview; null until known. */
    desktopHosted: Schema.NullOr(Schema.Boolean),
    recording: Schema.Boolean,
    /** Whether this tab's stream floats in the browser's Picture-in-Picture window. */
    serverPoppedOut: Schema.Boolean,
    /** The desktop's separate window for this tab's webview. */
    desktopPictureInPicture: Schema.Struct({ available: Schema.Boolean, open: Schema.Boolean }),
    /** The streamed page's size; null until the stream reports it. */
    viewport: Schema.NullOr(Schema.Struct({ width: Schema.Number, height: Schema.Number })),
    /** Who operates the page, for apps/web's control bar under the stream; null until known. */
    control: Schema.NullOr(
      Schema.Struct({
        canOperate: Schema.Boolean,
        controller: Schema.Literals(["agent", "you", "another-viewer", "unclaimed"]),
      }),
    ),
    command: Schema.NullOr(ServerBrowserCommand),
    /** The control bar's height under the stream, which the frame holds below the page. */
    controlBarHeight: Schema.Number,
  }),
  message: PreviewMiniPlayerMessage,
  events: PreviewMiniPlayerEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({
    tooltip: null,
    desktopHosted: null,
    recording: false,
    serverPoppedOut: false,
    desktopPictureInPicture: { available: false, open: false },
    viewport: null,
    control: null,
    command: null,
    controlBarHeight: 0,
  }),
  update: {
    PressedClose: ($) =>
      $.emit(PreviewMiniPlayerEvents.RequestedClose()).run(
        ForgetPlacement.make({ threadId: $.props.threadId }),
      ),
    PressedExpand: ($) =>
      $.emit(PreviewMiniPlayerEvents.RequestedExpand({ tabId: $.props.tabId })).run(
        ForgetPlacement.make({ threadId: $.props.threadId }),
      ),
    ReportedBrowser: ($, { event }) => {
      if (event._tag === "ChangedViewport" && event.width > 0 && event.height > 0) {
        return $.evolve({ viewport: { width: event.width, height: event.height } });
      }
      if (event._tag === "ChangedControl") {
        return $.evolve({
          control: { canOperate: event.canOperate, controller: event.controller },
        });
      }
      return event._tag === "LostControl" ? $.evolve({ control: null }) : $.model;
    },
    MeasuredControlBar: ($, { height }) =>
      height === $.model.controlBarHeight ? $.model : $.evolve({ controlBarHeight: height }),
    PressedToggleControl: ($) => {
      const seq = ($.model.command?.seq ?? 0) + 1;
      return $.evolve({
        command: {
          seq,
          action:
            $.model.control?.controller === "you"
              ? BrowserAction.ReleaseControl()
              : BrowserAction.TakeControl(),
        },
      });
    },
    ReceivedDesktopHosted: ($, { hosted }) => $.evolve({ desktopHosted: hosted }),
    ReceivedRecording: ($, { recording }) => $.evolve({ recording }),
    PressedPictureInPicture: ($) => {
      const desktop = $.model.desktopHosted;
      if (desktop === null) return $.model;
      return $.run(
        TogglePictureInPicture.make({
          threadId: $.props.threadId,
          tabId: $.props.tabId,
          desktop,
          open: desktop ? !$.model.desktopPictureInPicture.open : !$.model.serverPoppedOut,
          locale: $.reads.i18n.locale,
        }),
      );
    },
    ReceivedServerPictureInPicture: ($, { poppedOut }) => $.evolve({ serverPoppedOut: poppedOut }),
    ReceivedDesktopPictureInPicture: ($, { available, open }) =>
      $.evolve({ desktopPictureInPicture: { available, open } }),
    FailedPictureInPicture: ($, { desktop, description }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "preview-picture-in-picture-failed",
          variant: "error",
          title: desktop
            ? m(msg("Unable to update popped-out preview"))
            : m(msg("Unable to pop out preview")),
          description: description ?? m(msg("An error occurred.")),
        }),
      );
    },
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    EndedSession: ($, { openerTabId }) =>
      $.emit(PreviewMiniPlayerEvents.EndedSession({ openerTabId })),
  },
  subscriptions: ({ props }) => [
    Subscription.make("mini-session", [props.threadId, props.tabId], () =>
      Stream.unwrap(
        Effect.map(PreviewApi.PreviewApi, (preview) =>
          Stream.concat(
            Stream.fromEffect(preview.list(props.threadId)).pipe(
              Stream.map(
                (list) => (_: PreviewSessions) =>
                  Object.fromEntries(list.map((session) => [session.tabId, session])),
              ),
            ),
            preview.events.pipe(
              Stream.filter((event) => event.threadId === props.threadId),
              Stream.map(
                (event) => (sessions: PreviewSessions) => withPreviewEvent(sessions, event),
              ),
            ),
          ).pipe(
            Stream.mapAccum(
              (): PreviewSessions => ({}),
              (sessions, update) => {
                const next = update(sessions);
                const opener = endedSessionOpener(sessions, next, props.tabId);
                return [
                  next,
                  opener === undefined
                    ? []
                    : [PreviewMiniPlayerMessage.EndedSession({ openerTabId: opener })],
                ] as const;
              },
            ),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
    ),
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
    Subscription.make("mini-server-picture-in-picture", [props.threadId, props.tabId], () =>
      serverPictureInPictureChanges.pipe(
        Stream.map((key) =>
          PreviewMiniPlayerMessage.ReceivedServerPictureInPicture({
            poppedOut: key === serverPictureInPictureKey(props.threadId, props.tabId),
          }),
        ),
      ),
    ),
    Subscription.make("mini-desktop-picture-in-picture", [props.threadId, props.tabId], () =>
      Stream.unwrap(
        Effect.map(DesktopPreviewHost.DesktopPreviewHost, (host) =>
          host
            .pictureInPicture(props.threadId, props.tabId)
            .pipe(
              Stream.map((state) =>
                PreviewMiniPlayerMessage.ReceivedDesktopPictureInPicture(state),
              ),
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
    const desktop = model.desktopHosted === true;
    const poppedOut = desktop ? model.desktopPictureInPicture.open : model.serverPoppedOut;
    const canPopOut =
      model.desktopHosted !== null &&
      canPopOutPreview({
        desktopHosted: desktop,
        poppedOut,
        supported: !desktop && supportsServerPictureInPicture(),
      });
    // Covers the chat canvas: the player is placed and clamped inside it.
    return h.div
      .class("pointer-events-none absolute inset-0 z-20")
      .onMount(
        FloatPreviewMiniPlayer({
          threadId: h.props.threadId,
          sourceWidth: source.width,
          sourceHeight: source.height,
          sourceBarHeight: model.desktopHosted === false ? model.controlBarHeight : 0,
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
                    h.props.expandable !== false &&
                      IconButton(h, tips, {
                        id: "expand",
                        label: m(msg("Open preview in right panel")),
                        tooltip: m(msg("Open in right panel")),
                        onPress: PreviewMiniPlayerMessage.PressedExpand(),
                        size: "icon-xs",
                        children: LucideIcon(h, PanelRight, { size: 16 }),
                      }),
                    canPopOut &&
                      IconButton(h, tips, {
                        id: "picture-in-picture",
                        label: poppedOut
                          ? m(msg("Close popped-out preview"))
                          : m(msg("Pop preview into separate window")),
                        tooltip: poppedOut
                          ? m(msg("Close separate window"))
                          : m(msg("Pop into separate window")),
                        onPress: PreviewMiniPlayerMessage.PressedPictureInPicture(),
                        disabled: desktop && !model.desktopPictureInPicture.available,
                        size: "icon-xs",
                        variant: poppedOut ? "secondary" : "ghost",
                        children: LucideIcon(h, PictureInPicture2, { size: 16 }),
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
                    .attr(
                      STREAM_ATTRIBUTE,
                      serverPictureInPictureKey(h.props.threadId, h.props.tabId),
                    )
                    .class(
                      "pointer-events-auto absolute inset-0 z-[48] flex flex-col overflow-hidden rounded-[inherit] bg-background",
                    )
                    .children(
                      h.div
                        .key("stream")
                        .class("relative min-h-0 flex-1")
                        .onMount(
                          StreamServerBrowser({
                            threadId: h.props.threadId,
                            tabId: h.props.tabId,
                            command: model.command,
                            inputLabel: m(msg("Browser page")),
                            followSize: false,
                          }).pipe(
                            Mount.map((event) =>
                              PreviewMiniPlayerMessage.ReportedBrowser({ event }),
                            ),
                          ),
                        ),
                      // apps/web's ServerBrowserSurface control bar, below the page in the player.
                      h.div
                        .key("control")
                        .class(
                          "flex shrink-0 items-center justify-between gap-2 border-t border-border bg-background px-2 py-1",
                        )
                        // The bar has no button until the stream reports control, so its height
                        // before that is not final.
                        .pipe((bar) =>
                          model.control === null
                            ? bar
                            : bar.onMount(
                                MeasurePageArea({}).pipe(
                                  Mount.map(({ height }) =>
                                    PreviewMiniPlayerMessage.MeasuredControlBar({ height }),
                                  ),
                                ),
                              ),
                        )
                        .children(
                          h.span
                            .attr("role", "status")
                            .class("text-xs text-muted-foreground")
                            .children(
                              previewStreamControlLabel(
                                model.control
                                  ? { ...model.control, dialog: null, generation: 0 }
                                  : null,
                                m,
                              ),
                            ),
                          model.control?.canOperate
                            ? Button(h, {
                                variant: "outline",
                                size: "xs",
                                disabled: model.control.controller === "another-viewer",
                                onPress: PreviewMiniPlayerMessage.PressedToggleControl(),
                              }).children(
                                model.control.controller === "you"
                                  ? m(msg("Release control"))
                                  : m(msg("Take control")),
                              )
                            : null,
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

export const PreviewMiniPlayer = PreviewMiniPlayerNoDeps.pipe(
  Component.provide(TogglePictureInPicture.layer),
);
