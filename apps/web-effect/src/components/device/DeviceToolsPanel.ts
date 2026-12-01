import { Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  DeviceActionInput,
  DeviceDetail,
  DevicePermission,
  DeviceSummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DeviceApi from "../../services/DeviceApi.ts";
import { Button, Input, NativeSelect, SegmentedControl, Spinner, Switch } from "../../ui/index.ts";
import { DeviceIcons } from "./deviceIcons.ts";
import { appendDeviceEventLog, deviceEventLog } from "./deviceHubApi.ts";

export const DeviceToolsPanelProps = Schema.Struct({
  device: DeviceSummary,
  detail: Schema.NullOr(DeviceDetail),
  foregroundApp: Schema.NullOr(Schema.String),
  pending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  hostDiagnostics: Schema.NullOr(Schema.String),
  axOverlay: Schema.Boolean,
  hubBasePath: Schema.String,
});
export type DeviceToolsPanelProps = typeof DeviceToolsPanelProps.Type;

const EventLogEntry = Schema.Struct({
  id: Schema.Number,
  timestamp: Schema.String,
  kind: Schema.String,
  summary: Schema.String,
});

const Field = Schema.Literals(["url", "launch", "latitude", "longitude", "permissionApp", "push"]);

export const DeviceToolsPanelModel = Schema.Struct({
  fields: Schema.Record(Field, Schema.String),
  permission: DevicePermission,
  eventLogOpen: Schema.Boolean,
  eventLog: Schema.Array(EventLogEntry),
});
export type DeviceToolsPanelModel = typeof DeviceToolsPanelModel.Type;

const ActionType = Schema.Literals([
  "setAppearance",
  "setTextSize",
  "setToggle",
  "setLiquidGlass",
  "setColorFilter",
  "setOrientation",
  "setLocation",
  "clearLocation",
  "setPermission",
  "openUrl",
  "launchApp",
  "terminateApp",
  "sendPush",
]);

export const DeviceToolsPanelMessage = UiSchema.TaggedEnum({
  UpdatedField: { field: Field, value: Schema.String },
  PickedPermission: { permission: DevicePermission },
  /** A control asked for an action; `body` is the action without its device target. */
  PressedAction: { type: ActionType, body: Schema.Record(Schema.String, Schema.Unknown) },
  SubmittedField: { field: Schema.Literals(["url", "launch", "push"]) },
  PickedLocationPreset: { latitude: Schema.Number, longitude: Schema.Number },
  PressedSetLocation: {},
  PressedClearLocation: {},
  PressedPermission: { decision: Schema.Literals(["grant", "revoke", "reset"]) },
  ToggledAxOverlay: { enabled: Schema.Boolean },
  ToggledEventLog: {},
  ReceivedEventLog: { entries: Schema.Array(EventLogEntry), reset: Schema.Boolean },
  PressedClose: {},
});
export type DeviceToolsPanelMessage = typeof DeviceToolsPanelMessage.Type;

export const DeviceToolsPanelEvents = UiSchema.TaggedEnum({
  RequestedAction: { action: DeviceActionInput },
  RequestedAxOverlay: { enabled: Schema.Boolean },
  RequestedClose: {},
});
export type DeviceToolsPanelEvents = typeof DeviceToolsPanelEvents.Type;

const TEXT_SIZES = [
  { value: "small", label: msg("Small") },
  { value: "default", label: msg("Default") },
  { value: "large", label: msg("Large") },
  { value: "extra-large", label: msg("Extra large") },
] as const;

const COLOR_FILTERS = [
  { value: "none", label: msg("None") },
  { value: "grayscale", label: msg("Grayscale") },
  { value: "red-green", label: msg("Red / green (protanopia)") },
  { value: "green-red", label: msg("Green / red (deuteranopia)") },
  { value: "blue-yellow", label: msg("Blue / yellow (tritanopia)") },
] as const;

const ORIENTATIONS = [
  { value: "portrait", label: msg("Portrait") },
  { value: "landscape_left", label: msg("Landscape left") },
  { value: "portrait_upside_down", label: msg("Upside down") },
  { value: "landscape_right", label: msg("Landscape right") },
] as const;

const IOS_PERMISSIONS: ReadonlyArray<{ value: DevicePermission; label: string }> = [
  { value: "camera", label: msg("Camera") },
  { value: "microphone", label: msg("Microphone") },
  { value: "photos", label: msg("Photos") },
  { value: "contacts", label: msg("Contacts") },
  { value: "calendar", label: msg("Calendar") },
  { value: "reminders", label: msg("Reminders") },
  { value: "location", label: msg("Location") },
  { value: "notifications", label: msg("Notifications") },
  { value: "motion", label: msg("Motion") },
  { value: "media-library", label: msg("Media library") },
  { value: "faceid", label: msg("Face ID") },
];

const ANDROID_PERMISSIONS: ReadonlyArray<{ value: DevicePermission; label: string }> = [
  { value: "camera", label: msg("Camera") },
  { value: "microphone", label: msg("Microphone") },
  { value: "photos", label: msg("Photos") },
  { value: "contacts", label: msg("Contacts") },
  { value: "calendar", label: msg("Calendar") },
  { value: "location", label: msg("Location") },
  { value: "notifications", label: msg("Notifications") },
  { value: "motion", label: msg("Physical activity") },
];

const LOCATION_PRESETS = [
  {
    label: msg("San Francisco", { $context: "city name" }),
    latitude: 37.7749,
    longitude: -122.4194,
  },
  { label: msg("New York", { $context: "city name" }), latitude: 40.7128, longitude: -74.006 },
  { label: msg("London", { $context: "city name" }), latitude: 51.5074, longitude: -0.1278 },
  { label: msg("Stockholm", { $context: "city name" }), latitude: 59.3293, longitude: 18.0686 },
  { label: msg("Tokyo", { $context: "city name" }), latitude: 35.6762, longitude: 139.6503 },
] as const;

const emit = (
  props: DeviceToolsPanelProps,
  type: typeof ActionType.Type,
  body: Record<string, unknown>,
) =>
  DeviceToolsPanelEvents.RequestedAction({
    action: {
      ...body,
      type,
      hostId: props.device.hostId,
      deviceId: props.device.id,
    } as DeviceActionInput,
  });

const locationOf = (fields: DeviceToolsPanelModel["fields"]) => {
  const latitude = Number(fields.latitude);
  const longitude = Number(fields.longitude);
  const valid =
    fields.latitude.trim() !== "" &&
    fields.longitude.trim() !== "" &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180;
  return valid ? { latitude, longitude } : null;
};

const permissionApp = (model: DeviceToolsPanelModel, props: DeviceToolsPanelProps) =>
  model.fields.permissionApp.trim() || (props.foregroundApp ?? "");

export const DeviceToolsPanel = Html.component({
  name: "DeviceToolsPanel",
  props: DeviceToolsPanelProps,
  model: DeviceToolsPanelModel,
  message: DeviceToolsPanelMessage,
  events: DeviceToolsPanelEvents,
  reads: { i18n: I18n },
}).make({
  init: () => ({
    fields: { url: "", launch: "", latitude: "", longitude: "", permissionApp: "", push: "" },
    permission: "camera",
    eventLogOpen: false,
    eventLog: [],
  }),
  update: {
    UpdatedField: ($, { field, value }) =>
      $.evolve({ fields: (fields) => ({ ...fields, [field]: value }) }),
    PickedPermission: ($, { permission }) => $.evolve({ permission }),
    PressedAction: ($, { type, body }) => $.emit(emit($.props, type, body)),
    SubmittedField: ($, { field }) => {
      const value = $.model.fields[field].trim();
      if (!value) return $.model;
      const app = $.props.foregroundApp;
      const event =
        field === "url"
          ? emit($.props, "openUrl", { url: value })
          : field === "launch"
            ? emit($.props, "launchApp", { appId: value })
            : app
              ? emit($.props, "sendPush", { appId: app, payload: value })
              : null;
      if (event === null) return $.model;
      return $.evolve({ fields: (fields) => ({ ...fields, [field]: "" }) }).emit(event);
    },
    PickedLocationPreset: ($, { latitude, longitude }) =>
      $.evolve({
        fields: (fields) => ({
          ...fields,
          latitude: String(latitude),
          longitude: String(longitude),
        }),
      }).emit(emit($.props, "setLocation", { latitude, longitude })),
    PressedSetLocation: ($) => {
      const location = locationOf($.model.fields);
      return location ? $.emit(emit($.props, "setLocation", location)) : $.model;
    },
    PressedClearLocation: ($) =>
      $.evolve({ fields: (fields) => ({ ...fields, latitude: "", longitude: "" }) }).emit(
        emit($.props, "clearLocation", {}),
      ),
    PressedPermission: ($, { decision }) => {
      const appId = permissionApp($.model, $.props);
      return appId
        ? $.emit(
            emit($.props, "setPermission", { appId, permission: $.model.permission, decision }),
          )
        : $.model;
    },
    ToggledAxOverlay: ($, { enabled }) =>
      $.emit(DeviceToolsPanelEvents.RequestedAxOverlay({ enabled })),
    ToggledEventLog: ($) => $.evolve({ eventLogOpen: (open) => !open }),
    ReceivedEventLog: ($, { entries, reset }) =>
      $.evolve({ eventLog: (log) => appendDeviceEventLog(log, entries, reset) }),
    PressedClose: ($) => $.emit(DeviceToolsPanelEvents.RequestedClose()),
  },
  // The log streams only while its section is open.
  subscriptions: ({ props, model }) => {
    const { hostId, id: deviceId, platform } = props.device;
    return [
      model.eventLogOpen &&
        platform === "ios" &&
        Subscription.make("event-log", [hostId, deviceId, props.hubBasePath], () =>
          Stream.unwrap(
            Effect.map(DeviceApi.DeviceApi, (api) =>
              Stream.unwrap(
                api
                  .hubAccess({ hostId, hubBasePath: props.hubBasePath })
                  .pipe(Effect.map((access) => deviceEventLog({ access, platform, deviceId }))),
              ),
            ),
          ).pipe(
            Stream.map(({ entries, reset }) =>
              DeviceToolsPanelMessage.ReceivedEventLog({ entries: [...entries], reset }),
            ),
            Stream.catchCause(() => Stream.empty),
          ),
        ),
    ];
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const settings = props.detail?.settings;
    const isIos = props.device.platform === "ios";
    const disabled = props.pending || props.detail === null;
    const action = (type: typeof ActionType.Type, body: Record<string, unknown>) =>
      DeviceToolsPanelMessage.PressedAction({ type, body });

    const Section = (title: string, ...children: ReadonlyArray<unknown>) =>
      h.section
        .class("flex flex-col gap-2 border-b px-3 py-2.5 last:border-b-0")
        .children(
          h.h3.class("text-xs font-medium text-muted-foreground").children(title),
          ...(children as never[]),
        );
    const Row = (label: string, control: unknown) =>
      h.div
        .class("flex min-h-7 items-center justify-between gap-3")
        .children(
          h.span.class("shrink-0 text-xs text-muted-foreground").children(label),
          h.div.class("flex min-w-0 items-center justify-end").children(control as never),
        );
    const SwitchRow = (
      label: string,
      checked: boolean | undefined,
      setting:
        | "reduceMotion"
        | "increaseContrast"
        | "reduceTransparency"
        | "showBorders"
        | "voiceOver"
        | "networkEnabled",
    ) =>
      Row(
        label,
        Switch(h, {
          size: "sm",
          label,
          checked: checked ?? false,
          disabled: disabled || checked === undefined,
          onCheckedChange: (value) => action("setToggle", { setting, value }),
        }),
      );
    const Choice = <V extends string>(
      label: string,
      value: V | null,
      options: ReadonlyArray<{ readonly value: V; readonly label: string }>,
      onChange: (value: V) => DeviceToolsPanelMessage,
      placeholder: string = m(msg("Unknown")),
    ) =>
      NativeSelect(h, {
        label,
        value: (value ?? "") as V,
        size: "sm",
        width: "w-40",
        disabled,
        options: [
          ...(value === null ? [{ value: "" as V, label: placeholder }] : []),
          ...options.map((option) => ({ value: option.value, label: m(option.label) })),
        ],
        onChange: (next) => (next === "" || next === value ? undefined : onChange(next)),
      });
    const TextField = (field: typeof Field.Type, placeholder: string, fieldDisabled = disabled) =>
      Input(h, {
        value: model.fields[field],
        size: "sm",
        width: "min-w-0 flex-1",
        disabled: fieldDisabled,
        onUpdate: (value) => DeviceToolsPanelMessage.UpdatedField({ field, value }),
      })
        .attr("placeholder", placeholder)
        .attr("aria-label", placeholder)
        .class("font-mono");
    const SubmitRow = (
      field: "url" | "launch" | "push",
      placeholder: string,
      label: string,
      rowDisabled = disabled,
    ) =>
      h.form
        .class("flex gap-1.5")
        .on("submit", () => DeviceToolsPanelMessage.SubmittedField({ field }), {
          preventDefault: true,
        })
        .children(
          TextField(field, placeholder, rowDisabled),
          Button(h, {
            type: "submit",
            size: "xs",
            variant: "outline",
            disabled: rowDisabled || model.fields[field].trim().length === 0,
          }).children(label),
        );

    const location = locationOf(model.fields);
    const appId = permissionApp(model, props);
    const foreground = props.foregroundApp;

    return h.div
      .class(
        "absolute inset-y-0 right-0 z-30 flex w-full max-w-72 min-h-0 flex-col border-l border-border bg-background text-sm shadow-lg @[700px]:static @[700px]:w-72 @[700px]:shrink-0 @[700px]:shadow-none",
      )
      .children(
        h.div.class("flex h-9 shrink-0 items-center gap-2 border-b px-3").children(
          h.span.class("font-medium").children(m(msg("Tools"))),
          props.pending ? Spinner(h, { size: 12, resolve: m }) : null,
          Button(h, {
            size: "icon-xs",
            variant: "ghost-muted",
            onPress: DeviceToolsPanelMessage.PressedClose(),
          })
            .attr("aria-label", m(msg("Close tools")))
            .class("ml-auto")
            .children(DeviceIcons.x(h, 14)),
        ),
        h.div.class("min-h-0 flex-1 overflow-y-auto").children(
          props.error
            ? h.p
                .class("border-b bg-destructive/10 px-3 py-2 text-xs text-destructive")
                .children(props.error)
            : null,
          props.detail === null && !props.error
            ? h.div
                .class("flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground")
                .children(Spinner(h, { size: 12, resolve: m }), m(msg("Reading device settings…")))
            : null,
          props.hostDiagnostics
            ? Section(
                m(msg("Host diagnostics")),
                h.p
                  .class("whitespace-pre-line text-xs text-muted-foreground")
                  .children(props.hostDiagnostics),
              )
            : null,
          Section(
            m(msg("App", { $context: "section heading for the foreground app" })),
            Row(
              m(msg("Foreground", { $context: "the app currently in the foreground" })),
              h.span.class("truncate font-mono text-xs").children(foreground ?? "-"),
            ),
            foreground
              ? h.div.class("flex gap-1.5").children(
                  Button(h, {
                    size: "xs",
                    variant: "outline",
                    disabled,
                    onPress: action("terminateApp", { appId: foreground }),
                  }).children(m(msg("Terminate"))),
                  Button(h, {
                    size: "xs",
                    variant: "outline",
                    disabled,
                    onPress: action("launchApp", { appId: foreground }),
                  }).children(m(msg("Relaunch"))),
                )
              : null,
            SubmitRow(
              "url",
              m(msg("https://… or myapp://")),
              m(msg("Open", { $context: "verb, opens a URL" })),
            ),
            SubmitRow(
              "launch",
              isIos ? m(msg("Bundle ID to launch")) : m(msg("Package name to launch")),
              m(msg("Launch", { $context: "verb, launches an app" })),
            ),
          ),
          Section(
            isIos ? m(msg("Simulator")) : m(msg("Emulator")),
            Row(
              m(msg("Appearance")),
              SegmentedControl(h, {
                key: "appearance",
                label: m(msg("Appearance")),
                value: settings?.appearance ?? ("" as "light"),
                size: "sm",
                disabled,
                options: [
                  { value: "light", label: m(msg("Light", { $context: "appearance mode" })) },
                  { value: "dark", label: m(msg("Dark", { $context: "appearance mode" })) },
                ],
                onChange: (value) => action("setAppearance", { value }),
              }),
            ),
            Row(
              m(msg("Text size")),
              Choice(m(msg("Text size")), settings?.textSize ?? null, TEXT_SIZES, (value) =>
                action("setTextSize", { value }),
              ),
            ),
            isIos
              ? [
                  Row(
                    "Liquid Glass",
                    SegmentedControl(h, {
                      key: "liquid-glass",
                      label: "Liquid Glass",
                      value: settings?.liquidGlass ?? ("" as "clear"),
                      size: "sm",
                      disabled: disabled || settings?.liquidGlass === undefined,
                      options: [
                        {
                          value: "clear",
                          label: m(msg("Clear", { $context: "Liquid Glass style" })),
                        },
                        {
                          value: "tinted",
                          label: m(msg("Tinted", { $context: "Liquid Glass style" })),
                        },
                      ],
                      onChange: (value) => action("setLiquidGlass", { value }),
                    }),
                  ),
                  Row(
                    m(msg("Color filter")),
                    Choice(
                      m(msg("Color filter")),
                      settings?.colorFilter ?? null,
                      COLOR_FILTERS,
                      (value) => action("setColorFilter", { value }),
                    ),
                  ),
                ]
              : Row(
                  m(msg("Orientation")),
                  Choice(
                    m(msg("Orientation")),
                    null,
                    ORIENTATIONS,
                    (value) => action("setOrientation", { value }),
                    m(msg("Rotate to…")),
                  ),
                ),
            SwitchRow(m(msg("Reduce Motion")), settings?.reduceMotion, "reduceMotion"),
            isIos
              ? [
                  SwitchRow(
                    m(msg("Increase Contrast")),
                    settings?.increaseContrast,
                    "increaseContrast",
                  ),
                  SwitchRow(
                    m(msg("Reduce Transparency")),
                    settings?.reduceTransparency,
                    "reduceTransparency",
                  ),
                  SwitchRow(m(msg("Show Borders")), settings?.showBorders, "showBorders"),
                  SwitchRow("VoiceOver", settings?.voiceOver, "voiceOver"),
                ]
              : SwitchRow(m(msg("Network")), settings?.networkEnabled, "networkEnabled"),
          ),
          Section(
            m(msg("Accessibility")),
            Row(
              m(msg("Overlay element frames")),
              Switch(h, {
                size: "sm",
                label: m(msg("Overlay element frames")),
                checked: props.axOverlay,
                onCheckedChange: (enabled) => DeviceToolsPanelMessage.ToggledAxOverlay({ enabled }),
              }),
            ),
          ),
          Section(
            m(msg("Location")),
            h.div
              .class("flex gap-1.5")
              .children(
                TextField("latitude", m(msg("Latitude"))).attr("inputmode", "decimal"),
                TextField("longitude", m(msg("Longitude"))).attr("inputmode", "decimal"),
              ),
            h.div.class("flex flex-wrap items-center gap-1.5").children(
              NativeSelect(h, {
                label: m(msg("Location preset")),
                value: "",
                size: "sm",
                width: "w-32",
                disabled,
                options: [
                  { value: "", label: m(msg("Preset…")) },
                  ...LOCATION_PRESETS.map((preset) => ({
                    value: preset.label,
                    label: m(preset.label),
                  })),
                ],
                onChange: (value) => {
                  const preset = LOCATION_PRESETS.find((candidate) => candidate.label === value);
                  return preset
                    ? DeviceToolsPanelMessage.PickedLocationPreset({
                        latitude: preset.latitude,
                        longitude: preset.longitude,
                      })
                    : undefined;
                },
              }),
              Button(h, {
                size: "xs",
                variant: "outline",
                disabled: disabled || location === null,
                onPress: DeviceToolsPanelMessage.PressedSetLocation(),
              }).children(m(msg("Set", { $context: "verb, applies the location" }))),
              isIos
                ? Button(h, {
                    size: "xs",
                    variant: "ghost",
                    disabled,
                    onPress: DeviceToolsPanelMessage.PressedClearLocation(),
                  }).children(m(msg("Clear", { $context: "verb, clears the location" })))
                : null,
            ),
          ),
          Section(
            m(msg("Permissions")),
            TextField("permissionApp", props.foregroundApp || m(msg("App ID"))),
            h.div.class("flex flex-wrap items-center gap-1.5").children(
              Choice(
                m(msg("Permission")),
                model.permission,
                isIos ? IOS_PERMISSIONS : ANDROID_PERMISSIONS,
                (permission) => DeviceToolsPanelMessage.PickedPermission({ permission }),
              ),
              Button(h, {
                size: "xs",
                variant: "outline",
                disabled: disabled || !appId,
                onPress: DeviceToolsPanelMessage.PressedPermission({ decision: "grant" }),
              }).children(m(msg("Grant"))),
              Button(h, {
                size: "xs",
                variant: "outline",
                disabled: disabled || !appId,
                onPress: DeviceToolsPanelMessage.PressedPermission({ decision: "revoke" }),
              }).children(m(msg("Revoke"))),
              isIos
                ? Button(h, {
                    size: "xs",
                    variant: "ghost",
                    disabled: disabled || !appId,
                    onPress: DeviceToolsPanelMessage.PressedPermission({ decision: "reset" }),
                  }).children(m(msg("Reset", { $context: "verb, resets the permission" })))
                : null,
            ),
          ),
          isIos
            ? Section(
                m(msg("Push notification")),
                SubmitRow(
                  "push",
                  m(msg("Alert text")),
                  m(msg("Send", { $context: "verb, sends a push notification" })),
                  disabled || !foreground,
                ),
                foreground
                  ? null
                  : h.p
                      .class("text-xs text-muted-foreground")
                      .children(m(msg("Open an app first."))),
              )
            : null,
          isIos ? EventLog(h, model, m) : null,
        ),
      );
  },
});

const EventLog = (
  h: Html.H<DeviceToolsPanelMessage>,
  model: DeviceToolsPanelModel,
  m: MFunctionType,
) =>
  h.div.children(
    h.button
      .attr("type", "button")
      .attr("aria-expanded", model.eventLogOpen ? "true" : "false")
      .class(
        "flex w-full cursor-pointer items-center gap-1.5 border-b px-3 py-2.5 text-left text-xs font-medium text-muted-foreground",
      )
      .on("click", () => DeviceToolsPanelMessage.ToggledEventLog())
      .children(
        m(msg("Event log")),
        h.span
          .class("ml-auto inline-flex", model.eventLogOpen ? "rotate-180" : "")
          .children(DeviceIcons.chevronDown(h, 14)),
      ),
    model.eventLogOpen
      ? h.ol
          .class("max-h-64 overflow-y-auto px-3 py-2 font-mono text-2xs leading-relaxed")
          .children(
            model.eventLog.length === 0
              ? h.li.class("text-muted-foreground").children(m(msg("No events yet.")))
              : model.eventLog.map((entry) =>
                  h.li
                    .key(String(entry.id))
                    .class("flex gap-2")
                    .children(
                      h.span
                        .class("shrink-0 text-muted-foreground")
                        .children(entry.timestamp.slice(11, 19)),
                      h.span.class("truncate").children(entry.summary),
                    ),
                ),
          )
      : null,
  );
