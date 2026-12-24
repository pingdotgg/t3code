import { DeviceHostId, DeviceId, DeviceServiceState } from "@t3tools/contracts/device";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { PanelRight } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DeviceApi from "../../services/DeviceApi.ts";
import { LucideIcon } from "../../ui/Lucide.ts";
import { DeviceScreen, DeviceViews, StreamDevice } from "../device/deviceStream.ts";
import { DeviceTabTarget } from "../device/deviceTarget.ts";
import { Icons } from "../Icons.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "../panel/chrome.ts";
import {
  FloatPreviewMiniPlayer,
  forgetPreviewMiniPlayerPlacement,
  MINI_PLAYER_DRAG_ATTRIBUTE,
  MINI_PLAYER_RESIZE_ATTRIBUTE,
} from "./previewMiniPlayerFrame.ts";
import { resolveDeviceMiniPlayerSourceSize } from "./previewMiniPlayerLayout.ts";

export const DeviceMiniPlayerProps = Schema.Struct({
  threadId: ThreadId,
  target: DeviceTabTarget,
});

const DeviceMiniPlayerMessage = UiSchema.TaggedEnum({
  ReceivedDeviceState: { state: DeviceServiceState },
  ReportedScreen: { screen: Schema.NullOr(DeviceScreen) },
  PressedClose: {},
  PressedExpand: {},
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
});
type DeviceMiniPlayerMessage = typeof DeviceMiniPlayerMessage.Type;

export const DeviceMiniPlayerEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  /** Moves the device into the right panel, as its own tab. */
  RequestedExpand: {},
});

const ForgetPlacement = Command.make(
  "ForgetDeviceMiniPlayerPlacement",
  { args: { threadId: Schema.String } },
  ({ threadId }) =>
    Effect.sync(() => {
      forgetPreviewMiniPlayerPlacement(threadId);
      return Component.noop;
    }),
);

const RESIZE_HANDLES = [
  { direction: "north", className: "inset-x-0 -top-1 h-2 cursor-ns-resize" },
  { direction: "south", className: "inset-x-0 -bottom-1 h-2 cursor-ns-resize" },
  { direction: "west", className: "inset-y-0 -left-1 w-2 cursor-ew-resize" },
  { direction: "east", className: "inset-y-0 -right-1 w-2 cursor-ew-resize" },
  { direction: "northwest", className: "-left-2 -top-2 size-4 cursor-nwse-resize" },
  { direction: "northeast", className: "-right-2 -top-2 size-4 cursor-nesw-resize" },
  { direction: "southwest", className: "-bottom-2 -left-2 size-4 cursor-nesw-resize" },
  { direction: "southeast", className: "-bottom-2 -right-2 size-4 cursor-nwse-resize" },
] as const;

/**
 * apps/web's DeviceMiniPlayer: a device the agent opened, floating over the chat in the same
 * frame as a floating browser, streamed as the panel's device tab streams it.
 */
const DeviceMiniPlayerNoDeps = Html.component({
  name: "DeviceMiniPlayer",
  props: DeviceMiniPlayerProps,
  model: Schema.Struct({
    tooltip: OpenTooltip,
    state: Schema.NullOr(DeviceServiceState),
    /** The streamed screen; null until the stream reports it. */
    screen: Schema.NullOr(DeviceScreen),
  }),
  message: DeviceMiniPlayerMessage,
  events: DeviceMiniPlayerEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ tooltip: null, state: null, screen: null }),
  update: {
    ReceivedDeviceState: ($, { state }) => $.evolve({ state }),
    ReportedScreen: ($, { screen }) =>
      screen?.width === $.model.screen?.width &&
      screen?.height === $.model.screen?.height &&
      screen?.orientation === $.model.screen?.orientation
        ? $.model
        : $.evolve({ screen }),
    PressedClose: ($) =>
      $.emit(DeviceMiniPlayerEvents.RequestedClose()).run(
        ForgetPlacement.make({ threadId: $.props.threadId }),
      ),
    PressedExpand: ($) =>
      $.emit(DeviceMiniPlayerEvents.RequestedExpand()).run(
        ForgetPlacement.make({ threadId: $.props.threadId }),
      ),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
  },
  subscriptions: () => [
    Subscription.make(
      "mini-device-state",
      Stream.unwrap(Effect.map(DeviceApi.DeviceApi, (api) => api.state)).pipe(
        Stream.map((state) => DeviceMiniPlayerMessage.ReceivedDeviceState({ state })),
        Stream.catch(() => Stream.empty),
      ),
    ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const { target, threadId } = h.props;
    const tips: Tips<DeviceMiniPlayerMessage> = {
      openId: model.tooltip,
      onOpen: (id) => DeviceMiniPlayerMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => DeviceMiniPlayerMessage.RequestedCloseTooltip({ id }),
    };
    const source = resolveDeviceMiniPlayerSourceSize(target.platform, model.screen);
    const state = model.state;
    const device = state?.devices.find(
      (entry) => entry.hostId === target.hostId && entry.id === target.deviceId,
    );
    const host = state?.hosts.find((entry) => entry.id === target.hostId);
    const viewKey = `preview-mini-player\u0000${threadId}\u0000${target.hostId}\u0000${target.deviceId}`;
    return h.div
      .class("pointer-events-none absolute inset-0 z-20")
      .onMount(
        FloatPreviewMiniPlayer({
          threadId,
          sourceWidth: source.width,
          sourceHeight: source.height,
          devicePlatform: target.platform,
        }).pipe(Mount.map(() => Component.noop)),
      )
      .children(
        h.section
          .attr("aria-label", m(msg("Floating device preview")))
          .class(
            "pointer-events-none invisible absolute rounded-xl select-none data-placed:visible",
          )
          .children(
            h.div
              .key("handle")
              .attr(MINI_PLAYER_DRAG_ATTRIBUTE, "")
              .class(
                "group pointer-events-auto absolute top-2 right-2 z-[49] size-3 touch-none cursor-grab active:cursor-grabbing pointer-coarse:-m-2.5 pointer-coarse:size-8",
              )
              .children(
                h.div
                  .attr("aria-hidden", "true")
                  .class(
                    "absolute top-0 right-0 size-2 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 group-data-pill-open:opacity-0 pointer-coarse:top-2.5 pointer-coarse:right-2.5",
                  )
                  .children(
                    h.span.class(
                      "block size-2 rounded-full bg-foreground/25 shadow-sm ring-1 ring-background/70",
                    ),
                  ),
                h.div
                  .class(
                    "pointer-events-none absolute top-0 right-0 flex h-8 cursor-grab items-center gap-0.5 rounded-lg border border-border/80 bg-popover/92 p-0.5 opacity-0 shadow-lg/20 backdrop-blur-xl transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-data-pill-open:pointer-events-auto group-data-pill-open:opacity-100 active:cursor-grabbing pointer-coarse:top-2.5 pointer-coarse:right-2.5",
                  )
                  .children(
                    IconButton(h, tips, {
                      id: "expand",
                      label: m(msg("Open preview in right panel")),
                      tooltip: m(msg("Open in right panel")),
                      onPress: DeviceMiniPlayerMessage.PressedExpand(),
                      size: "icon-xs",
                      children: LucideIcon(h, PanelRight, { size: 16 }),
                    }),
                    IconButton(h, tips, {
                      id: "close",
                      label: m(msg("Close floating preview")),
                      onPress: DeviceMiniPlayerMessage.PressedClose(),
                      size: "icon-xs",
                      children: Icons.x(h, 16),
                    }),
                  ),
              ),
            h.div
              .key("backing")
              .class("absolute inset-0 z-[47] rounded-[inherit] bg-muted shadow-2xl/35"),
            state === null
              ? h.div
                  .key("content")
                  .class("pointer-events-auto absolute inset-0 z-[48] rounded-[inherit]")
              : h.div
                  .key(`mini-device:${viewKey}`)
                  .attr(
                    "aria-label",
                    target.platform === "ios"
                      ? m(msg("iOS Simulator screen"))
                      : m(msg("Android Emulator screen")),
                  )
                  .attr("role", "application")
                  .class(
                    "pointer-events-auto absolute inset-0 z-[48] flex items-center justify-center overflow-hidden rounded-[inherit] bg-background",
                  )
                  .onMount(
                    StreamDevice({
                      viewKey,
                      platform: target.platform,
                      hostId: DeviceHostId.make(target.hostId),
                      deviceId: DeviceId.make(target.deviceId),
                      deviceName: device?.name ?? target.name,
                      serveSimOnly: host?.kind === "simlock",
                      hubBasePath: state.hubBasePath,
                      phone: false,
                      axOverlay: false,
                      keyboard: false,
                      foldAngle: null,
                      hingePreview: null,
                      inset: 0,
                      attempt: 0,
                      locale: h.reads.i18n.locale,
                    }).pipe(
                      Mount.map((report) =>
                        DeviceMiniPlayerMessage.ReportedScreen({ screen: report.screen }),
                      ),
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

export const DeviceMiniPlayer = DeviceMiniPlayerNoDeps.pipe(Component.provide(DeviceViews.layer));
