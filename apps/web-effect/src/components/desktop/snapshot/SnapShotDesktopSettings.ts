import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  type ClientSettingsPatch,
  DesktopSnapShotSetupAction,
  DesktopSnapShotState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import { Button, Kbd, Settings, Switch } from "../../../ui/index.ts";
import * as SnapShots from "./SnapShots.ts";

const Message = UiSchema.TaggedEnum({
  ReceivedSettings: {
    enabled: Schema.Boolean,
    includeAccessibility: Schema.Boolean,
  },
  ReceivedState: { state: DesktopSnapShotState },
  ToggledEnabled: {},
  ToggledAccessibility: {},
  PressedSetup: { action: DesktopSnapShotSetupAction },
  Settled: { state: Schema.NullOr(DesktopSnapShotState) },
  Failed: { message: Schema.String },
});
type Message = typeof Message.Type;

class SaveSettings extends Command.Service<SaveSettings>()("t3/snapShot/SaveSettings", {
  args: {
    enabled: Schema.optional(Schema.Boolean),
    includeAccessibility: Schema.optional(Schema.Boolean),
    /** Asks the OS for the permissions the capture needs before turning it on. */
    requestPermissions: Schema.Boolean,
  },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const snapShots = yield* SnapShots.SnapShots;
      return ({ enabled, includeAccessibility, requestPermissions }) =>
        Effect.gen(function* () {
          if (requestPermissions) {
            yield* snapShots.requestPermissions(includeAccessibility === true);
          }
          const patch: ClientSettingsPatch = {
            ...(enabled === undefined ? {} : { snapShotEnabled: enabled }),
            ...(includeAccessibility === undefined
              ? {}
              : { snapShotIncludeAccessibility: includeAccessibility }),
          };
          yield* core.updateClientSettings(patch);
          return Message.Settled({ state: yield* snapShots.read });
        }).pipe(
          Effect.catch((error) => Effect.succeed(Message.Failed({ message: error.message }))),
        );
    }),
  );
}

class RunSetup extends Command.Service<RunSetup>()("t3/snapShot/RunSetup", {
  args: { action: DesktopSnapShotSetupAction },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const snapShots = yield* SnapShots.SnapShots;
      return ({ action }) =>
        Effect.gen(function* () {
          yield* snapShots.setup(action);
          return Message.Settled({ state: yield* snapShots.read });
        }).pipe(
          Effect.catch((error) => Effect.succeed(Message.Failed({ message: error.message }))),
        );
    }),
  );
}

/** apps/web's snapShotStatus, for the states the desktop reports on every platform. */
function statusText(
  state: DesktopSnapShotState | null,
  enabled: boolean,
  m: MFunctionType,
): string {
  if (!state) return m(msg("Checking snapshots…"));
  if (state.mode === "unavailable")
    return state.message ?? m(msg("Not supported on this platform."));
  if (!enabled) return m(msg("Turn this on to set up snapshots."));
  if (state.message) return m(msg("Capture needs attention"));
  if (state.shortcutPending) return m(msg("Waiting for shortcut permission"));
  if (state.shortcutVerified) return m(msg("Ready to capture"));
  if (state.shortcutRegistered)
    return state.shortcutLabel ? m(msg("Ready to capture")) : m(msg("Shortcut saved"));
  return m(msg("Finish shortcut setup"));
}

/** apps/web's snapShotShortcutStatus. */
function shortcutStatus(state: DesktopSnapShotState | null, m: MFunctionType): string | null {
  if (!state) return null;
  if (state.linuxBackend === "hyprland") return state.shortcutMessage;
  if (state.shortcutPending) return m(msg("Approve the shortcut permission prompt to continue."));
  if (state.shortcutRegistered) return state.mode === "portal" ? null : m(msg("Shortcut saved."));
  return state.shortcutMessage;
}

/**
 * apps/web's SnapShot settings in the desktop app: turn capture on, grant macOS its
 * permissions, and see the shortcut the desktop registered.
 */
export const SnapShotDesktopSettings = Html.component({
  name: "SnapShotDesktopSettings",
  props: Schema.Struct({}),
  model: Schema.Struct({
    enabled: Schema.Boolean,
    includeAccessibility: Schema.Boolean,
    state: Schema.NullOr(DesktopSnapShotState),
    busy: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: Message,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      enabled: false,
      includeAccessibility: false,
      state: null,
      busy: false,
      error: null,
    }),
    update: {
      ReceivedSettings: ($, { enabled, includeAccessibility }) =>
        $.evolve({ enabled, includeAccessibility }),
      ReceivedState: ($, { state }) => $.evolve({ state }),
      ToggledEnabled: ($) => {
        const enabled = !$.model.enabled;
        return $.evolve({ busy: true, error: null }).run(
          SaveSettings.make({
            enabled,
            includeAccessibility: $.model.includeAccessibility,
            // Turning it on asks macOS for Screen Recording, as apps/web's setup does.
            requestPermissions: enabled && $.model.state?.mode === "direct",
          }),
        );
      },
      ToggledAccessibility: ($) => {
        const includeAccessibility = !$.model.includeAccessibility;
        return $.evolve({ busy: true, error: null }).run(
          SaveSettings.make({
            includeAccessibility,
            requestPermissions: includeAccessibility && $.model.enabled,
          }),
        );
      },
      PressedSetup: ($, { action }) =>
        $.evolve({ busy: true, error: null }).run(RunSetup.make({ action })),
      Settled: ($, { state }) => $.evolve({ busy: false, ...(state === null ? {} : { state }) }),
      Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    },
    subscriptions: () => [
      Subscription.make(
        "snap-shot-settings",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.clientSettings.pipe(
              Stream.map((settings) =>
                Message.ReceivedSettings({
                  enabled: settings.snapShotEnabled,
                  includeAccessibility: settings.snapShotIncludeAccessibility,
                }),
              ),
            ),
          ),
        ),
      ),
      Subscription.make(
        "snap-shot-state",
        Stream.unwrap(
          Effect.map(SnapShots.SnapShots, (snapShots) =>
            snapShots.state.pipe(
              Stream.map((state) => Message.ReceivedState({ state })),
              Stream.catch((error) => Stream.succeed(Message.Failed({ message: error.message }))),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const state = model.state;
      const available = state !== null && state.mode !== "unavailable";
      const permissions = state?.macPermissions;
      const permissionRow = (
        id: string,
        title: string,
        description: string,
        granted: boolean,
        action: DesktopSnapShotSetupAction,
      ) =>
        Settings.Row(h, {
          id,
          title,
          description,
          control: granted
            ? h.span
                .class("text-xs text-muted-foreground")
                .children(m(msg("Allowed", { $context: "permission status" })))
            : Button(h, {
                size: "xs",
                variant: "outline",
                disabled: model.busy,
                onPress: Message.PressedSetup({ action }),
              }).children(m(msg("Allow", { $context: "verb, grant a permission" }))),
        });
      const canRetryShortcut =
        state !== null &&
        !state.shortcutRegistered &&
        !state.shortcutPending &&
        state.shortcutCanRetry !== false;
      return Settings.Page(h).children(
        Settings.Section(h, {
          id: "snap-shot",
          title: m(msg("SnapShots")),
          headerAction: null,
          children: [
            Settings.Row(h, {
              id: "snap-shot-enabled",
              title: m(msg("SnapShots")),
              description:
                state?.mode === "portal" && state.linuxBackend === "picker"
                  ? m(msg("Automatic capture isn't available here. Choose a window instead."))
                  : m(msg("Capture a window and attach it to your current draft.")),
              status: model.error ?? statusText(state, model.enabled, m),
              control: Switch(h, {
                checked: model.enabled,
                disabled: !available || model.busy,
                label: m(msg("Enable snapshots")),
                onToggle: Message.ToggledEnabled(),
              }),
            }),
            model.enabled && permissions
              ? permissionRow(
                  "snap-shot-screen-recording",
                  m(msg("Screen Recording")),
                  m(msg("Capture the window you're using.")),
                  permissions.screenRecording,
                  "allow-screen-recording",
                )
              : null,
            model.enabled && permissions
              ? permissionRow(
                  "snap-shot-accessibility-permission",
                  m(msg("Accessibility")),
                  model.includeAccessibility
                    ? m(msg("Include text and controls from the captured app."))
                    : m(msg("Optional. Include text and controls from the captured app.")),
                  permissions.accessibility,
                  "allow-accessibility",
                )
              : null,
            model.enabled && available
              ? Settings.Row(h, {
                  id: "snap-shot-accessibility",
                  title: m(msg("Include app text")),
                  description: m(
                    msg("Include text and controls when the app makes them available."),
                  ),
                  control: Switch(h, {
                    checked: model.includeAccessibility,
                    disabled: model.busy,
                    label: m(msg("Include app text in snapshots")),
                    onToggle: Message.ToggledAccessibility(),
                  }),
                })
              : null,
            model.enabled && available && state
              ? Settings.Row(h, {
                  id: "snap-shot-shortcut",
                  title: m(msg("Capture shortcut")),
                  description:
                    state.linuxBackend === "picker"
                      ? m(msg("Choose a window to capture from any app."))
                      : m(msg("Capture the window you're using without switching apps.")),
                  status: shortcutStatus(state, m) ?? undefined,
                  control: h.div.class("flex items-center gap-2").children(
                    state.shortcutLabel
                      ? Kbd(h, { variant: "outline" }).children(state.shortcutLabel)
                      : null,
                    canRetryShortcut
                      ? Button(h, {
                          size: "xs",
                          variant: "ghost",
                          disabled: model.busy,
                          onPress: Message.PressedSetup({ action: "retry-shortcut" }),
                        }).children(
                          state.mode === "portal"
                            ? m(msg("Shortcut permissions"))
                            : m(msg("Try again")),
                        )
                      : null,
                  ),
                })
              : null,
          ],
        }),
      );
    },
  })
  .pipe(Component.provide(Layer.mergeAll(SaveSettings.layer, RunSetup.layer)));
