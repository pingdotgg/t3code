import { groupDevices } from "@t3tools/client-runtime/state/device";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  DeviceHostId,
  DeviceId,
  DeviceServiceState,
  type DeviceSummary,
} from "@t3tools/contracts/device";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DeviceApi from "../../services/DeviceApi.ts";
import { Button, Spinner } from "../../ui/index.ts";
import { DeviceIcons } from "./deviceIcons.ts";
import { DeviceLoading } from "./DeviceLoading.ts";
import {
  deviceDiagnostics,
  deviceHubReadiness,
  deviceKey,
  isAndroidDiscoveryUncertain,
} from "./deviceLogic.ts";
import { DeviceHostUpdates, DeviceSetup } from "./DeviceSetup.ts";
import { DeviceWorkspace } from "./DeviceWorkspace.ts";
import { trackingUserDeviceOpen } from "./agentOpenedDevices.ts";
import { DeviceTabTarget, deviceTabId } from "./deviceTarget.ts";

export const DevicePanelProps = Schema.Struct({
  /** Devices open for a thread; `null` shows why there is nothing to open. */
  threadId: Schema.NullOr(ThreadId),
  theme: Schema.Literals(["dark", "light"]),
  /**
   * The device this tab shows, as apps/web's device tab names it; null is the tab that picks
   * one. Without it the panel shows the device it opened last for the thread.
   */
  target: Schema.optional(Schema.NullOr(DeviceTabTarget)),
});
export type DevicePanelProps = typeof DevicePanelProps.Type;

const Scoped = Schema.Struct({ threadId: ThreadId, key: Schema.String });
const ScopedError = Schema.Struct({ threadId: ThreadId, message: Schema.String });

export const DevicePanelModel = Schema.Struct({
  state: Schema.NullOr(DeviceServiceState),
  loadError: Schema.NullOr(Schema.String),
  /** A new value resubscribes to the device state. */
  stateAttempt: Schema.Number,
  /** The device this panel shows, per thread: the panel can outlive a thread switch. */
  targets: Schema.Record(Schema.String, Schema.String),
  /** A device being opened, tagged with the thread it opens for. */
  opening: Schema.NullOr(Scoped),
  operationError: Schema.NullOr(ScopedError),
  /** Power-offs act on the environment, not the thread, so they outlive thread switches. */
  stopping: Schema.Array(Schema.String),
  stopError: Schema.NullOr(Schema.String),
  listing: Schema.Boolean,
  retryingHostId: Schema.NullOr(DeviceHostId),
  /** A warning hides until its cause changes; keyed by host. */
  dismissedWarnings: Schema.Record(Schema.String, Schema.String),
  warningDetails: Schema.NullOr(Schema.String),
});
export type DevicePanelModel = typeof DevicePanelModel.Type;

export const DevicePanelMessage = UiSchema.TaggedEnum({
  ReceivedDeviceState: { state: DeviceServiceState },
  FailedDeviceState: { message: Schema.String },
  PressedRetryState: {},
  PressedOpenDevice: { key: Schema.String },
  SucceededOpenDevice: { threadId: ThreadId, key: Schema.String },
  FailedOpenDevice: { threadId: ThreadId, key: Schema.String, message: Schema.String },
  PressedStopDevice: { key: Schema.String },
  PressedStopAll: {},
  CompletedStopDevices: {
    keys: Schema.Array(Schema.String),
    /** The devices that powered off, whose tabs close. */
    stopped: Schema.Array(Schema.String),
    /** Their tab ids. */
    stoppedTabs: Schema.Array(Schema.String),
    error: Schema.NullOr(Schema.String),
  },
  PressedRefresh: {},
  PressedRetryWarning: { hostId: DeviceHostId },
  PressedRetryHost: { hostId: DeviceHostId },
  CompletedListDevices: { error: Schema.NullOr(Schema.String) },
  ToggledWarningDetails: { hostId: DeviceHostId },
  DismissedWarning: { hostId: DeviceHostId, cause: Schema.String },
  DismissedOperationError: {},
  DismissedStopError: {},
  RequestedCloseWorkspace: {},
  RequestedPowerOffWorkspace: {},
  SucceededCloseDevice: { threadId: ThreadId, key: Schema.String },
  FailedCloseDevice: { threadId: ThreadId, key: Schema.String, message: Schema.String },
  RequestedCloseSetup: {},
});
export type DevicePanelMessage = typeof DevicePanelMessage.Type;

export const DevicePanelEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  /** These devices powered off; their tabs (by tab id) close in every thread. */
  StoppedDevices: { ids: Schema.Array(Schema.String) },
  /** The open device's "host · version", for apps/web's device tab tooltip; null with none. */
  ChangedDevice: { detail: Schema.NullOr(Schema.String) },
  /** A device opened from this tab, which becomes that device's tab (apps/web's openDevice). */
  OpenedDevice: { target: DeviceTabTarget },
});
export type DevicePanelEvents = typeof DevicePanelEvents.Type;

const Platform = Schema.Literals(["ios", "android"]);

class OpenDevice extends Command.Service<OpenDevice>()("t3/device/OpenDevice", {
  args: {
    threadId: ThreadId,
    key: Schema.String,
    hostId: DeviceHostId,
    deviceId: DeviceId,
    platform: Platform,
  },
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DeviceApi.DeviceApi;
      // The new session's snapshot arrives before `open` resolves; this picker reveals it, and
      // a picker closed meanwhile keeps it closed, so the open finishes even after an unmount.
      return ({ threadId, key, ...target }) =>
        trackingUserDeviceOpen({ threadId, ...target }, api.open({ threadId, ...target })).pipe(
          Effect.uninterruptible,
          Effect.match({
            onSuccess: (session) =>
              DevicePanelMessage.SucceededOpenDevice({
                threadId,
                key: deviceKey({ hostId: session.hostId, id: session.deviceId }),
              }),
            onFailure: (error) =>
              DevicePanelMessage.FailedOpenDevice({
                threadId,
                key,
                message: DeviceApi.deviceErrorText(error),
              }),
          }),
        );
    }),
  );
}

class StopDevices extends Command.Service<StopDevices>()("t3/device/StopDevices", {
  args: {
    devices: Schema.Array(
      Schema.Struct({ hostId: DeviceHostId, deviceId: DeviceId, platform: Platform }),
    ),
  },
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DeviceApi.DeviceApi;
      return ({ devices }) =>
        Effect.forEach(devices, (device) => api.shutdown(device).pipe(Effect.flip, Effect.option), {
          concurrency: "unbounded",
        }).pipe(
          Effect.map((failures) => {
            const failure = failures.find((result) => result._tag === "Some");
            const keys = devices.map((device) =>
              deviceKey({ hostId: device.hostId, id: device.deviceId }),
            );
            return DevicePanelMessage.CompletedStopDevices({
              keys,
              stopped: keys.filter((_, index) => failures[index]?._tag === "None"),
              stoppedTabs: devices
                .filter((_, index) => failures[index]?._tag === "None")
                .map(deviceTabId),
              error: failure === undefined ? null : DeviceApi.deviceErrorText(failure.value),
            });
          }),
        );
    }),
  );
}

class PowerOffDevice extends Command.Service<PowerOffDevice>()("t3/device/PowerOffDevice", {
  args: {
    threadId: ThreadId,
    key: Schema.String,
    hostId: DeviceHostId,
    deviceId: DeviceId,
  },
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DeviceApi.DeviceApi;
      return ({ threadId, key, hostId, deviceId }) =>
        api.close({ threadId, hostId, deviceId, shutdown: true }).pipe(
          Effect.match({
            onSuccess: () => DevicePanelMessage.SucceededCloseDevice({ threadId, key }),
            onFailure: (error) =>
              DevicePanelMessage.FailedCloseDevice({
                threadId,
                key,
                message: DeviceApi.deviceErrorText(error),
              }),
          }),
        );
    }),
  );
}

class ListDevices extends Command.Service<ListDevices>()("t3/device/ListDevices", {
  args: { retryHostId: Schema.optional(DeviceHostId) },
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DeviceApi.DeviceApi;
      return ({ retryHostId }) =>
        api.list(retryHostId === undefined ? {} : { retryHostId }).pipe(
          Effect.match({
            onSuccess: () => DevicePanelMessage.CompletedListDevices({ error: null }),
            onFailure: (error) =>
              DevicePanelMessage.CompletedListDevices({
                error: DeviceApi.deviceErrorText(error),
              }),
          }),
        );
    }),
  );
}

const findDevice = (state: DeviceServiceState | null, key: string) =>
  state?.devices.find((device) => deviceKey(device) === key);

const stopTarget = (device: DeviceSummary) => ({
  hostId: device.hostId as string,
  deviceId: device.id as string,
  platform: device.platform,
});

/** apps/web's DeviceTabTooltip second line for the open device of `threadId`, if any. */
const deviceDetail = (
  model: DevicePanelModel,
  threadId: ThreadId | null,
  m: ReturnType<typeof messagesFor>,
  target?: DeviceTabTarget | null,
): string | null => {
  const device = activeDevice(model, threadId, target);
  if (device === null || model.state === null) return null;
  const host =
    model.state.hosts.find((entry) => entry.id === device.hostId)?.label ?? m(msg("Device host"));
  const version = device.version || (device.platform === "ios" ? "iOS" : "Android");
  return `${host} · ${version}`;
};

/** The open device of `threadId`, while its session lasts: the tab's own when it names one. */
const activeDevice = (
  model: DevicePanelModel,
  threadId: ThreadId | null,
  target?: DeviceTabTarget | null,
) => {
  if (threadId === null || model.state === null) return null;
  const key =
    target === undefined
      ? model.targets[threadId]
      : target === null
        ? undefined
        : deviceKey({ hostId: target.hostId, id: target.deviceId });
  if (key === undefined) return null;
  const device = findDevice(model.state, key);
  const session = model.state.sessions.find(
    (candidate) =>
      candidate.threadId === threadId &&
      deviceKey({ hostId: candidate.hostId, id: candidate.deviceId }) === key,
  );
  return device && session ? device : null;
};

export const DevicePanel = Html.component({
  name: "DevicePanel",
  props: DevicePanelProps,
  model: DevicePanelModel,
  message: DevicePanelMessage,
  events: DevicePanelEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: () => ({
      state: null,
      loadError: null,
      stateAttempt: 0,
      targets: {},
      opening: null,
      operationError: null,
      stopping: [],
      stopError: null,
      listing: false,
      retryingHostId: null,
      dismissedWarnings: {},
      warningDetails: null,
    }),
    update: {
      ReceivedDeviceState: ($, { state }) => {
        const step = $.evolve({ state, loadError: null });
        const m = messagesFor($.reads.i18n.locale);
        const detail = deviceDetail({ ...$.model, state }, $.props.threadId, m, $.props.target);
        return detail === deviceDetail($.model, $.props.threadId, m, $.props.target)
          ? step
          : step.emit(DevicePanelEvents.ChangedDevice({ detail }));
      },
      FailedDeviceState: ($, { message }) => $.evolve({ loadError: message }),
      PressedRetryState: ($) =>
        $.evolve({ loadError: null, stateAttempt: (attempt) => attempt + 1 }),
      PressedOpenDevice: ($, { key }) => {
        const threadId = $.props.threadId;
        const device = findDevice($.model.state, key);
        if (threadId === null || !device || $.model.opening?.threadId === threadId) return $.model;
        return $.evolve({ opening: { threadId, key }, operationError: null }).run(
          OpenDevice.make({ threadId, key, ...stopTarget(device) }),
        );
      },
      SucceededOpenDevice: ($, { threadId, key }) => {
        const opened = findDevice($.model.state, key);
        const step = $.evolve({
          targets: (targets) => ({ ...targets, [threadId]: key }),
          opening: (opening) => (opening?.threadId === threadId ? null : opening),
        });
        // A device tab shows its own device: the opened one gets its tab, as apps/web's.
        if ($.props.target !== undefined && opened && threadId === $.props.threadId) {
          return step.emit(
            DevicePanelEvents.OpenedDevice({
              target: {
                hostId: opened.hostId,
                deviceId: opened.id,
                platform: opened.platform,
                name: opened.name,
              },
            }),
          );
        }
        const m = messagesFor($.reads.i18n.locale);
        const next = { ...$.model, targets: { ...$.model.targets, [threadId]: key } };
        const detail = deviceDetail(next, $.props.threadId, m, $.props.target);
        return detail === deviceDetail($.model, $.props.threadId, m, $.props.target)
          ? step
          : step.emit(DevicePanelEvents.ChangedDevice({ detail }));
      },
      FailedOpenDevice: ($, { threadId, message }) =>
        $.evolve({
          opening: (opening) => (opening?.threadId === threadId ? null : opening),
          operationError: { threadId, message },
        }),
      PressedStopDevice: ($, { key }) => {
        const device = findDevice($.model.state, key);
        if (!device || $.model.stopping.includes(key)) return $.model;
        return $.evolve({ stopping: (keys) => [...keys, key], stopError: null }).run(
          StopDevices.make({ devices: [stopTarget(device)] }),
        );
      },
      PressedStopAll: ($) => {
        const devices = ($.model.state?.devices ?? []).filter(
          (device) =>
            device.booted && !device.physical && !$.model.stopping.includes(deviceKey(device)),
        );
        if (devices.length === 0) return $.model;
        return $.evolve({
          stopping: (keys) => [...keys, ...devices.map(deviceKey)],
          stopError: null,
        }).run(StopDevices.make({ devices: devices.map(stopTarget) }));
      },
      // apps/web closeStoppedDevice: a powered-off device's tab closes in every thread; an agent
      // can open it again.
      CompletedStopDevices: ($, { keys, stopped, stoppedTabs, error }) => {
        const next = $.evolve({
          stopping: (current) => current.filter((key) => !keys.includes(key)),
          stopError: error,
          targets: (targets) =>
            Object.fromEntries(Object.entries(targets).filter(([, key]) => !stopped.includes(key))),
        });
        return stoppedTabs.length > 0
          ? next.emit(DevicePanelEvents.StoppedDevices({ ids: stoppedTabs }))
          : next;
      },
      PressedRefresh: ($) =>
        $.model.listing ? $.model : $.evolve({ listing: true }).run(ListDevices.make({})),
      PressedRetryWarning: ($, { hostId }) =>
        $.model.listing
          ? $.model
          : $.evolve({
              listing: true,
              warningDetails: (open) => (open === hostId ? null : open),
            }).run(ListDevices.make({})),
      PressedRetryHost: ($, { hostId }) =>
        $.model.retryingHostId !== null
          ? $.model
          : $.evolve({ retryingHostId: hostId }).run(ListDevices.make({ retryHostId: hostId })),
      CompletedListDevices: ($) => $.evolve({ listing: false, retryingHostId: null }),
      ToggledWarningDetails: ($, { hostId }) =>
        $.evolve({ warningDetails: (current) => (current === hostId ? null : hostId) }),
      DismissedWarning: ($, { hostId, cause }) =>
        $.evolve({
          dismissedWarnings: (dismissed) => ({ ...dismissed, [hostId]: cause }),
          warningDetails: null,
        }),
      DismissedOperationError: ($) => $.evolve({ operationError: null }),
      DismissedStopError: ($) => $.evolve({ stopError: null }),
      RequestedCloseWorkspace: ($) => $.emit(DevicePanelEvents.RequestedClose()),
      RequestedPowerOffWorkspace: ($) => {
        const threadId = $.props.threadId;
        const device = activeDevice($.model, threadId, $.props.target);
        if (threadId === null || device === null) return $.model;
        return $.evolve({ operationError: null }).run(
          PowerOffDevice.make({
            threadId,
            key: deviceKey(device),
            hostId: device.hostId,
            deviceId: device.id,
          }),
        );
      },
      SucceededCloseDevice: ($, { threadId }) =>
        $.evolve({
          targets: (targets) =>
            Object.fromEntries(Object.entries(targets).filter(([thread]) => thread !== threadId)),
        }).emit(DevicePanelEvents.RequestedClose()),
      FailedCloseDevice: ($, { threadId, message }) =>
        $.evolve({ operationError: { threadId, message } }),
      RequestedCloseSetup: ($) => $.emit(DevicePanelEvents.RequestedClose()),
    },
    subscriptions: ({ model }) => [
      Subscription.make("device-state", model.stateAttempt, () =>
        Stream.unwrap(Effect.map(DeviceApi.DeviceApi, (api) => api.state)).pipe(
          Stream.map((state) => DevicePanelMessage.ReceivedDeviceState({ state })),
          Stream.catch((error) =>
            Stream.succeed(
              DevicePanelMessage.FailedDeviceState({ message: DeviceApi.deviceErrorText(error) }),
            ),
          ),
        ),
      ),
      // Remote hosts report their platforms only after a probe; probing never installs or starts
      // helpers.
      model.state !== null &&
        model.state.hostStatus !== "disabled" &&
        Subscription.make("device-probe", model.stateAttempt, () =>
          Stream.fromEffect(
            Effect.flatMap(DeviceApi.DeviceApi, (api) => api.list({})).pipe(Effect.ignore),
          ).pipe(Stream.drain),
        ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { threadId } = h.props;

      if (threadId === null) {
        return h.div
          .class("flex size-full items-center justify-center p-6 text-sm text-muted-foreground")
          .children(m(msg("Devices are only available from a thread.")));
      }

      const state = model.state;
      const loaded = state !== null;
      if (state !== null && (!state.onboardingCompleted || state.hostStatus === "disabled")) {
        return DeviceSetup(h, {
          props: { state },
          onEmit: () => DevicePanelMessage.RequestedCloseSetup(),
        });
      }

      const opening = model.opening?.threadId === threadId ? model.opening.key : null;
      const openingDevice = opening === null ? undefined : findDevice(state, opening);
      const operationError =
        model.operationError?.threadId === threadId ? model.operationError.message : null;
      const active = activeDevice(model, threadId, h.props.target);
      const { ready: hostReady, busy: hostBusy } = state
        ? deviceHubReadiness(state)
        : { ready: false, busy: false };
      const loading = active === null && (opening !== null || hostBusy || !loaded);
      // Without a first snapshot a failed subscription never settles on its own.
      const loadError = loaded ? null : model.loadError;
      const diagnostics = state ? deviceDiagnostics(state) : [];
      const hostLabel = (hostId: string) =>
        state?.hosts.find((host) => host.id === hostId)?.label ?? m(msg("Device host"));
      const grouped = state ? groupDevices(state.devices) : [];
      const stoppable = (state?.devices ?? []).filter(
        (device) => device.booted && !device.physical,
      );
      const bootingDevices = (state?.bootingDevices ?? []).filter(
        (device) => device.threadId === threadId,
      );
      const unavailablePlatforms = (state?.hosts ?? []).flatMap((host) =>
        host.platforms.filter((platform) => !platform.available),
      );

      const notice = (text: string, onDismiss: DevicePanelMessage) =>
        h.div
          .attr("role", "alert")
          .class(
            "flex items-start gap-2 border-b bg-destructive/5 px-3 py-2 text-xs text-destructive",
          )
          .children(
            h.span.class("mt-1 inline-flex shrink-0").children(DeviceIcons.circleAlert(h, 14)),
            h.div
              .attr("tabindex", "0")
              .class("max-h-32 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words")
              .children(text),
            Button(h, { size: "icon-xs", variant: "ghost", onPress: onDismiss })
              .attr("aria-label", m(msg("Dismiss device error")))
              .children(DeviceIcons.x(h, 14)),
          );

      const warnings = diagnostics.flatMap((diagnostic) => {
        const cause = `${diagnostic.incompletePlatforms.join()}\u0000${diagnostic.detail}`;
        if (model.dismissedWarnings[diagnostic.hostId] === cause) return [];
        const platforms = diagnostic.incompletePlatforms.map((platform) =>
          platform === "ios" ? "iOS" : "Android",
        );
        const host = diagnostic.label;
        const detailsOpen = model.warningDetails === diagnostic.hostId;
        return [
          h.div
            .key(diagnostic.hostId)
            .attr("role", "status")
            .class("border-b px-3 py-1 text-xs text-muted-foreground")
            .children(
              h.div.class("flex flex-wrap items-center gap-x-2 gap-y-0.5").children(
                h.span
                  .class("flex min-w-0 flex-1 basis-56 items-start gap-2")
                  .children(
                    h.span
                      .class("mt-px inline-flex shrink-0 text-warning-foreground")
                      .children(DeviceIcons.circleAlert(h, 14)),
                    h.span
                      .class("min-w-0")
                      .children(
                        platforms.length > 1
                          ? m(
                              msg`${{ first: platforms[0] }} and ${{ second: platforms[1] }} lists on ${{ host }} may be incomplete.`,
                            )
                          : platforms.length === 1
                            ? m(
                                msg`${{ platform: platforms[0] }} list on ${{ host }} may be incomplete.`,
                              )
                            : m(msg`Device discovery on ${{ host }} reported a warning.`),
                      ),
                  ),
                h.span.class("ml-auto flex shrink-0 items-center gap-0.5").children(
                  platforms.length > 0
                    ? Button(h, {
                        size: "micro",
                        variant: "ghost",
                        disabled: model.listing,
                        onPress: DevicePanelMessage.PressedRetryWarning({
                          hostId: diagnostic.hostId,
                        }),
                      })
                        .attr("aria-label", m(msg`Retry device discovery on ${{ host }}`))
                        .children(model.listing ? m(msg("Retrying…")) : m(msg("Retry")))
                    : null,
                  Button(h, {
                    size: "micro",
                    variant: "ghost",
                    onPress: DevicePanelMessage.ToggledWarningDetails({
                      hostId: diagnostic.hostId,
                    }),
                  })
                    .attr("aria-label", m(msg`Details for ${{ host }}`))
                    .attr("aria-expanded", detailsOpen ? "true" : "false")
                    .children(m(msg("Details"))),
                  Button(h, {
                    size: "icon-micro",
                    variant: "ghost",
                    onPress: DevicePanelMessage.DismissedWarning({
                      hostId: diagnostic.hostId,
                      cause,
                    }),
                  })
                    .attr("aria-label", m(msg`Dismiss device warning for ${{ host }}`))
                    .children(DeviceIcons.x(h, 12)),
                ),
              ),
              detailsOpen
                ? h.p
                    .class(
                      "mt-1 mb-1 whitespace-pre-wrap break-words rounded-md border bg-popover p-2 font-mono text-xs",
                    )
                    .children(diagnostic.detail)
                : null,
            ),
        ];
      });

      const header = h.div
        .class(
          "shrink-0 bg-background",
          loading ? "absolute inset-x-0 top-0 z-10 max-h-[40%] overflow-y-auto" : "",
        )
        .children(
          active === null ? h.div.children(warnings) : null,
          state
            ? DeviceHostUpdates(h, {
                state,
                retryingHostId: model.retryingHostId,
                onRetry: (hostId) => DevicePanelMessage.PressedRetryHost({ hostId }),
                m,
                activeHostId: active?.hostId,
              })
            : null,
          bootingDevices.length > 0
            ? h.div
                .attr("role", "status")
                .class("border-b px-3 py-2 text-xs text-muted-foreground")
                .children(
                  m(
                    msg`Starting ${{ devices: bootingDevices.map((device) => device.name).join(", ") }}… This can take a minute.`,
                  ),
                )
            : null,
          operationError
            ? notice(operationError, DevicePanelMessage.DismissedOperationError())
            : null,
          model.stopError ? notice(model.stopError, DevicePanelMessage.DismissedStopError()) : null,
        );

      const deviceRow = (device: DeviceSummary) => {
        const key = deviceKey(device);
        const stopping = model.stopping.includes(key);
        return h.div
          .key(key)
          .class("flex items-center gap-3 px-3 py-3")
          .children(
            h.span
              .class("grid size-8 shrink-0 place-items-center rounded-md border border-border/60")
              .children(DeviceIcons.smartphone(h)),
            h.div
              .class("flex min-w-0 flex-1 flex-col")
              .children(
                h.span
                  .attr("dir", "auto")
                  .class("truncate text-sm font-medium text-foreground")
                  .children(device.name),
                h.span
                  .class("flex min-w-0 gap-1 text-xs text-muted-foreground")
                  .children(
                    h.span.attr("dir", "auto").class("truncate").children(hostLabel(device.hostId)),
                    h.span
                      .class("shrink-0")
                      .children(
                        `· ${device.version} ${
                          device.physical
                            ? `· ${m(msg({ context: "physical device, not a simulator" })`Physical`)} `
                            : ""
                        }· ${
                          device.booted
                            ? m(msg({ context: "device state" })`Running`)
                            : m(msg({ context: "device state" })`Stopped`)
                        }`,
                      ),
                  ),
              ),
            device.booted && !device.physical
              ? Button(h, {
                  variant: "outline",
                  size: "icon-sm",
                  disabled: stopping || opening === key,
                  onPress: DevicePanelMessage.PressedStopDevice({ key }),
                })
                  .attr("aria-label", m(msg`Stop ${{ name: device.name }}`))
                  .attr("title", m(msg({ context: "verb, powers off a running device" })`Stop`))
                  .children(stopping ? Spinner(h, { size: 12, resolve: m }) : DeviceIcons.square(h))
              : null,
            Button(h, {
              variant: "outline",
              size: "sm",
              disabled: opening !== null || stopping,
              onPress: DevicePanelMessage.PressedOpenDevice({ key }),
            })
              .attr(
                "aria-label",
                device.booted
                  ? m(msg`Open ${{ name: device.name }}`)
                  : m(msg`Start ${{ name: device.name }}`),
              )
              .children(
                opening === key
                  ? Spinner(h, { size: 12, resolve: m })
                  : device.booted
                    ? DeviceIcons.arrowUpRight(h)
                    : DeviceIcons.play(h),
                device.booted
                  ? m(msg({ context: "verb, opens a running device" })`Open`)
                  : m(msg({ context: "verb, boots a device" })`Start`),
              ),
          );
      };

      const list = h.div
        .class(
          "scrollbar-gutter-both flex size-full flex-col overflow-y-auto px-5 py-8 text-sm text-muted-foreground",
        )
        .children(
          h.div
            .class(
              "mx-auto flex w-full max-w-xl flex-col gap-6",
              grouped.length === 0 ? "my-auto items-center text-center" : "",
            )
            .children(
              grouped.length === 0
                ? [
                    h.span.key("icon").class("opacity-60").children(DeviceIcons.smartphone(h, 24)),
                    h.p
                      .key("empty")
                      .attr("tabindex", state?.hostStatus === "failed" ? "0" : undefined)
                      .class(
                        "max-h-32 w-full max-w-sm overflow-y-auto whitespace-pre-line break-words",
                      )
                      .children(
                        state?.hostStatus === "failed"
                          ? (state.hostStatusDetail ?? m(msg("The device hub failed to start.")))
                          : m(msg("No simulators or emulators were found on this environment.")),
                      ),
                  ]
                : null,
              hostReady && grouped.length > 0
                ? h.div.class("w-full space-y-6 text-left").children(
                    grouped.map((group) =>
                      h.section
                        .key(group.kind)
                        .class("space-y-3")
                        .children(
                          h.div
                            .class("flex items-center gap-2 text-sm text-muted-foreground")
                            .children(
                              DeviceIcons.smartphone(h),
                              h.h3
                                .class("font-medium")
                                .children(
                                  group.kind === "running"
                                    ? m(msg({ context: "device state" })`Running`)
                                    : group.devices.some((device) => device.physical)
                                      ? group.kind === "ios"
                                        ? m(msg("iOS Devices"))
                                        : m(msg("Android Devices"))
                                      : group.kind === "ios"
                                        ? m(msg("iOS Simulators"))
                                        : m(msg("Android Emulators")),
                                ),
                            ),
                          h.div
                            .class(
                              "divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60 bg-card",
                            )
                            .children(group.devices.map(deviceRow)),
                        ),
                    ),
                  )
                : null,
              hostReady &&
                state !== null &&
                !isAndroidDiscoveryUncertain(state) &&
                !state.devices.some((device) => device.platform === "android") &&
                !unavailablePlatforms.some((platform) => platform.platform === "android")
                ? h.p
                    .class("max-w-sm text-xs")
                    .children(
                      m(
                        msg(
                          "No Android virtual devices found. Create one in Android Studio's Device Manager, then refresh.",
                        ),
                      ),
                    )
                : null,
              loaded && !hostBusy
                ? h.div
                    .class(
                      "flex flex-wrap gap-2",
                      grouped.length > 0 ? "self-start" : "self-center",
                    )
                    .children(
                      Button(h, {
                        variant: "outline",
                        size: "sm",
                        disabled: model.listing,
                        onPress: DevicePanelMessage.PressedRefresh(),
                      }).children(m(msg("Refresh devices"))),
                      stoppable.length > 0
                        ? Button(h, {
                            variant: "outline",
                            size: "sm",
                            disabled: stoppable.every((device) =>
                              model.stopping.includes(deviceKey(device)),
                            ),
                            onPress: DevicePanelMessage.PressedStopAll(),
                          }).children(m(msg("Stop all devices")))
                        : null,
                    )
                : null,
            ),
        );

      const body =
        active !== null && state !== null
          ? DeviceWorkspace(h, {
              key: `${threadId}\u0000${deviceKey(active)}`,
              props: {
                viewKey: `${threadId}\u0000${deviceKey(active)}`,
                device: active,
                hostLabel: hostLabel(active.hostId),
                hostKind: state.hosts.find((host) => host.id === active.hostId)?.kind ?? null,
                hostDiagnostics:
                  diagnostics.find((diagnostic) => diagnostic.hostId === active.hostId)?.detail ??
                  null,
                hubBasePath: state.hubBasePath,
              },
              onEmit: (event) =>
                event._tag === "RequestedClose"
                  ? DevicePanelMessage.RequestedCloseWorkspace()
                  : DevicePanelMessage.RequestedPowerOffWorkspace(),
            })
          : loading
            ? DeviceLoading(h, {
                name: openingDevice?.name ?? m(msg("Devices")),
                description: openingDevice
                  ? `${hostLabel(openingDevice.hostId)} · ${openingDevice.version}`
                  : "",
                stage: "opening",
                message:
                  loadError ??
                  (openingDevice
                    ? openingDevice.booted
                      ? m(msg("Opening device…"))
                      : m(msg("Starting device…"))
                    : state?.hostStatus === "installing"
                      ? (state.hostStatusDetail ?? m(msg("Installing device support…")))
                      : m(msg("Finding devices…"))),
                error: loadError !== null,
                m,
                action:
                  loadError !== null
                    ? Button(h, {
                        size: "sm",
                        variant: "outline",
                        onPress: DevicePanelMessage.PressedRetryState(),
                      }).children(m(msg("Retry")))
                    : null,
              })
            : list;

      return h.section
        .attr("aria-label", m(msg("Devices")))
        .class("relative flex size-full min-h-0 flex-1 flex-col bg-background text-foreground")
        .children(header, h.div.class("relative flex min-h-0 flex-1").children(body));
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(OpenDevice.layer, StopDevices.layer, PowerOffDevice.layer, ListDevices.layer),
    ),
  );
