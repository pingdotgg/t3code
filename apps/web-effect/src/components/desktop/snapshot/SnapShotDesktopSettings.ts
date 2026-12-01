import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  type ClientSettingsPatch,
  DesktopCaptureConfigApplied,
  DesktopCaptureConfigPreview,
  DesktopSnapShotSetupAction,
  DesktopSnapShotShortcutAvailability,
  DesktopSnapShotState,
  isModifierPairShortcut,
  KeybindingShortcut,
  SnapShotShortcut,
} from "@t3tools/contracts";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import { Button, Kbd, Settings, Switch } from "../../../ui/index.ts";
import {
  commandLabel,
  currentPlatform,
  shortcutToKeybindingInput,
} from "../../settings/CoreKeybindingsLogic.ts";
import * as SnapShots from "./SnapShots.ts";
import {
  configChangeLines,
  formatSnapShotShortcutLabel,
  recorderStep,
  sameSnapShotShortcut,
  snapShotKeybindingConflict,
} from "./snapShotShortcut.ts";

const RecorderTarget = Schema.Literals(["settings", "config"]);
type RecorderTarget = typeof RecorderTarget.Type;

const ConfigFailure = Schema.Struct({
  message: Schema.String,
  detail: Schema.NullOr(Schema.String),
});

const ConfigPanel = Schema.Struct({
  open: Schema.Boolean,
  preview: Schema.NullOr(DesktopCaptureConfigPreview),
  result: Schema.NullOr(DesktopCaptureConfigApplied),
  error: Schema.NullOr(ConfigFailure),
  working: Schema.NullOr(Schema.Literals(["reading", "writing"])),
  /** Keys recorded for the config, as the desktop's binding syntax takes them. */
  keys: Schema.NullOr(Schema.String),
  customFile: Schema.Boolean,
});
type ConfigPanel = typeof ConfigPanel.Type;

const CLOSED_CONFIG: ConfigPanel = {
  open: false,
  preview: null,
  result: null,
  error: null,
  working: null,
  keys: null,
  customFile: false,
};

const Message = UiSchema.TaggedEnum({
  ReceivedSettings: {
    enabled: Schema.Boolean,
    includeAccessibility: Schema.Boolean,
    animations: Schema.Boolean,
    shortcut: SnapShotShortcut,
  },
  ReceivedKeybindings: {
    keybindings: Schema.Array(
      Schema.Struct({ command: Schema.String, shortcut: KeybindingShortcut }),
    ),
  },
  ReceivedState: { state: DesktopSnapShotState },
  ToggledEnabled: {},
  ToggledAccessibility: {},
  ToggledAnimations: {},
  PressedSetup: { action: DesktopSnapShotSetupAction },
  PressedCheckAgain: {},
  Settled: { state: Schema.NullOr(DesktopSnapShotState) },
  Failed: { message: Schema.String },
  PressedRecord: { target: RecorderTarget },
  FailedRecording: { message: Schema.String },
  PressedRecorderKey: {
    key: Schema.String,
    code: Schema.String,
    meta: Schema.Boolean,
    ctrl: Schema.Boolean,
    alt: Schema.Boolean,
    shift: Schema.Boolean,
    repeat: Schema.Boolean,
  },
  ReleasedRecorderKey: { code: Schema.String },
  BlurredRecorder: {},
  CheckedShortcut: {
    shortcut: SnapShotShortcut,
    availability: DesktopSnapShotShortcutAvailability,
  },
  PressedSaveShortcut: {},
  PressedCancelShortcut: {},
  ToggledConfig: {},
  PressedReadConfig: {
    chooseFile: Schema.Boolean,
    operation: Schema.Literals(["install", "remove"]),
  },
  ReadConfig: { preview: Schema.NullOr(DesktopCaptureConfigPreview) },
  PressedApplyConfig: {},
  AppliedConfig: {
    result: DesktopCaptureConfigApplied,
    state: Schema.NullOr(DesktopSnapShotState),
  },
  FailedConfig: { failure: ConfigFailure },
  PressedDismissPreview: {},
  PressedCopyBinding: {},
});
type Message = typeof Message.Type;

class SaveSettings extends Command.Service<SaveSettings>()("t3/snapShot/SaveSettings", {
  args: {
    enabled: Schema.optional(Schema.Boolean),
    includeAccessibility: Schema.optional(Schema.Boolean),
    animations: Schema.optional(Schema.Boolean),
    shortcut: Schema.optional(SnapShotShortcut),
    /** Asks the OS for the permissions the capture needs before turning it on. */
    requestPermissions: Schema.Boolean,
  },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const snapShots = yield* SnapShots.SnapShots;
      return ({ enabled, includeAccessibility, animations, shortcut, requestPermissions }) =>
        Effect.gen(function* () {
          if (requestPermissions) {
            yield* snapShots.requestPermissions(includeAccessibility === true);
          }
          const patch: ClientSettingsPatch = {
            ...(enabled === undefined ? {} : { snapShotEnabled: enabled }),
            ...(includeAccessibility === undefined
              ? {}
              : { snapShotIncludeAccessibility: includeAccessibility }),
            ...(animations === undefined ? {} : { snapShotAnimations: animations }),
            ...(shortcut === undefined ? {} : { snapShotShortcut: shortcut }),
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
  args: { action: Schema.NullOr(DesktopSnapShotSetupAction) },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const snapShots = yield* SnapShots.SnapShots;
      return ({ action }) =>
        Effect.gen(function* () {
          if (action !== null) yield* snapShots.setup(action);
          return Message.Settled({ state: yield* snapShots.read });
        }).pipe(
          Effect.catch((error) => Effect.succeed(Message.Failed({ message: error.message }))),
        );
    }),
  );
}

/** The desktop alone knows whether another app holds the keys. */
class CheckShortcut extends Command.Service<CheckShortcut>()("t3/snapShot/CheckShortcut", {
  args: { shortcut: SnapShotShortcut, locale: Schema.String },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const snapShots = yield* SnapShots.SnapShots;
      return ({ shortcut, locale }) =>
        snapShots.checkShortcut(shortcut).pipe(
          Effect.catch((error) =>
            Effect.succeed({
              available: false,
              message: error.message || messagesFor(locale)(msg("Could not check this shortcut.")),
            }),
          ),
          Effect.map((availability) => Message.CheckedShortcut({ shortcut, availability })),
        );
    }),
  );
}

class ConfigCommands extends Command.Service<ConfigCommands>()("t3/snapShot/Config", {
  args: {
    step: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("Read"),
        operation: Schema.Literals(["install", "remove"]),
        chooseFile: Schema.Boolean,
        keys: Schema.NullOr(Schema.String),
      }),
      Schema.Struct({ kind: Schema.Literal("Apply"), previewId: Schema.String }),
    ]),
    locale: Schema.String,
  },
  success: Message,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const snapShots = yield* SnapShots.SnapShots;
      return ({ step, locale }) => {
        const m = messagesFor(locale);
        if (step.kind === "Read") {
          return snapShots
            .previewConfig({
              operation: step.operation,
              chooseFile: step.chooseFile,
              ...(step.keys?.trim() ? { shortcut: step.keys.trim() } : {}),
            })
            .pipe(
              Effect.map((preview) => Message.ReadConfig({ preview })),
              Effect.catch((error) =>
                Effect.succeed(
                  Message.FailedConfig({
                    failure: {
                      message: m(msg("Couldn't prepare the changes. Check Advanced for help.")),
                      detail: error.message || null,
                    },
                  }),
                ),
              ),
            );
        }
        return Effect.gen(function* () {
          const result = yield* snapShots.applyConfig(step.previewId);
          const state = yield* snapShots.read.pipe(Effect.orElseSucceed(() => null));
          return Message.AppliedConfig({ result, state });
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              Message.FailedConfig({
                failure: {
                  message: m(msg("Couldn't save your shortcut. Review the changes and try again.")),
                  detail: error.message || null,
                },
              }),
            ),
          ),
        );
      };
    }),
  );
}

class CopyBinding extends Command.Service<CopyBinding>()("t3/snapShot/CopyBinding", {
  args: { text: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ text }) => core.copyText(text).pipe(Effect.ignore);
    }),
  );
}

/**
 * Pauses the registered capture shortcut while a shortcut records, so pressing the current keys
 * records them instead of capturing. The pause lifts when recording ends or the page goes.
 */
const holdShortcut = Stream.unwrap(
  Effect.map(SnapShots.SnapShots, (snapShots) =>
    Stream.callback<Message>((queue) =>
      Effect.acquireRelease(
        snapShots.suppressShortcut(true).pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error.message)),
        ),
        (failure) =>
          failure === null ? snapShots.suppressShortcut(false).pipe(Effect.ignore) : Effect.void,
      ).pipe(
        Effect.tap((failure) =>
          failure === null
            ? Effect.void
            : Effect.sync(() =>
                Queue.offerUnsafe(queue, Message.FailedRecording({ message: failure })),
              ),
        ),
      ),
    ),
  ),
);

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

/** apps/web's captureSetupBackend, for the Linux helpers. */
function linuxHelperBackend(state: DesktopSnapShotState): "gnome" | "kde" | "hyprland" | null {
  if (state.mode !== "portal") return null;
  if (state.linuxBackend === "kde") return "kde";
  if (state.linuxBackend === "hyprland") return "hyprland";
  if (state.linuxBackend === "picker" && state.gnomeExtension?.status === "unsupported") {
    return null;
  }
  if (state.linuxBackend === "gnome-extension" || state.gnomeExtension) return "gnome";
  return null;
}

const GNOME_ACCESS_COPY = {
  "not-installed": {
    title: msg("Install the extension"),
    description: msg(
      "The T3 Code GNOME extension lets you capture other windows and bring them into your draft. Sign out once after installing.",
    ),
  },
  "restart-required": {
    title: msg("Extension installed"),
    description: msg("Save your work, then sign out and back in. Your setup will be waiting here."),
  },
  "update-required": {
    title: msg("Update the extension"),
    description: msg("Install the update, then sign out and back in."),
  },
  "extensions-disabled": {
    title: msg("Allow GNOME extensions"),
    description: msg("Open GNOME Extensions and turn on extensions, then check again."),
  },
  disabled: {
    title: msg("Enable the extension"),
    description: msg("Enable T3 Code SnapShots to start capturing windows."),
  },
  enabled: {
    title: msg("Capture is ready"),
    description: msg("Next, choose your shortcut."),
  },
  unsupported: {
    title: msg("Automatic capture isn't available"),
    description: msg("Use Take snapshot from the command palette to choose a window."),
  },
  error: {
    title: msg("Couldn't set up the extension"),
    description: msg("Check T3 Code SnapShots in GNOME Extensions, then try again."),
  },
};

const MODEL = Schema.Struct({
  enabled: Schema.Boolean,
  includeAccessibility: Schema.Boolean,
  animations: Schema.Boolean,
  savedShortcut: Schema.NullOr(SnapShotShortcut),
  keybindings: Schema.Array(
    Schema.Struct({ command: Schema.String, shortcut: KeybindingShortcut }),
  ),
  state: Schema.NullOr(DesktopSnapShotState),
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  /** A shortcut recorded but not saved yet. */
  candidate: Schema.NullOr(SnapShotShortcut),
  recording: Schema.NullOr(RecorderTarget),
  heldCodes: Schema.Array(Schema.String),
  /** The desktop's answer for `candidate`; `availability` is null while it checks. */
  check: Schema.NullOr(
    Schema.Struct({
      shortcut: SnapShotShortcut,
      availability: Schema.NullOr(DesktopSnapShotShortcutAvailability),
    }),
  ),
  config: ConfigPanel,
});
type Model = typeof MODEL.Type;

const DEFAULT_CONFIG_SHORTCUT = parseKeybindingShortcut("Ctrl+Shift+2");

function shortcutChanged(model: Model): boolean {
  return (
    model.candidate !== null &&
    (model.savedShortcut === null ||
      !sameSnapShotShortcut(model.candidate, model.savedShortcut, currentPlatform()))
  );
}

function candidateConflict(model: Model): string | null {
  return model.candidate !== null && shortcutChanged(model)
    ? snapShotKeybindingConflict(model.candidate, model.keybindings, currentPlatform())
    : null;
}

function managedShortcut(state: DesktopSnapShotState | null): boolean {
  return state?.linuxBackend === "niri" || state?.linuxBackend === "hyprland";
}

type H = Html.H<Message>;

/** apps/web's useSnapShotShortcutRecorder button. */
function ShortcutRecorder(
  h: H,
  m: MFunctionType,
  model: Model,
  options: {
    readonly target: RecorderTarget;
    readonly shown: SnapShotShortcut | null;
    /** The desktop's own label for the registered shortcut, shown as is. */
    readonly label: string | null;
    readonly disabled: boolean;
    readonly allowModifierPairs: boolean;
  },
) {
  const { target, shown, label, disabled, allowModifierPairs } = options;
  const platform = currentPlatform();
  const recording = model.recording === target;
  const text = recording
    ? m(msg("Press shortcut…"))
    : label !== null
      ? label
      : shown === null
        ? m(msg("Change shortcut"))
        : !allowModifierPairs && isModifierPairShortcut(shown)
          ? m(msg("Choose shortcut"))
          : formatSnapShotShortcutLabel(shown, platform);
  // Pressing the button focuses it, so the keys that follow arrive here.
  return Button(h, {
    size: "xs",
    variant: recording ? "secondary" : "outline",
    disabled,
    onPress: Message.PressedRecord({ target }),
  })
    .key(`${target}-recorder`)
    .attr("data-keybinding-capture", "")
    .attr("aria-pressed", recording ? "true" : "false")
    .attr(
      "aria-label",
      shown === null
        ? m(msg("Change snapshot shortcut"))
        : m(
            msg("Record snapshot shortcut, currently {shortcut}", {
              shortcut: label ?? formatSnapShotShortcutLabel(shown, platform),
            }),
          ),
    )
    .on(
      "keydown",
      (press) =>
        Message.PressedRecorderKey({
          key: press.key,
          code: press.code,
          meta: press.meta,
          ctrl: press.ctrl,
          alt: press.alt,
          shift: press.shift,
          repeat: press.repeat,
        }),
      { preventDefault: recording },
    )
    .on("keyup", (press) => Message.ReleasedRecorderKey({ code: press.code }))
    .on("blur", Message.BlurredRecorder())
    .children(text);
}

/**
 * apps/web's SnapShot settings in the desktop app: turn capture on, grant macOS its permissions,
 * set up the Linux capture helpers, and record the capture shortcut (or, on Niri and Hyprland,
 * write it into the desktop's own config after a review).
 */
export const SnapShotDesktopSettings = Html.component({
  name: "SnapShotDesktopSettings",
  props: Schema.Struct({}),
  model: MODEL,
  message: Message,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      enabled: false,
      includeAccessibility: false,
      animations: true,
      savedShortcut: null,
      keybindings: [],
      state: null,
      busy: false,
      error: null,
      candidate: null,
      recording: null,
      heldCodes: [],
      check: null,
      config: CLOSED_CONFIG,
    }),
    update: {
      ReceivedSettings: ($, { enabled, includeAccessibility, animations, shortcut }) => {
        const saved = $.model.savedShortcut;
        // Hydration can hand back an equal shortcut; only a different one resets the edit.
        const moved = saved === null || !sameSnapShotShortcut(saved, shortcut, currentPlatform());
        return $.evolve({
          enabled,
          includeAccessibility,
          animations,
          savedShortcut: shortcut,
          ...(moved ? { candidate: null, check: null } : {}),
        });
      },
      ReceivedKeybindings: ($, { keybindings }) => $.evolve({ keybindings }),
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
      ToggledAnimations: ($) =>
        $.evolve({ busy: true, error: null }).run(
          SaveSettings.make({ animations: !$.model.animations, requestPermissions: false }),
        ),
      PressedSetup: ($, { action }) =>
        $.evolve({ busy: true, error: null }).run(RunSetup.make({ action })),
      PressedCheckAgain: ($) =>
        $.evolve({ busy: true, error: null }).run(RunSetup.make({ action: null })),
      Settled: ($, { state }) => $.evolve({ busy: false, ...(state === null ? {} : { state }) }),
      Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
      PressedRecord: ($, { target }) =>
        $.model.busy || $.model.recording !== null
          ? $.model
          : $.evolve({
              recording: target,
              heldCodes: [],
              ...(target === "settings"
                ? { check: null }
                : { config: { ...$.model.config, error: null } }),
            }),
      FailedRecording: ($, { message }) => {
        const target = $.model.recording;
        const stopped = $.evolve({ recording: null, heldCodes: [] });
        if (target === "config") {
          return stopped.evolve({
            config: { ...$.model.config, error: { message, detail: null } },
          });
        }
        const shortcut = $.model.candidate ?? $.model.savedShortcut;
        return shortcut === null
          ? stopped
          : stopped.evolve({ check: { shortcut, availability: { available: false, message } } });
      },
      PressedRecorderKey: ($, press) => {
        const target = $.model.recording;
        if (target === null || press.key === "Tab" || press.repeat) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        const allowPairs = target === "settings" && $.model.state?.mode !== "portal";
        const step = recorderStep(press, $.model.heldCodes, allowPairs, currentPlatform());
        switch (step._tag) {
          case "Ignore":
            return $.model;
          case "Cancel":
            return $.evolve({ recording: null, heldCodes: [] });
          case "Hold":
            return $.evolve({ heldCodes: step.held });
          case "NeedsKey": {
            const message = m(msg("Add a letter, number, or function key to your shortcut."));
            if (target === "config") {
              return $.evolve({ config: { ...$.model.config, error: { message, detail: null } } });
            }
            const shortcut = $.model.candidate ?? $.model.savedShortcut;
            return shortcut === null
              ? $.model
              : $.evolve({ check: { shortcut, availability: { available: false, message } } });
          }
          case "Record": {
            const stopped = $.evolve({ recording: null, heldCodes: [] });
            const shortcut = step.shortcut;
            if (target === "config") {
              if (isModifierPairShortcut(shortcut)) return stopped;
              return stopped.evolve({
                config: {
                  ...$.model.config,
                  keys: shortcutToKeybindingInput({
                    ...shortcut,
                    ctrlKey: shortcut.ctrlKey || shortcut.modKey,
                    modKey: false,
                  }),
                  preview: null,
                  error: null,
                },
              });
            }
            const recorded = stopped.evolve({ candidate: shortcut, check: null });
            if (
              snapShotKeybindingConflict(shortcut, $.model.keybindings, currentPlatform()) !==
                null ||
              ($.model.savedShortcut !== null &&
                sameSnapShotShortcut(shortcut, $.model.savedShortcut, currentPlatform()))
            ) {
              return recorded;
            }
            return recorded
              .evolve({ check: { shortcut, availability: null } })
              .run(CheckShortcut.make({ shortcut, locale: $.reads.i18n.locale }));
          }
        }
      },
      ReleasedRecorderKey: ($, { code }) =>
        $.evolve({ heldCodes: (held) => held.filter((entry) => entry !== code) }),
      BlurredRecorder: ($) =>
        $.model.recording === null ? $.model : $.evolve({ recording: null, heldCodes: [] }),
      CheckedShortcut: ($, { shortcut, availability }) => {
        const candidate = $.model.candidate;
        // A late answer for a shortcut no longer being edited does not show.
        if (candidate === null || !sameSnapShotShortcut(candidate, shortcut, currentPlatform())) {
          return $.model;
        }
        return $.evolve({ check: { shortcut, availability } });
      },
      PressedSaveShortcut: ($) => {
        const { candidate, check, busy } = $.model;
        if (
          busy ||
          candidate === null ||
          !shortcutChanged($.model) ||
          candidateConflict($.model) !== null ||
          check?.availability?.available !== true
        ) {
          return $.model;
        }
        return $.evolve({ busy: true, error: null }).run(
          SaveSettings.make({ shortcut: candidate, requestPermissions: false }),
        );
      },
      PressedCancelShortcut: ($) =>
        $.evolve({ candidate: null, check: null, recording: null, heldCodes: [] }),
      ToggledConfig: ($) =>
        $.model.config.working !== null
          ? $.model
          : $.evolve({
              config: $.model.config.open ? CLOSED_CONFIG : { ...CLOSED_CONFIG, open: true },
            }),
      PressedReadConfig: ($, { chooseFile, operation }) => {
        const config = $.model.config;
        if (config.working !== null || $.model.recording !== null || $.model.busy) return $.model;
        return $.evolve({
          config: {
            ...config,
            working: "reading",
            preview: null,
            result: null,
            error: null,
            customFile: chooseFile,
          },
        }).run(
          ConfigCommands.make({
            step: { kind: "Read", operation, chooseFile, keys: config.keys },
            locale: $.reads.i18n.locale,
          }),
        );
      },
      ReadConfig: ($, { preview }) =>
        $.evolve({ config: { ...$.model.config, working: null, preview } }),
      PressedApplyConfig: ($) => {
        const config = $.model.config;
        if (config.working !== null || config.preview === null) return $.model;
        return $.evolve({ config: { ...config, working: "writing", error: null } }).run(
          ConfigCommands.make({
            step: { kind: "Apply", previewId: config.preview.id },
            locale: $.reads.i18n.locale,
          }),
        );
      },
      AppliedConfig: ($, { result, state }) =>
        $.evolve({
          config: { ...$.model.config, working: null, result },
          ...(state === null ? {} : { state }),
        }),
      FailedConfig: ($, { failure }) =>
        $.evolve({
          config: {
            ...$.model.config,
            working: null,
            error: failure,
            // A failed save drops the preview, so the next save reviews fresh changes.
            preview: $.model.config.working === "writing" ? null : $.model.config.preview,
          },
        }),
      PressedDismissPreview: ($) => $.evolve({ config: { ...$.model.config, preview: null } }),
      PressedCopyBinding: ($) => {
        const binding = $.model.state?.shortcutBinding;
        return binding ? $.run(CopyBinding.make({ text: binding })) : $.model;
      },
    },
    subscriptions: ({ model }) => [
      model.recording !== null && Subscription.make("snap-shot-hold-shortcut", holdShortcut),
      Subscription.make(
        "snap-shot-settings",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.clientSettings.pipe(
              Stream.map((settings) =>
                Message.ReceivedSettings({
                  enabled: settings.snapShotEnabled,
                  includeAccessibility: settings.snapShotIncludeAccessibility,
                  animations: settings.snapShotAnimations,
                  shortcut: settings.snapShotShortcut,
                }),
              ),
            ),
          ),
        ),
      ),
      Subscription.make(
        "snap-shot-keybindings",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.serverState.pipe(
              Stream.map((server) =>
                Message.ReceivedKeybindings({
                  keybindings: server.keybindings.map(({ command, shortcut }) => ({
                    command,
                    shortcut,
                  })),
                }),
              ),
              // Without the server's keybindings the desktop's own check still runs.
              Stream.catch(() => Stream.empty),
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
      // Linux portals without the capture helper draw no overlay to animate.
      const feedbackUnavailable = state?.mode === "portal" && !state.linuxFeedbackAvailable;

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

      const helperRow = (current: DesktopSnapShotState) => {
        const backend = linuxHelperBackend(current);
        if (backend === null) return null;
        if (backend === "gnome") {
          const extension = current.gnomeExtension;
          if (!extension) return null;
          const copy = GNOME_ACCESS_COPY[extension.status];
          const install =
            extension.status === "not-installed" || extension.status === "update-required";
          const enable = extension.status === "disabled";
          return Settings.Row(h, {
            id: "snap-shot-capture-helper",
            title: m(copy.title),
            description: m(copy.description),
            status:
              extension.status === "error" || extension.status === "unsupported"
                ? extension.message
                : undefined,
            control:
              extension.status === "enabled"
                ? Button(h, {
                    size: "xs",
                    variant: "ghost",
                    disabled: model.busy,
                    onPress: Message.PressedSetup({ action: "disable-extension" }),
                  }).children(m(msg("Disable extension")))
                : Button(h, {
                    size: "xs",
                    variant: "outline",
                    disabled: model.busy,
                    onPress: install
                      ? Message.PressedSetup({ action: "install-extension" })
                      : enable
                        ? Message.PressedSetup({ action: "enable-extension" })
                        : Message.PressedCheckAgain(),
                  }).children(
                    model.busy
                      ? install
                        ? m(msg("Installing…"))
                        : enable
                          ? m(msg("Enabling…"))
                          : m(msg("Working…"))
                      : install
                        ? extension.status === "update-required"
                          ? m(msg("Update extension"))
                          : m(msg("Install extension"))
                        : enable
                          ? m(msg("Enable extension"))
                          : m(msg("Check again")),
                  ),
          });
        }
        const helper = backend === "hyprland" ? current.hyprlandHelper : current.kdeHelper;
        const installHelper =
          backend === "hyprland" ? "install-hyprland-helper" : "install-kde-helper";
        const removeHelper =
          backend === "hyprland" ? "remove-hyprland-helper" : "remove-kde-helper";
        const ready = helper?.status === "ready";
        return Settings.Row(h, {
          id: "snap-shot-capture-helper",
          title: ready
            ? m(msg("Capture is ready"))
            : helper?.status === "error"
              ? m(msg("Let's fix capture access"))
              : helper?.status === "update-required"
                ? m(msg("Update the capture helper"))
                : m(msg("Allow snapshots")),
          description:
            helper?.status === "error"
              ? m(msg("Try reinstalling the capture helper, then check again."))
              : m(
                  msg(
                    "T3 Code's capture helper lets you capture other apps and return to your draft. It's included with T3 Code.",
                  ),
                ),
          status: helper?.status === "error" ? helper.message : undefined,
          control: h.div.class("flex items-center gap-2").children(
            helper !== undefined && helper.status !== "not-installed"
              ? Button(h, {
                  size: "xs",
                  variant: "ghost",
                  disabled: model.busy,
                  onPress: Message.PressedSetup({ action: removeHelper }),
                }).children(m(msg("Remove capture helper")))
              : null,
            ready
              ? null
              : Button(h, {
                  size: "xs",
                  variant: "outline",
                  disabled: model.busy,
                  onPress: Message.PressedSetup({ action: installHelper }),
                }).children(
                  model.busy
                    ? m(msg("Installing…"))
                    : helper?.status === "error"
                      ? m(msg("Reinstall helper"))
                      : helper?.status === "update-required"
                        ? m(msg("Update helper"))
                        : m(msg("Install helper")),
                ),
          ),
        });
      };

      const shortcutRow = (current: DesktopSnapShotState) => {
        const managed = managedShortcut(current);
        const changed = !managed && shortcutChanged(model);
        const conflict = changed ? candidateConflict(model) : null;
        const check = model.check;
        const display = changed ? model.candidate : (current.shortcut ?? model.savedShortcut);
        const canSave =
          changed && conflict === null && check?.availability?.available === true && !model.busy;
        const status =
          model.recording === "settings"
            ? m(msg("Press your shortcut. Esc cancels."))
            : conflict !== null
              ? m(
                  msg('T3 Code already uses this for "{command}".', {
                    command: commandLabel(conflict, m),
                  }),
                )
              : check !== null && check.availability === null
                ? m(msg("Checking shortcut…"))
                : check?.availability
                  ? check.availability.available
                    ? m(msg("Ready to save."))
                    : check.availability.message
                  : current.mode === "portal" &&
                      !current.shortcutLabel &&
                      display !== null &&
                      isModifierPairShortcut(display)
                    ? m(msg("Try a shortcut such as Ctrl+Shift+2."))
                    : shortcutStatus(current, m);
        return Settings.Row(h, {
          id: "snap-shot-shortcut",
          title: m(msg("Capture shortcut")),
          description:
            current.linuxBackend === "picker"
              ? m(msg("Choose a window to capture from any app."))
              : m(msg("Capture the window you're using without switching apps.")),
          status: managed ? (shortcutStatus(current, m) ?? undefined) : (status ?? undefined),
          control: managed
            ? h.div.class("flex items-center gap-2").children(
                current.shortcutLabel
                  ? Kbd(h, { variant: "outline" }).children(current.shortcutLabel)
                  : null,
                Button(h, {
                  size: "xs",
                  variant: "outline",
                  disabled: model.busy || model.config.working !== null,
                  onPress: Message.ToggledConfig(),
                }).children(m(msg("Change shortcut"))),
              )
            : h.div.class("flex items-center gap-2").children(
                ShortcutRecorder(h, m, model, {
                  target: "settings",
                  shown: display,
                  label: changed ? null : (current.shortcutLabel ?? null),
                  disabled: model.busy,
                  allowModifierPairs: current.mode !== "portal",
                }),
                changed
                  ? [
                      Button(h, {
                        size: "xs",
                        disabled: !canSave,
                        onPress: Message.PressedSaveShortcut(),
                      }).children(model.busy ? m(msg("Saving…")) : m(msg("Save"))),
                      Button(h, {
                        size: "xs",
                        variant: "ghost",
                        disabled: model.busy,
                        onPress: Message.PressedCancelShortcut(),
                      }).children(m(msg("Cancel"))),
                    ]
                  : current.mode === "portal" &&
                      current.shortcutCanRetry !== false &&
                      model.savedShortcut !== null &&
                      !isModifierPairShortcut(model.savedShortcut)
                    ? Button(h, {
                        size: "xs",
                        variant: "ghost",
                        disabled: model.busy || current.shortcutPending === true,
                        onPress: Message.PressedSetup({ action: "retry-shortcut" }),
                      }).children(m(msg("Shortcut permissions")))
                    : !current.shortcutRegistered &&
                        !current.shortcutPending &&
                        current.shortcutCanRetry !== false
                      ? Button(h, {
                          size: "xs",
                          variant: "ghost",
                          disabled: model.busy,
                          onPress: Message.PressedSetup({ action: "retry-shortcut" }),
                        }).children(m(msg("Try again")))
                      : null,
              ),
          children:
            managed && model.config.open ? [CaptureShortcutConfig(h, m, model, current)] : [],
        });
      };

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
            model.enabled && available && state ? helperRow(state) : null,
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
            model.enabled && available && state ? shortcutRow(state) : null,
            model.enabled && available
              ? Settings.Row(h, {
                  id: "snap-shot-animations",
                  title: m(msg("Capture animations")),
                  description: m(msg("Animate captured windows into your draft.")),
                  status: feedbackUnavailable
                    ? m(msg("Capture effects aren't available on this desktop."))
                    : undefined,
                  control: Switch(h, {
                    checked: model.animations && !feedbackUnavailable,
                    disabled: model.busy || feedbackUnavailable,
                    label: m(msg("Animate snapshots")),
                    onToggle: Message.ToggledAnimations(),
                  }),
                })
              : null,
          ],
        }),
      );
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(
        SaveSettings.layer,
        RunSetup.layer,
        CheckShortcut.layer,
        ConfigCommands.layer,
        CopyBinding.layer,
      ),
    ),
  );

/**
 * apps/web's CaptureShortcutConfig: on Niri and Hyprland the shortcut lives in the desktop's own
 * config file, so T3 Code previews the edit, and writes it (with a backup) only once reviewed.
 */
function CaptureShortcutConfig(h: H, m: MFunctionType, model: Model, state: DesktopSnapShotState) {
  const { preview, result, error, working, keys } = model.config;
  const busy = model.busy || working !== null;
  const actionBusy = busy || model.recording !== null;
  const changed = preview !== null && preview.before !== preview.after;
  const niri = state.linuxBackend === "niri";
  const desktop = niri ? "Niri" : "Hyprland";
  const shortcutKeys = (keys ?? preview?.shortcut)?.trim();
  const shown =
    (shortcutKeys ? parseKeybindingShortcut(shortcutKeys.replace(/super/gi, "meta")) : null) ??
    DEFAULT_CONFIG_SHORTCUT;
  const text = (className: string, content: string) => h.p.class(className).children(content);
  const muted = "text-muted-foreground";
  return h.div.class("space-y-4 pt-2 pb-3 text-sm").children(
    result === null
      ? h.div.class("flex items-center justify-between gap-3").children(
          h.span.children(m(msg("Shortcut"))),
          ShortcutRecorder(h, m, model, {
            target: "config",
            shown,
            label: null,
            disabled: busy,
            allowModifierPairs: false,
          }),
        )
      : null,
    model.recording === "config"
      ? text("text-xs text-muted-foreground", m(msg("Press your shortcut. Esc cancels."))).attr(
          "role",
          "status",
        )
      : null,
    result !== null
      ? text(
          "",
          result.warning
            ? m(msg("Saved, but the shortcut needs attention. Check Advanced for help."))
            : preview?.operation === "remove"
              ? m(msg("Shortcut removed."))
              : m(
                  msg("Use {shortcut} from another app to capture a window.", {
                    shortcut: preview?.shortcut ?? "",
                  }),
                ),
        ).attr("role", "status")
      : preview !== null
        ? h.div.class("space-y-3").children(
            text(
              muted,
              changed
                ? preview.operation === "remove"
                  ? m(msg("Review the change below to remove your shortcut."))
                  : m(msg("Review the change below, then save your shortcut."))
                : preview.operation === "remove"
                  ? m(msg("There's no capture shortcut to remove."))
                  : m(msg("This shortcut is already set up.")),
            ),
            changed
              ? h.pre
                  .class("max-h-80 overflow-auto rounded-lg border p-2 font-mono text-xs")
                  .attr("aria-label", m(msg("Shortcut changes")))
                  .children(
                    configChangeLines(preview.before, preview.after).map((line, index) =>
                      h.div
                        .key(`${index}`)
                        .class(
                          "whitespace-pre-wrap break-all",
                          line.kind === "added"
                            ? "bg-success/10 text-success-foreground"
                            : line.kind === "removed"
                              ? "bg-destructive/10 text-destructive-foreground"
                              : "text-muted-foreground",
                        )
                        .children(
                          `${line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "} ${line.text}`,
                        ),
                    ),
                  )
              : null,
            changed
              ? text(
                  "text-xs text-muted-foreground",
                  m(msg("Only these changes will be saved. We'll keep a backup.")),
                )
              : null,
            h.div.class("flex gap-2").children(
              changed || preview.operation === "install"
                ? Button(h, {
                    size: "sm",
                    disabled:
                      actionBusy ||
                      (preview.operation === "install" && state.shortcutActionRegistered === false),
                    onPress: Message.PressedApplyConfig(),
                  }).children(
                    working === "writing"
                      ? m(msg("Saving…"))
                      : changed
                        ? preview.operation === "install"
                          ? m(msg("Save shortcut"))
                          : m(msg("Remove shortcut"))
                        : m(msg("Done")),
                  )
                : null,
              Button(h, {
                size: "sm",
                variant: "ghost",
                disabled: actionBusy,
                onPress: Message.PressedDismissPreview(),
              }).children(m(msg("Cancel"))),
            ),
          )
        : h.div.class("space-y-3").children(
            text(
              muted,
              m(
                msg(
                  "Allow T3 Code to read your desktop settings. You'll review any changes here before saving.",
                ),
              ),
            ),
            Button(h, {
              size: "sm",
              disabled: actionBusy,
              onPress: Message.PressedReadConfig({
                chooseFile: model.config.customFile,
                operation: "install",
              }),
            }).children(
              working === "reading" ? m(msg("Preparing changes…")) : m(msg("Review changes")),
            ),
          ),
    error !== null ? text("text-destructive", error.message).attr("role", "alert") : null,
    state.shortcutActionRegistered === false && state.shortcutMessage
      ? text(
          muted,
          state.shortcutPending
            ? m(msg("Connecting to your desktop…"))
            : m(msg("Restart T3 Code to finish connecting your shortcut.")),
        ).attr("role", "status")
      : null,
    h.details.class("text-xs text-muted-foreground").children(
      h.summary.class("cursor-pointer").children(m(msg("Advanced"))),
      h.div.class("mt-3 space-y-3").children(
        error?.detail || result?.warning
          ? h.div
              .class("space-y-1")
              .children(
                text("font-medium text-foreground", m(msg("Troubleshooting"))),
                text("break-words", error?.detail ?? result?.warning ?? ""),
              )
          : null,
        h.div.class("space-y-1").children(
          text("font-medium text-foreground", m(msg("Settings file"))),
          text(
            "break-all font-mono",
            preview?.path ??
              state.shortcutConfigPath ??
              (niri ? "~/.config/niri/config.kdl" : "~/.config/hypr/hyprland.conf"),
          ),
          niri ? text("", m(msg("T3 Code also reads any files included by this file."))) : null,
          preview !== null && preview.resolvedPath !== preview.path
            ? text(
                "break-all",
                m(
                  msg("Linked to {path}. The link will be kept.", {
                    path: preview.resolvedPath,
                  }),
                ),
              )
            : null,
        ),
        h.div.class("flex flex-wrap gap-2").children(
          Button(h, {
            size: "sm",
            variant: "outline",
            disabled: actionBusy,
            onPress: Message.PressedReadConfig({ chooseFile: true, operation: "install" }),
          }).children(m(msg("Choose a different file…"))),
          Button(h, {
            size: "sm",
            variant: "ghost",
            disabled: actionBusy,
            onPress: Message.PressedReadConfig({
              chooseFile: model.config.customFile,
              operation: "remove",
            }),
          }).children(m(msg("Remove shortcut…"))),
          result !== null
            ? Button(h, {
                size: "sm",
                variant: "outline",
                disabled: actionBusy,
                onPress: Message.PressedReadConfig({
                  chooseFile: model.config.customFile,
                  operation: "install",
                }),
              }).children(m(msg("Review changes")))
            : null,
        ),
        text(
          "",
          niri
            ? m(
                msg(
                  "Use your desktop's shortcut settings file. A custom --config or NIRI_CONFIG can change its location.",
                ),
              )
            : m(
                msg(
                  "Use your desktop's shortcut settings file. On Omarchy, use your own bindings file, not its defaults.",
                ),
              ),
        ),
        result?.backupPath
          ? text("break-all", m(msg("Backup: {path}", { path: result.backupPath })))
          : null,
        text("font-medium text-foreground", m(msg("Manual setup"))),
        text(
          "",
          niri
            ? m(
                msg(
                  "Paste this inside {block} in your Niri config, then save. Change the keys if needed.",
                  { block: "binds { … }" },
                ),
              )
            : m(
                msg(
                  "Add this binding to your Hyprland config, then save. Change the keys if needed.",
                ),
              ),
        ),
        h.pre
          .class("max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-muted/50 p-3")
          .children(state.shortcutBinding ?? ""),
        Button(h, {
          size: "sm",
          variant: "outline",
          disabled: actionBusy || !state.shortcutBinding,
          onPress: Message.PressedCopyBinding(),
        }).children(m(msg("Copy shortcut"))),
        text(
          "",
          m(
            msg(
              "Turn capture off in T3 Code to stop it. Remove the shortcut from {desktop} to free up the keys.",
              { desktop },
            ),
          ),
        ),
        state.shortcutActionRegistered === false && state.shortcutMessage
          ? text("", state.shortcutMessage).attr("role", "status")
          : null,
      ),
    ),
  );
}
