import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type * as Html from "effect/ui/html/Html";
import * as HtmlComponent from "effect/ui/html/Html";
import * as HtmlFiles from "effect/ui/html/HtmlFiles";
import { duoFoldState, duoHoldOrientation } from "@t3tools/client-runtime/device/duo-control";
import { captureDeviceScreenshot } from "@t3tools/client-runtime/device/screenshot";
import {
  DeviceActionInput,
  DeviceDetail,
  DeviceHostId,
  DeviceId,
  DeviceSummary,
  DeviceTextSize,
} from "@t3tools/contracts/device";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DeviceApi from "../../services/DeviceApi.ts";
import { Button, Menu } from "../../ui/index.ts";
import { DeviceIcons, DuoGlyph } from "./deviceIcons.ts";
import { DeviceLoading } from "./DeviceLoading.ts";
import { deviceModel, deviceKeyboard } from "./deviceModels.ts";
import { androidFold, deviceForeground, foldAngle } from "./deviceHubApi.ts";
import {
  DeviceOrientation,
  DeviceStreamReport,
  DeviceViews,
  IDLE_STREAM_REPORT,
  StreamDevice,
} from "./deviceStream.ts";
import { DeviceToolsPanel } from "./DeviceToolsPanel.ts";

const HostKind = Schema.NullOr(Schema.Literals(["local", "ssh", "eas", "simlock"]));

export const DeviceWorkspaceProps = Schema.Struct({
  viewKey: Schema.String,
  device: DeviceSummary,
  hostLabel: Schema.String,
  hostKind: HostKind,
  hostDiagnostics: Schema.NullOr(Schema.String),
  hubBasePath: Schema.String,
});
export type DeviceWorkspaceProps = typeof DeviceWorkspaceProps.Type;

const FoldState = Schema.Struct({
  supported: Schema.Boolean,
  posture: Schema.NullOr(Schema.Literals(["closed", "half_opened", "opened", "flipped", "tent"])),
  hingeAngle: Schema.NullOr(Schema.Number),
});

const RailMenu = Schema.NullOr(Schema.Literals(["rotate", "textSize", "more"]));

export const DeviceWorkspaceModel = Schema.Struct({
  stream: DeviceStreamReport,
  presentation: Schema.Literals(["phone", "flat"]),
  keyboard: Schema.Boolean,
  axOverlay: Schema.Boolean,
  toolsOpen: Schema.Boolean,
  attempt: Schema.Number,
  openMenu: RailMenu,
  detail: Schema.NullOr(DeviceDetail),
  error: Schema.NullOr(Schema.String),
  actionPending: Schema.Boolean,
  /** `undefined` until the hub reports an app; the detail's app fills in until then. */
  foreground: Schema.optional(Schema.NullOr(Schema.String)),
  screenshotPending: Schema.Boolean,
  screenshotError: Schema.NullOr(Schema.String),
  fold: Schema.NullOr(FoldState),
  /** The hinge angle the 3D phone shows, optimistic while a fold change is in flight. */
  foldAngle: Schema.NullOr(Schema.Number),
  foldPending: Schema.Boolean,
  foldError: Schema.NullOr(Schema.String),
  /** Stand rotation the Duo controls hold while a stand pose settles. */
  duoStandVertical: Schema.NullOr(Schema.Boolean),
});
export type DeviceWorkspaceModel = typeof DeviceWorkspaceModel.Type;

const DuoCommandSchema = Schema.Union([
  Schema.Struct({ control: Schema.Literal("angle"), value: Schema.Number }),
  Schema.Struct({
    control: Schema.Literal("pose"),
    value: Schema.Literals(["closed", "book", "open", "laptop", "tent"]),
  }),
  Schema.Struct({ control: Schema.Literal("table"), value: Schema.Boolean }),
  Schema.Struct({
    control: Schema.Literal("physical"),
    value: Schema.Literals(["faceup", "facedown"]),
  }),
  Schema.Struct({ control: Schema.Literal("orientation"), value: DeviceOrientation }),
]);

export const DeviceWorkspaceMessage = UiSchema.TaggedEnum({
  ReportedStream: { report: DeviceStreamReport },
  PressedHardware: { button: Schema.Literals(["home", "back", "recents"]) },
  PressedRotate: {},
  PickedOrientation: { value: DeviceOrientation },
  PickedTextSize: { value: DeviceTextSize },
  PressedAppearance: { value: Schema.Literals(["light", "dark"]) },
  ToggledTools: {},
  PressedScreenshot: {},
  PressedPhoneView: {},
  PressedFlatView: {},
  ToggledKeyboard: {},
  PressedResetView: {},
  PressedReconnect: {},
  OpenedRailMenu: { menu: Schema.Literals(["rotate", "textSize", "more"]) },
  ClosedRailMenu: {},
  PressedClosePanel: {},
  PressedPowerOff: {},
  PressedDuo: { command: DuoCommandSchema },
  PressedDuoStand: { value: Schema.Literals(["laptop", "tent"]), vertical: Schema.Boolean },
  PressedFold: { posture: Schema.Literals(["closed", "opened"]) },
  RequestedActionFromTools: { action: DeviceActionInput },
  ToggledAxOverlayFromTools: { enabled: Schema.Boolean },
  ClosedTools: {},
  ReceivedForeground: { app: Schema.NullOr(Schema.String) },
  SucceededReadDetail: { detail: DeviceDetail },
  FailedReadDetail: { message: Schema.String },
  SucceededDeviceAction: { detail: DeviceDetail },
  FailedDeviceAction: { message: Schema.String },
  CompletedSaveScreenshot: { error: Schema.NullOr(Schema.String) },
  ReadFold: { fold: FoldState },
  SucceededSetFold: { fold: FoldState },
  FailedSetFold: { message: Schema.String },
});
export type DeviceWorkspaceMessage = typeof DeviceWorkspaceMessage.Type;

export const DeviceWorkspaceEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  RequestedPowerOff: {},
});
export type DeviceWorkspaceEvents = typeof DeviceWorkspaceEvents.Type;

const StreamControl = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("button"),
    button: Schema.Literals(["home", "back", "recents"]),
  }),
  Schema.Struct({ kind: Schema.Literal("rotate") }),
  Schema.Struct({ kind: Schema.Literal("orientation"), value: DeviceOrientation }),
  Schema.Struct({ kind: Schema.Literal("duo"), command: DuoCommandSchema }),
  /** Returns the 3D view to its resting pose; `orientation` first turns the screen back. */
  Schema.Struct({ kind: Schema.Literal("reset"), orientation: Schema.NullOr(DeviceOrientation) }),
]);

/** Sends a rail control to the mounted stream of `viewKey`; a view with no stream ignores it. */
class ControlDeviceStream extends Command.Service<ControlDeviceStream>()(
  "t3/device/ControlDeviceStream",
  { args: { viewKey: Schema.String, control: StreamControl }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const views = yield* DeviceViews;
      return ({ viewKey, control }) =>
        Effect.sync(() => {
          const found = views.get(viewKey);
          if (Option.isNone(found)) return Component.noop;
          const handle = found.value;
          switch (control.kind) {
            case "button":
              handle.client.pressButton(control.button);
              break;
            case "rotate":
              handle.client.rotate();
              break;
            case "orientation":
              handle.cancelInput();
              handle.client.setOrientation(control.value);
              break;
            case "duo":
              handle.cancelInput();
              handle.client.controlDuo(control.command);
              break;
            case "reset":
              if (control.orientation && handle.screen()?.orientation !== control.orientation)
                handle.client.setOrientation(control.orientation);
              handle.resetPose();
              break;
          }
          return Component.noop;
        });
    }),
  );
}

const control = (viewKey: string, value: typeof StreamControl.Type) =>
  ControlDeviceStream.make({ viewKey, control: value });

class ReadDeviceDetail extends Command.Service<ReadDeviceDetail>()("t3/device/ReadDeviceDetail", {
  args: { hostId: DeviceHostId, deviceId: DeviceId },
  success: DeviceWorkspaceMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DeviceApi.DeviceApi;
      return (target) =>
        api.detail(target).pipe(
          Effect.match({
            onSuccess: (detail) => DeviceWorkspaceMessage.SucceededReadDetail({ detail }),
            onFailure: (error) =>
              DeviceWorkspaceMessage.FailedReadDetail({
                message: DeviceApi.deviceErrorText(error),
              }),
          }),
        );
    }),
  );
}

// Reads and actions share one queue, so a read never answers before an action sent ahead of it.
class RunDeviceAction extends Command.Service<RunDeviceAction>()("t3/device/RunDeviceAction", {
  args: { action: DeviceActionInput },
  success: DeviceWorkspaceMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DeviceApi.DeviceApi;
      return ({ action }) =>
        api.action(action).pipe(
          Effect.match({
            onSuccess: (detail) => DeviceWorkspaceMessage.SucceededDeviceAction({ detail }),
            onFailure: (error) =>
              DeviceWorkspaceMessage.FailedDeviceAction({
                message: DeviceApi.deviceErrorText(error),
              }),
          }),
        );
    }),
  );
}

// A capture always finishes, even if the panel closes meanwhile; the user asked for it.
class SaveDeviceScreenshot extends Command.Service<SaveDeviceScreenshot>()(
  "t3/device/SaveDeviceScreenshot",
  {
    args: {
      hostId: DeviceHostId,
      hubBasePath: Schema.String,
      platform: Schema.Literals(["ios", "android"]),
      deviceId: DeviceId,
      name: Schema.String,
      locale: Schema.String,
    },
    success: DeviceWorkspaceMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DeviceApi.DeviceApi;
      return ({ hostId, hubBasePath, platform, deviceId, name, locale }) =>
        api.hubAccess({ hostId, hubBasePath }).pipe(
          Effect.mapError(DeviceApi.deviceErrorText),
          Effect.flatMap((access) =>
            Effect.tryPromise({
              try: (signal) => captureDeviceScreenshot({ access, platform, deviceId }, signal),
              catch: () => messagesFor(locale)(msg("Screenshot capture failed. Try again.")),
            }),
          ),
          Effect.flatMap((image) =>
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              HtmlFiles.download(
                new File([image], `${name.replace(/[^a-z0-9-]/gi, "-")}-${now}.png`, {
                  type: image.type,
                }),
              ),
            ),
          ),
          Effect.match({
            onSuccess: () => DeviceWorkspaceMessage.CompletedSaveScreenshot({ error: null }),
            onFailure: (error) => DeviceWorkspaceMessage.CompletedSaveScreenshot({ error }),
          }),
        );
    }),
  );
}

const FOLD_TIMEOUT = "12 seconds";

class SetAndroidFold extends Command.Service<SetAndroidFold>()("t3/device/SetAndroidFold", {
  args: {
    hostId: DeviceHostId,
    hubBasePath: Schema.String,
    deviceId: DeviceId,
    posture: Schema.Literals(["closed", "opened"]),
    locale: Schema.String,
  },
  success: DeviceWorkspaceMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DeviceApi.DeviceApi;
      return ({ hostId, hubBasePath, deviceId, posture, locale }) => {
        const m = messagesFor(locale);
        return api.hubAccess({ hostId, hubBasePath }).pipe(
          Effect.mapError(DeviceApi.deviceErrorText),
          Effect.flatMap((access) => androidFold(access, deviceId, m, posture)),
          Effect.timeoutOrElse({
            duration: FOLD_TIMEOUT,
            orElse: () => Effect.fail(m(msg("Fold command timed out."))),
          }),
          Effect.match({
            onSuccess: (fold) => DeviceWorkspaceMessage.SucceededSetFold({ fold }),
            onFailure: (message) =>
              DeviceWorkspaceMessage.FailedSetFold({
                message:
                  message.trim().length > 0 ? message : m(msg("Could not change fold posture.")),
              }),
          }),
        );
      };
    }),
  );
}

const runsHostCommandsOn = (kind: typeof HostKind.Type) => kind === "local" || kind === "ssh";

const action = (props: DeviceWorkspaceProps, body: Record<string, unknown>) =>
  RunDeviceAction.make({
    action: {
      ...body,
      hostId: props.device.hostId,
      deviceId: props.device.id,
    } as DeviceActionInput,
  });

const TEXT_SIZES = [
  { value: "small", label: msg("Small") },
  { value: "default", label: msg("Default") },
  { value: "large", label: msg("Large") },
  { value: "extra-large", label: msg("Extra large") },
] as const;

const isDuoDevice = (props: DeviceWorkspaceProps) =>
  deviceModel(props.device.platform, props.device.name)?.id === "iphone-duo";

/** Whether the 3D device shows, from the stream state and the user's choice. */
const showsPhone = (model: DeviceWorkspaceModel, props: DeviceWorkspaceProps) => {
  const stream = model.stream;
  const retainingFrame =
    stream.status === "connecting" &&
    stream.hasFrame &&
    stream.inputConnected &&
    stream.screen !== null;
  return (
    (stream.status === "streaming" || retainingFrame) &&
    model.presentation === "phone" &&
    !stream.phoneUnavailable &&
    !stream.mjpeg &&
    !model.axOverlay &&
    (!isDuoDevice(props) || stream.screen?.supportsHingeAngle === true)
  );
};

const phoneUnavailableReason = (
  model: DeviceWorkspaceModel,
  props: DeviceWorkspaceProps,
  m: Messages,
) =>
  isDuoDevice(props) && !model.stream.screen?.supportsHingeAngle
    ? m(msg`iPhone Duo 3D requires Device Hub ${{ version: "0.11.0" }} or newer`)
    : model.stream.phoneUnavailable
      ? m(msg("3D is unavailable on this browser"))
      : model.stream.mjpeg
        ? m(msg("3D requires the H.264 stream"))
        : model.axOverlay
          ? m(msg("Turn off accessibility frames to use 3D"))
          : null;

const RailButton = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly description?: string | null;
    readonly pressed?: boolean;
    readonly disabled?: boolean;
    readonly onPress: M;
  },
) =>
  Button(h, {
    size: "icon-sm",
    variant: options.pressed ? "secondary" : "ghost",
    disabled: options.disabled,
    focusableWhenDisabled: options.description != null,
    onPress: options.onPress,
  })
    .attr("aria-label", options.label)
    .attr(
      "aria-pressed",
      options.pressed === undefined ? undefined : options.pressed ? "true" : "false",
    )
    .attr("title", options.description ?? options.label);

const RailDivider = <M>(h: Html.H<M>) =>
  h.div.attr("aria-hidden", "true").class("my-1 h-px w-5 shrink-0 bg-border/70");

const RAIL_GROUP =
  "pointer-events-auto flex shrink-0 flex-col items-center gap-1 rounded-full border border-border/50 bg-background/80 p-1 shadow-sm";

export const DeviceWorkspace = HtmlComponent.component({
  name: "DeviceWorkspace",
  props: DeviceWorkspaceProps,
  model: DeviceWorkspaceModel,
  message: DeviceWorkspaceMessage,
  events: DeviceWorkspaceEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: ($) => {
      const model: DeviceWorkspaceModel = {
        stream: IDLE_STREAM_REPORT,
        presentation: "phone",
        keyboard: false,
        axOverlay: false,
        toolsOpen: false,
        attempt: 0,
        openMenu: null,
        detail: null,
        error: null,
        actionPending: false,
        screenshotPending: false,
        screenshotError: null,
        fold: null,
        foldAngle: null,
        foldPending: false,
        foldError: null,
        duoStandVertical: null,
      };
      const step = $.set(model);
      return runsHostCommandsOn($.props.hostKind)
        ? step.run(
            ReadDeviceDetail.make({ hostId: $.props.device.hostId, deviceId: $.props.device.id }),
          )
        : step;
    },
    update: {
      ReportedStream: ($, { report }) => $.evolve({ stream: report }),
      PressedHardware: ($, { button }) =>
        $.run(control($.props.viewKey, { kind: "button", button })),
      PressedRotate: ($) => $.run(control($.props.viewKey, { kind: "rotate" })),
      PickedOrientation: ($, { value }) =>
        $.model.actionPending || $.model.detail === null
          ? $.evolve({ openMenu: null })
          : $.evolve({ openMenu: null, actionPending: true, error: null }).run(
              action($.props, { type: "setOrientation", value }),
            ),
      PickedTextSize: ($, { value }) =>
        $.model.actionPending || $.model.detail === null
          ? $.evolve({ openMenu: null })
          : $.evolve({ openMenu: null, actionPending: true, error: null }).run(
              action($.props, { type: "setTextSize", value }),
            ),
      PressedAppearance: ($, { value }) =>
        $.model.actionPending || $.model.detail === null
          ? $.model
          : $.evolve({ actionPending: true, error: null }).run(
              action($.props, { type: "setAppearance", value }),
            ),
      RequestedActionFromTools: ($, { action: body }) =>
        $.model.actionPending || $.model.detail === null
          ? $.model
          : $.evolve({ actionPending: true, error: null }).run(
              RunDeviceAction.make({ action: body }),
            ),
      ToggledTools: ($) => $.evolve({ toolsOpen: (open) => !open }),
      ClosedTools: ($) => $.evolve({ toolsOpen: false }),
      ToggledAxOverlayFromTools: ($, { enabled }) => $.evolve({ axOverlay: enabled }),
      PressedScreenshot: ($) =>
        $.model.screenshotPending
          ? $.model
          : $.evolve({ screenshotPending: true, screenshotError: null }).run(
              SaveDeviceScreenshot.make({
                hostId: $.props.device.hostId,
                hubBasePath: $.props.hubBasePath,
                platform: $.props.device.platform,
                deviceId: $.props.device.id,
                name: $.props.device.name,
                locale: $.reads.i18n.locale,
              }),
            ),
      CompletedSaveScreenshot: ($, { error }) =>
        $.evolve({ screenshotPending: false, screenshotError: error }),
      PressedPhoneView: ($) => $.evolve({ presentation: "phone" }),
      PressedFlatView: ($) => $.evolve({ presentation: "flat" }),
      ToggledKeyboard: ($) => {
        const attach = !$.model.keyboard;
        const next = $.evolve({ keyboard: attach });
        return attach && $.model.stream.screen?.orientation !== "landscape_right"
          ? next.run(control($.props.viewKey, { kind: "orientation", value: "landscape_right" }))
          : next;
      },
      PressedResetView: ($) =>
        $.run(
          control($.props.viewKey, {
            kind: "reset",
            orientation: isDuoDevice($.props)
              ? null
              : $.model.keyboard
                ? "landscape_right"
                : "portrait",
          }),
        ),
      PressedReconnect: ($) => $.evolve({ attempt: (attempt) => attempt + 1 }),
      OpenedRailMenu: ($, { menu }) => $.evolve({ openMenu: menu }),
      ClosedRailMenu: ($) => $.evolve({ openMenu: null }),
      PressedClosePanel: ($) =>
        $.evolve({ openMenu: null }).emit(DeviceWorkspaceEvents.RequestedClose()),
      PressedPowerOff: ($) =>
        $.evolve({ openMenu: null }).emit(DeviceWorkspaceEvents.RequestedPowerOff()),
      PressedDuo: ($, { command }) =>
        $.evolve({ duoStandVertical: null }).run(
          control($.props.viewKey, { kind: "duo", command }),
        ),
      PressedDuoStand: ($, { value, vertical }) =>
        $.evolve({ duoStandVertical: (current) => current ?? vertical }).run(
          control($.props.viewKey, { kind: "duo", command: { control: "pose", value } }),
        ),
      PressedFold: ($, { posture }) =>
        $.model.foldPending
          ? $.model
          : $.evolve({
              foldPending: true,
              foldError: null,
              foldAngle: posture === "closed" ? 0 : 180,
            }).run(
              SetAndroidFold.make({
                hostId: $.props.device.hostId,
                hubBasePath: $.props.hubBasePath,
                deviceId: $.props.device.id,
                posture,
                locale: $.reads.i18n.locale,
              }),
            ),
      SucceededSetFold: ($, { fold }) =>
        $.evolve({ fold, foldAngle: foldAngle(fold), foldPending: false }),
      FailedSetFold: ($, { message }) =>
        $.evolve({
          foldPending: false,
          foldError: message,
          foldAngle: $.model.fold ? foldAngle($.model.fold) : null,
        }),
      ReadFold: ($, { fold }) =>
        $.evolve({ fold, foldAngle: fold.supported ? foldAngle(fold) : null }),
      ReceivedForeground: ($, { app }) => $.evolve({ foreground: app }),
      SucceededReadDetail: ($, { detail }) => $.evolve({ detail, error: null }),
      FailedReadDetail: ($, { message }) => $.evolve({ detail: null, error: message }),
      SucceededDeviceAction: ($, { detail }) =>
        $.evolve({ detail, error: null, actionPending: false }),
      FailedDeviceAction: ($, { message }) => $.evolve({ error: message, actionPending: false }),
    },
    subscriptions: ({ props, model }) => {
      const { hostId, id: deviceId, platform } = props.device;
      const runsHostCommands = runsHostCommandsOn(props.hostKind);
      const screen = model.stream.screen;
      return [
        runsHostCommands &&
          platform === "ios" &&
          Subscription.make("foreground", [hostId, deviceId, props.hubBasePath], () =>
            Stream.unwrap(
              Effect.map(DeviceApi.DeviceApi, (api) =>
                Stream.unwrap(
                  api
                    .hubAccess({ hostId, hubBasePath: props.hubBasePath })
                    .pipe(Effect.map((access) => deviceForeground({ access, platform, deviceId }))),
                ),
              ),
            ).pipe(
              Stream.map((app) => DeviceWorkspaceMessage.ReceivedForeground({ app })),
              Stream.catchCause(() => Stream.empty),
            ),
          ),
        // Folding resizes the screen, so a new size reads the posture again. A change in flight
        // owns the posture; reading meanwhile could show the old one.
        platform === "android" &&
          model.stream.status === "streaming" &&
          !model.foldPending &&
          screen !== null &&
          Subscription.make(
            "fold-read",
            [hostId, deviceId, props.hubBasePath, screen.width, screen.height],
            () =>
              Stream.fromEffect(
                Effect.flatMap(DeviceApi.DeviceApi, (api) =>
                  api.hubAccess({ hostId, hubBasePath: props.hubBasePath }).pipe(
                    Effect.flatMap((access) =>
                      androidFold(access, deviceId, messagesFor(undefined)),
                    ),
                    // oxlint-disable-next-line t3code/no-unbounded-retry -- the fold read waits for the device hub to answer; the subscription ends it when its keys change or the view closes
                    Effect.retry(Schedule.spaced("3 seconds")),
                  ),
                ),
              ).pipe(
                Stream.map((fold) => DeviceWorkspaceMessage.ReadFold({ fold })),
                Stream.catchCause(() => Stream.empty),
              ),
          ),
      ];
    },
    view: (h, model) => {
      const props = h.props;
      const m = messagesFor(h.reads.i18n.locale);
      const { device } = props;
      const stream = model.stream;
      const streaming = stream.status === "streaming";
      const inputDisabled = !stream.inputConnected;
      const runsHostCommands = runsHostCommandsOn(props.hostKind);
      const simlock = props.hostKind === "simlock";
      const settings = model.detail?.settings;
      const controlsDisabled = model.actionPending || model.detail === null;
      const nextAppearance = settings?.appearance === "dark" ? "light" : "dark";
      const phone = showsPhone(model, props);
      const unavailableReason = phoneUnavailableReason(model, props, m);
      const isDuo = isDuoDevice(props);
      const keyboardSource = deviceKeyboard(device.platform, device.name);
      // MJPEG draws into an <img> that goes blank while it reconnects, so only a canvas frame stays.
      const retainingCanvasFrame =
        stream.status === "connecting" &&
        stream.hasFrame &&
        stream.inputConnected &&
        stream.screen !== null &&
        !stream.mjpeg;
      const foregroundApp =
        model.foreground === undefined
          ? (model.detail?.foregroundApp?.id ?? null)
          : model.foreground;

      const menuFor = (
        menu: "rotate" | "textSize" | "more",
        label: string,
        trigger: ReturnType<typeof DeviceIcons.rotate<DeviceWorkspaceMessage>>,
        disabled: boolean,
        items: ReadonlyArray<{
          readonly value: string;
          readonly label: string;
          readonly variant?: "destructive";
          readonly checked?: boolean;
        }>,
        onPick: (value: string) => DeviceWorkspaceMessage | undefined,
      ) =>
        Menu.Root(h, {
          key: menu,
          props: {
            open: model.openMenu === menu,
            items: items.map(({ value, label }) => ({ value, label })),
            side: "left",
            align: menu === "more" ? "end" : "center",
            disabled,
          },
          onEmit: Menu.events(h, {
            onOpen: () => DeviceWorkspaceMessage.OpenedRailMenu({ menu }),
            onClose: () => DeviceWorkspaceMessage.ClosedRailMenu(),
            onPick: (value) => onPick(value),
          }),
          view: (menuParts) =>
            h.div.class("contents").children(
              Button(h, {
                size: "icon-sm",
                variant: "ghost",
                disabled,
                element: menuParts.trigger({ element: h.button }),
              })
                .attr("aria-label", label)
                .attr("title", label)
                .children(trigger),
              Menu.Popup(h, menuParts).children(
                items.map((item) =>
                  Menu.Item(h, menuParts, { value: item.value, variant: item.variant })
                    .key(item.value)
                    .children(
                      item.checked === undefined
                        ? null
                        : h.span
                            .class(item.checked ? "inline-flex" : "invisible inline-flex")
                            .children(DeviceIcons.check(h, 14)),
                      item.label,
                    ),
                ),
              ),
            ),
        });

      const duoControls = () => {
        const screen = stream.screen;
        if (!screen || !phone || !isDuo || !screen.supportsHingeAngle) return null;
        const { fold, stand, phoneVertical: settledVertical } = duoFoldState(screen);
        const standVertical = model.duoStandVertical ?? settledVertical;
        const phoneVertical = stand ? standVertical : settledVertical;
        // Only one command can wait; fold controls wait until stand rotation and queued commands
        // settle in the correct display frame.
        const foldWaits = stream.duoPending && (stand || stream.duoRequested === "pose");
        const folds = [
          {
            id: "closed",
            angle: 0,
            label: m(msg({ context: "iPhone Duo fold shape" })`Closed`),
          },
          {
            id: "half",
            angle: 90,
            label: phoneVertical
              ? m(msg({ context: "iPhone Duo fold shape" })`Book`)
              : m(msg({ context: "iPhone Duo fold shape" })`Laptop`),
          },
          { id: "open", angle: 180, label: m(msg({ context: "iPhone Duo fold shape" })`Open`) },
        ] as const;
        const glyphButton = (
          key: string,
          label: string,
          pressed: boolean,
          disabled: boolean,
          onPress: DeviceWorkspaceMessage,
          glyph: ReturnType<typeof DuoGlyph<DeviceWorkspaceMessage>>,
        ) =>
          Button(h, {
            size: "icon",
            variant: pressed ? "secondary" : "ghost",
            disabled: !stream.inputConnected || disabled,
            onPress,
          })
            .key(key)
            .attr("aria-label", label)
            .attr("aria-pressed", pressed ? "true" : "false")
            .attr("title", label)
            .children(glyph);
        return h.div
          .attr("aria-label", m(msg("iPhone Duo stands")))
          .class("flex flex-col items-center gap-2")
          .children(
            h.div
              .attr("role", "group")
              .attr("aria-label", m(msg("Fold shape")))
              .class(RAIL_GROUP)
              .children(
                folds.map(({ id, angle, label }) =>
                  glyphButton(
                    id,
                    label,
                    !stand && fold === id,
                    foldWaits,
                    stand
                      ? DeviceWorkspaceMessage.PressedDuo({
                          command: {
                            control: "orientation",
                            value: duoHoldOrientation(standVertical, screen.screenId),
                          },
                        })
                      : DeviceWorkspaceMessage.PressedDuo({
                          command: { control: "angle", value: angle },
                        }),
                    DuoGlyph(h, id === "half" ? "book" : id, !phoneVertical),
                  ),
                ),
              ),
            h.div
              .attr("role", "group")
              .attr("aria-label", m(msg("Device stance")))
              .class(RAIL_GROUP)
              .children(
                (["laptop", "tent"] as const).map((id) =>
                  glyphButton(
                    id,
                    id === "laptop" ? m(msg("Laptop stand")) : m(msg("Tent stand")),
                    screen.hingePose === id,
                    false,
                    DeviceWorkspaceMessage.PressedDuoStand({
                      value: id,
                      vertical: settledVertical,
                    }),
                    DuoGlyph(h, id),
                  ),
                ),
              ),
            stream.duoError
              ? h.span
                  .attr("role", "alert")
                  .attr("title", stream.duoError)
                  .attr("aria-label", stream.duoError)
                  .class("pointer-events-auto text-xs text-destructive")
                  .children("!")
              : null,
          );
      };

      const foldControls = () => {
        if (device.platform !== "android" || !model.fold?.supported) return null;
        const disabled = model.foldPending || !streaming;
        return h.div
          .attr("aria-label", m(msg("Android fold controls")))
          .class("flex flex-col items-center gap-2")
          .children(
            h.div.class(RAIL_GROUP).children(
              Button(h, {
                size: "icon",
                variant: model.fold.posture === "closed" ? "secondary" : "ghost",
                disabled,
                onPress: DeviceWorkspaceMessage.PressedFold({ posture: "closed" }),
              })
                .attr("aria-label", m(msg("Fold device")))
                .attr("aria-pressed", model.fold.posture === "closed" ? "true" : "false")
                .attr("title", m(msg("Fold device")))
                .children(DuoGlyph(h, "closed")),
              Button(h, {
                size: "icon",
                variant: model.fold.posture === "opened" ? "secondary" : "ghost",
                disabled,
                onPress: DeviceWorkspaceMessage.PressedFold({ posture: "opened" }),
              })
                .attr("aria-label", m(msg("Unfold device")))
                .attr("aria-pressed", model.fold.posture === "opened" ? "true" : "false")
                .attr("title", m(msg("Unfold device")))
                .children(DuoGlyph(h, "open")),
            ),
            model.foldError
              ? h.span
                  .attr("role", "alert")
                  .attr("title", model.foldError)
                  .attr("aria-label", model.foldError)
                  .class("pointer-events-auto text-xs text-destructive")
                  .children("!")
              : null,
          );
      };

      const rail = h.aside
        .attr("aria-label", m(msg("Device controls")))
        .attr("data-layout", "rail")
        .class(
          "pointer-events-none absolute inset-y-0 right-0 z-10 flex w-14 flex-col items-center gap-2 overflow-y-auto [justify-content:safe_center] py-3 pr-2 [scrollbar-width:none]",
        )
        .children(
          h.div
            .class(
              "pointer-events-auto flex shrink-0 flex-col items-center gap-1 overflow-y-auto rounded-full border border-border/50 bg-background/80 p-2 shadow-sm [scrollbar-width:none]",
            )
            .children(
              RailButton(h, {
                label: m(msg({ context: "device home button" })`Home`),
                disabled: inputDisabled,
                onPress: DeviceWorkspaceMessage.PressedHardware({ button: "home" }),
              }).children(DeviceIcons.home(h)),
              device.platform === "android"
                ? [
                    RailButton(h, {
                      label: m(msg({ context: "device back button" })`Back`),
                      disabled: inputDisabled,
                      onPress: DeviceWorkspaceMessage.PressedHardware({ button: "back" }),
                    })
                      .key("back")
                      .children(DeviceIcons.chevronLeft(h)),
                    RailButton(h, {
                      label: m(msg({ context: "Android recent apps button" })`Recents`),
                      disabled: inputDisabled,
                      onPress: DeviceWorkspaceMessage.PressedHardware({ button: "recents" }),
                    })
                      .key("recents")
                      .children(DeviceIcons.square(h)),
                    runsHostCommands
                      ? menuFor(
                          "rotate",
                          m(msg("Rotate device")),
                          DeviceIcons.rotate(h),
                          controlsDisabled,
                          [
                            { value: "portrait", label: m(msg("Portrait")) },
                            { value: "landscape_left", label: m(msg("Landscape")) },
                          ],
                          (value) =>
                            value === "portrait" || value === "landscape_left"
                              ? DeviceWorkspaceMessage.PickedOrientation({ value })
                              : undefined,
                        )
                      : null,
                  ]
                : simlock
                  ? null
                  : RailButton(h, {
                      label: m(msg("Rotate device")),
                      disabled: inputDisabled || model.keyboard,
                      onPress: DeviceWorkspaceMessage.PressedRotate(),
                    })
                      .key("rotate")
                      .children(DeviceIcons.rotate(h)),
              runsHostCommands
                ? [
                    RailDivider(h).key("divider-settings"),
                    RailButton(h, {
                      label:
                        nextAppearance === "light"
                          ? m(msg("Switch device to light mode"))
                          : m(msg("Switch device to dark mode")),
                      disabled: controlsDisabled || !settings?.appearance,
                      onPress: DeviceWorkspaceMessage.PressedAppearance({ value: nextAppearance }),
                    })
                      .key("appearance")
                      .children(
                        settings?.appearance === "dark" ? DeviceIcons.sun(h) : DeviceIcons.moon(h),
                      ),
                    menuFor(
                      "textSize",
                      m(msg("Device text size")),
                      DeviceIcons.type(h),
                      controlsDisabled || !settings?.textSize,
                      TEXT_SIZES.map(({ value, label }) => ({
                        value,
                        label: m(label),
                        checked: settings?.textSize === value,
                      })),
                      (value) => {
                        const picked = TEXT_SIZES.find((size) => size.value === value);
                        return picked
                          ? DeviceWorkspaceMessage.PickedTextSize({ value: picked.value })
                          : undefined;
                      },
                    ),
                    RailButton(h, {
                      label: m(msg("Device tools")),
                      pressed: model.toolsOpen,
                      onPress: DeviceWorkspaceMessage.ToggledTools(),
                    })
                      .key("tools")
                      .children(DeviceIcons.sliders(h)),
                  ]
                : null,
              simlock
                ? null
                : RailButton(h, {
                    label: model.screenshotPending
                      ? m(msg("Capturing screenshot"))
                      : m(msg("Save screenshot")),
                    disabled: !streaming || model.screenshotPending,
                    onPress: DeviceWorkspaceMessage.PressedScreenshot(),
                  })
                    .key("screenshot")
                    .children(DeviceIcons.camera(h)),
              menuFor(
                "more",
                m(msg("More device actions")),
                DeviceIcons.ellipsis(h),
                false,
                [
                  { value: "close", label: m(msg("Close device panel")) },
                  {
                    value: "power",
                    label: simlock
                      ? m(msg("Return device to the pool"))
                      : m(msg("Power off device")),
                    variant: "destructive",
                  },
                ],
                (value) =>
                  value === "close"
                    ? DeviceWorkspaceMessage.PressedClosePanel()
                    : value === "power"
                      ? DeviceWorkspaceMessage.PressedPowerOff()
                      : undefined,
              ),
              RailDivider(h).key("divider-view"),
              RailButton(h, {
                label: m(msg("3D view")),
                description: unavailableReason,
                pressed: phone,
                disabled: !streaming || unavailableReason !== null,
                onPress: DeviceWorkspaceMessage.PressedPhoneView(),
              })
                .key("phone")
                .children(DeviceIcons.box(h)),
              RailButton(h, {
                label: m(msg("Flat view")),
                pressed: !phone,
                disabled: !streaming,
                onPress: DeviceWorkspaceMessage.PressedFlatView(),
              })
                .key("flat")
                .children(DeviceIcons.smartphone(h)),
              phone && keyboardSource
                ? RailButton(h, {
                    label: model.keyboard
                      ? m(msg("Detach Magic Keyboard"))
                      : m(msg("Attach Magic Keyboard")),
                    pressed: model.keyboard,
                    onPress: DeviceWorkspaceMessage.ToggledKeyboard(),
                  })
                    .key("keyboard")
                    .children(DeviceIcons.keyboard(h))
                : null,
              phone
                ? RailButton(h, {
                    label: m(msg("Restore 3D view")),
                    onPress: DeviceWorkspaceMessage.PressedResetView(),
                  })
                    .key("reset")
                    .children(DeviceIcons.maximize(h))
                : null,
            ),
          foldControls() ?? duoControls(),
        );

      const notice = model.screenshotError ?? (model.toolsOpen ? null : model.error);
      const overlay = (text: string, extra?: string) =>
        h.div
          .class(
            "pointer-events-none absolute inset-x-0 bottom-0 flex justify-center p-2",
            extra ?? null,
          )
          .children(
            h.span
              .class("rounded-md bg-background/85 px-2 py-1 text-xs text-muted-foreground")
              .children(text),
          );

      return h.div.class("@container relative flex min-h-0 min-w-0 flex-1").children(
        h.div.class("relative flex min-h-0 min-w-0 flex-1 flex-col").children(
          notice
            ? h.p.attr("role", "alert").class("px-3 py-2 text-xs text-destructive").children(notice)
            : null,
          h.div.class("relative flex min-h-0 flex-1 bg-background").children(
            rail,
            // The mount owns this element's children: the frame, canvas, image and 3D canvas.
            h.div
              .attr("tabindex", "0")
              .attr("role", "application")
              .attr(
                "aria-label",
                device.platform === "ios"
                  ? m(msg("iOS Simulator screen"))
                  : m(msg("Android Emulator screen")),
              )
              .class(
                "relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden outline-none",
                "after:pointer-events-none after:absolute after:inset-0 after:z-10 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring",
                phone ? "" : "pr-14",
              )
              .onMount(
                StreamDevice({
                  viewKey: props.viewKey,
                  platform: device.platform,
                  hostId: device.hostId,
                  deviceId: device.id,
                  deviceName: device.name,
                  serveSimOnly: simlock,
                  hubBasePath: props.hubBasePath,
                  phone,
                  axOverlay: model.axOverlay,
                  keyboard: model.keyboard,
                  foldAngle: model.foldAngle,
                  hingePreview: stream.duoRequested === "angle" ? stream.duoRequestedAngle : null,
                  inset: phone ? 0 : 56,
                  attempt: model.attempt,
                  locale: h.reads.i18n.locale,
                }).pipe(Mount.map((report) => DeviceWorkspaceMessage.ReportedStream({ report }))),
              ),
            streaming && !stream.inputConnected
              ? overlay(
                  stream.inputDetail
                    ? m(msg`Input disconnected (${{ detail: stream.inputDetail }}), reconnecting…`)
                    : m(msg("Input disconnected, reconnecting…")),
                )
              : null,
            retainingCanvasFrame
              ? // Shown only once the device has been silent for two seconds.
                overlay(
                  m(msg("Waiting for device video…")),
                  "transition-opacity delay-2000 duration-0 starting:opacity-0",
                )
              : null,
            stream.status !== "streaming" && !retainingCanvasFrame
              ? h.div.class("absolute inset-0 z-20").children(
                  DeviceLoading(h, {
                    name: device.name,
                    description: `${props.hostLabel} · ${device.version}`,
                    stage: "stream",
                    message:
                      stream.status === "error"
                        ? (stream.detail ?? m(msg("Stream failed.")))
                        : m(msg("Connecting video…")),
                    error: stream.status === "error",
                    m,
                    action:
                      stream.status === "error"
                        ? Button(h, {
                            size: "sm",
                            variant: "outline",
                            onPress: DeviceWorkspaceMessage.PressedReconnect(),
                          }).children(m(msg("Reconnect")))
                        : null,
                  }),
                )
              : null,
          ),
        ),
        model.toolsOpen
          ? DeviceToolsPanel(h, {
              props: {
                device,
                detail: model.detail,
                foregroundApp,
                pending: model.actionPending,
                error: model.error,
                hostDiagnostics: props.hostDiagnostics,
                axOverlay: model.axOverlay,
                hubBasePath: props.hubBasePath,
              },
              onEmit: (event) =>
                event._tag === "RequestedAction"
                  ? DeviceWorkspaceMessage.RequestedActionFromTools({ action: event.action })
                  : event._tag === "RequestedAxOverlay"
                    ? DeviceWorkspaceMessage.ToggledAxOverlayFromTools({ enabled: event.enabled })
                    : DeviceWorkspaceMessage.ClosedTools(),
            })
          : null,
      );
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(
        ControlDeviceStream.layer,
        ReadDeviceDetail.layer,
        RunDeviceAction.layer,
        SaveDeviceScreenshot.layer,
        SetAndroidFold.layer,
      ).pipe(Layer.provideMerge(DeviceViews.layer)),
    ),
  );
