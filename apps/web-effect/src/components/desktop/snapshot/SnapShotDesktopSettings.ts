import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import {
  type ClientSettingsPatch,
  isModifierPairShortcut,
  SnapShotShortcut,
  SnapShotSound,
} from "@t3tools/contracts/settings";
import { DesktopSnapShotSetupAction, type DesktopSnapShotState } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { resolveCoreTheme } from "../../../domain/settings/CoreThemes.ts";
import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import { Button, Menu, Settings, Switch, Toast } from "../../../ui/index.ts";
import { selectButtonClass } from "../../../ui/Select.ts";
import { Icons } from "../../Icons.ts";
import { PlaySnapShotSound } from "./snapShotSound.ts";
import { currentPlatform, shortcutToKeybindingInput } from "../../settings/CoreKeybindingsLogic.ts";
import * as SnapShots from "../../../services/desktop/SnapShots.ts";
import {
  canSaveShortcut,
  CLOSED_CONFIG,
  managedShortcut,
  Message,
  Model,
  pollingPermissions,
  type SetupFailure,
  shortcutChanged,
  shortcutStatusText,
  wizardBusy,
} from "./snapShotModel.ts";
import {
  captureSetupAccessReady,
  CaptureSetupRequest,
  captureSetupInitialStep,
  captureSetupShouldDisableOnClose,
  snapShotAccessibilityUnavailableMessage,
  snapShotDescription,
  snapShotFeedbackUnavailableMessage,
  snapShotSetupButtonLabel,
  snapShotSetupComplete,
  snapShotShortcutStatus,
  snapShotStatus,
} from "./snapShotSetup.ts";
import { SnapShotSetupDialog, wizardMacPermissionsReady } from "./SnapShotSetupDialog.ts";
import { ShortcutRecorder } from "./SnapShotShortcutViews.ts";
import {
  clearSnapShotSetupResume,
  readSnapShotSetupResume,
  saveSnapShotSetupResume,
} from "./snapShotSetupResume.ts";
import {
  recorderStep,
  sameSnapShotShortcut,
  snapShotKeybindingConflict,
} from "./snapShotShortcut.ts";

/** A failed step: a failed read of the capture state is apps/web's "check" failure wherever it happens. */
const failed = (error: SnapShots.SnapShotError, failure: SetupFailure) =>
  Message.Failed({
    failure: error.operation === "getSnapShotState" ? "check" : failure,
    message: error.message,
  });

const failureTitle = (failure: SetupFailure, m: M): string => {
  switch (failure) {
    case "check":
      return m(msg("Couldn't check capture setup"));
    case "setup":
      return m(msg("Couldn't complete capture setup"));
    case "shortcut-permissions":
      return m(msg("Couldn't open shortcut permissions"));
    case "save":
      return m(msg("Couldn't save capture settings"));
    case "app-text":
      return m(msg("Couldn't allow app text capture"));
    case "verify":
      return m(msg("Couldn't verify capture access"));
  }
};

export class SaveSettings extends Command.Service<SaveSettings>()("t3/snapShot/SaveSettings", {
  args: {
    enabled: Schema.optional(Schema.Boolean),
    includeAccessibility: Schema.optional(Schema.Boolean),
    animations: Schema.optional(Schema.Boolean),
    flash: Schema.optional(Schema.Boolean),
    playSound: Schema.optional(Schema.Boolean),
    sound: Schema.optional(SnapShotSound),
    shortcut: Schema.optional(SnapShotShortcut),
    /** Asks the OS for the permissions the capture needs before turning it on. */
    requestPermissions: Schema.Boolean,
    /** Setup's step this save belongs to: finishing it, or closing it. */
    after: Schema.optional(Schema.Literals(["finish-setup", "close-setup"])),
  },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const snapShots = yield* SnapShots.SnapShots;
      return ({
        enabled,
        includeAccessibility,
        animations,
        flash,
        playSound,
        sound,
        shortcut,
        requestPermissions,
        after,
      }) =>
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
            ...(flash === undefined ? {} : { snapShotFlash: flash }),
            ...(playSound === undefined ? {} : { snapShotPlaySound: playSound }),
            ...(sound === undefined ? {} : { snapShotSound: sound }),
            ...(shortcut === undefined ? {} : { snapShotShortcut: shortcut }),
          };
          yield* core.updateClientSettings(patch);
          const state = yield* snapShots.read;
          return after === "finish-setup"
            ? Message.SavedSetupShortcut({ state })
            : after === "close-setup"
              ? Message.ClosedSetup({ state })
              : Message.Settled({ state });
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              failed(error, error.operation === "requestSnapShotPermissions" ? "app-text" : "save"),
            ),
          ),
        );
    }),
  );
}

export class RunSetup extends Command.Service<RunSetup>()("t3/snapShot/RunSetup", {
  args: {
    action: Schema.NullOr(DesktopSnapShotSetupAction),
    /** A macOS prompt can quit the app: whether capture was on before setup, to resume it. */
    resumeWasEnabled: Schema.NullOr(Schema.Boolean),
  },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const snapShots = yield* SnapShots.SnapShots;
      return ({ action, resumeWasEnabled }) =>
        Effect.gen(function* () {
          if (resumeWasEnabled !== null) {
            yield* Effect.sync(() => saveSnapShotSetupResume(resumeWasEnabled));
          }
          if (action !== null) yield* snapShots.setup(action);
          return Message.Settled({ state: yield* snapShots.read });
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              failed(error, action === "retry-shortcut" ? "shortcut-permissions" : "setup"),
            ),
          ),
        );
    }),
  );
}

/**
 * apps/web's openSetup: reads the capture state, and turns capture on first when setup would
 * skip straight past Access, so Finish later can turn it back off.
 */
export class PrepareSetup extends Command.Service<PrepareSetup>()("t3/snapShot/PrepareSetup", {
  args: { requested: CaptureSetupRequest, enabled: Schema.Boolean },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const snapShots = yield* SnapShots.SnapShots;
      return ({ requested, enabled }) =>
        Effect.gen(function* () {
          const current = yield* snapShots.read;
          const wanted: CaptureSetupRequest = current.macPermissions ? "access" : requested;
          if (enabled || captureSetupInitialStep(current, wanted) === "access") {
            return Message.OpenedSetup({
              step: captureSetupInitialStep(current, wanted),
              wasEnabled: enabled,
              state: current,
              error: null,
            });
          }
          yield* core.updateClientSettings({ snapShotEnabled: true });
          return yield* snapShots.read.pipe(
            Effect.map((state) =>
              Message.OpenedSetup({
                step: captureSetupInitialStep(state, wanted),
                wasEnabled: false,
                state,
                error: null,
              }),
            ),
            // Settings may save before checking fails; Finish later can still turn capture off.
            Effect.catch((error) =>
              Effect.succeed(
                Message.OpenedSetup({
                  step: "access",
                  wasEnabled: false,
                  state: null,
                  error: error.message,
                }),
              ),
            ),
          );
        }).pipe(Effect.catch((error) => Effect.succeed(failed(error, "check"))));
    }),
  );
}

export class CheckSetupAccess extends Command.Service<CheckSetupAccess>()(
  "t3/snapShot/CheckSetupAccess",
  { args: {}, success: Message },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const snapShots = yield* SnapShots.SnapShots;
      return () =>
        snapShots.read.pipe(
          Effect.match({
            onSuccess: (state) => Message.CheckedSetupAccess({ state, error: null }),
            onFailure: (error) => Message.CheckedSetupAccess({ state: null, error: error.message }),
          }),
        );
    }),
  );
}

/**
 * apps/web's enableForSetup: on macOS takes a discarded test capture (which asks macOS to let
 * T3 Code skip its window picker), asks for permissions, turns capture on, and checks access.
 */
export class EnableForSetup extends Command.Service<EnableForSetup>()(
  "t3/snapShot/EnableForSetup",
  {
    args: {
      testMacCapture: Schema.Boolean,
      /** Saved before the test capture, whose prompt can quit the app, as RunSetup's. */
      resumeWasEnabled: Schema.NullOr(Schema.Boolean),
      requestPermissions: Schema.Boolean,
      includeAccessibility: Schema.Boolean,
      turnOn: Schema.Boolean,
    },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const snapShots = yield* SnapShots.SnapShots;
      return ({
        testMacCapture,
        resumeWasEnabled,
        requestPermissions,
        includeAccessibility,
        turnOn,
      }) =>
        Effect.gen(function* () {
          if (resumeWasEnabled !== null) {
            yield* Effect.sync(() => saveSnapShotSetupResume(resumeWasEnabled));
          }
          if (testMacCapture) yield* snapShots.setup("test-mac-capture");
          if (requestPermissions) yield* snapShots.requestPermissions(includeAccessibility);
          if (turnOn) yield* core.updateClientSettings({ snapShotEnabled: true });
          const state = yield* snapShots.read;
          return Message.EnabledForSetup({ state, verified: captureSetupAccessReady(state) });
        }).pipe(Effect.catch((error) => Effect.succeed(failed(error, "verify"))));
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

export class ConfigCommands extends Command.Service<ConfigCommands>()("t3/snapShot/Config", {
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

export class CopyBinding extends Command.Service<CopyBinding>()("t3/snapShot/CopyBinding", {
  args: { text: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ text }) =>
        core.copyText(text).pipe(
          Effect.match({
            onSuccess: () => Message.CopiedBinding({ copied: true }),
            onFailure: () => Message.CopiedBinding({ copied: false }),
          }),
        );
    }),
  );
}

/** apps/web's useCopyToClipboard: "Copied" shows for two seconds after the latest copy. */
export const WaitCopiedReset = Command.make("WaitCopiedReset", { args: {}, mode: "switch" }, () =>
  Effect.as(Effect.sleep("2 seconds"), Message.ResetCopiedBinding()),
);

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

const isSnapShotSound = Schema.is(SnapShotSound);

// Where the sound menu's muted "(Default)" sits in the translated name.
const DEFAULT_SLOT = "\uE000";

const PERMISSION_POLL = "1500 millis";

/**
 * apps/web's usePermissionStatus: while setup's Access step waits on macOS, the capture state is
 * re-read now and every poll, so a permission granted in System Settings shows up. A hidden
 * window skips its polls; regaining focus or visibility checks at once (RecheckPermissions).
 */
const permissionPolls = Stream.unwrap(
  Effect.map(SnapShots.SnapShots, (snapShots) =>
    Stream.tick(PERMISSION_POLL).pipe(
      Stream.filter(() => typeof document === "undefined" || document.visibilityState !== "hidden"),
      Stream.mapEffect(() =>
        snapShots.read.pipe(
          Effect.match({
            onSuccess: (state) => Message.PolledPermissions({ state }),
            onFailure: () => Message.PolledPermissions({ state: null }),
          }),
        ),
      ),
    ),
  ),
);

export class RecheckPermissions extends Command.Service<RecheckPermissions>()(
  "t3/snapShot/RecheckPermissions",
  { args: {}, success: Message, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const snapShots = yield* SnapShots.SnapShots;
      return () =>
        snapShots.read.pipe(
          Effect.match({
            onSuccess: (state) => Message.PolledPermissions({ state }),
            onFailure: () => Message.PolledPermissions({ state: null }),
          }),
        );
    }),
  );
}

type Update = Component.Update<Model, Message, never, Record<string, never>>;

/** apps/web's openSetup, from the page: stops any recording and starts setup fresh. */
const openSetup = ($: Update, requested: CaptureSetupRequest) =>
  $.model.state === null || $.model.busy
    ? $.model
    : $.evolve({
        recording: null,
        heldCodes: [],
        candidate: null,
        check: null,
        error: null,
        busy: true,
        resume: null,
      }).run(PrepareSetup.make({ requested, enabled: $.model.enabled }));

/** What apps/web's closeSetup resets once any save it needed is done. */
const CLOSED_SETUP = {
  wizard: null,
  resume: null,
  recording: null,
  heldCodes: [],
  error: null,
  config: CLOSED_CONFIG,
} as const;

const closeSetup = ($: Update, completed: boolean) => {
  const wizard = $.model.wizard;
  if (wizard === null || $.model.busy) return $.model;
  if ($.model.enabled && captureSetupShouldDisableOnClose(wizard.wasEnabled, completed)) {
    return $.evolve({ busy: true }).run(
      SaveSettings.make({ enabled: false, requestPermissions: false, after: "close-setup" }),
    );
  }
  return $.evolve(CLOSED_SETUP).run(clearSnapShotSetupResume());
};

/**
 * apps/web's SnapShot settings in the desktop app: turn capture on, pick app text, sound-free
 * feedback and the capture shortcut, and set capture up through the setup wizard (macOS
 * permissions, the Linux extension or helper, the shortcut or the desktop's own config).
 */
export const SnapShotDesktopSettings = Html.component({
  name: "SnapShotDesktopSettings",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      enabled: false,
      includeAccessibility: false,
      animations: true,
      flash: true,
      playSound: true,
      sound: "soft-pop",
      soundMenuOpen: false,
      savedShortcut: null,
      keybindings: [],
      state: null,
      busy: false,
      error: null,
      refreshError: null,
      candidate: null,
      recording: null,
      recorderHint: null,
      heldCodes: [],
      check: null,
      config: CLOSED_CONFIG,
      pageVisible: true,
      appearance: "light",
      bindingCopied: false,
      wizard: null,
      resume: readSnapShotSetupResume(),
    }),
    update: {
      ReceivedSettings: (
        $,
        { enabled, includeAccessibility, animations, flash, playSound, sound, shortcut },
      ) => {
        const saved = $.model.savedShortcut;
        // Hydration can hand back an equal shortcut; only a different one resets the edit.
        const moved = saved === null || !sameSnapShotShortcut(saved, shortcut, currentPlatform());
        return $.evolve({
          enabled,
          includeAccessibility,
          animations,
          flash,
          playSound,
          sound,
          savedShortcut: shortcut,
          ...(moved ? { candidate: null, check: null } : {}),
        });
      },
      ReceivedKeybindings: ($, { keybindings }) => $.evolve({ keybindings }),
      ReceivedAppearance: ($, { appearance }) => $.evolve({ appearance }),
      // Until the user opens or closes setup, an interrupted one reopens at Access on macOS.
      ReceivedState: ($, { state }) =>
        $.model.wizard === null && $.model.resume !== null && state.macPermissions
          ? $.evolve({
              state,
              refreshError: null,
              resume: null,
              config: CLOSED_CONFIG,
              wizard: {
                step: "access",
                wasEnabled: $.model.resume,
                checking: false,
                checked: false,
                permissionCheckFailed: false,
              },
            })
          : $.evolve({ state, refreshError: null }),
      ToggledEnabled: ($) => {
        const checked = !($.model.enabled || $.model.wizard !== null);
        if (!checked || $.model.state?.windows) {
          return $.evolve({ busy: true, error: null }).run(
            SaveSettings.make({ enabled: checked, requestPermissions: false }),
          );
        }
        return openSetup($, "resume");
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
      ToggledFlash: ($) =>
        $.evolve({ busy: true, error: null }).run(
          SaveSettings.make({ flash: !$.model.flash, requestPermissions: false }),
        ),
      ChangedSoundMenu: ($, { open }) => $.evolve({ soundMenuOpen: open }),
      // apps/web's snapShotSoundPatch; a play item sounds without closing the menu.
      PickedSoundMenuItem: ($, { value }) => {
        const played = value.startsWith("play:") ? value.slice("play:".length) : null;
        if (played !== null) {
          return isSnapShotSound(played)
            ? $.run(PlaySnapShotSound.make({ sound: played }))
            : $.model;
        }
        const closed = $.evolve({ soundMenuOpen: false });
        if (value === "off") {
          return closed.run(SaveSettings.make({ playSound: false, requestPermissions: false }));
        }
        return isSnapShotSound(value)
          ? closed.run(
              SaveSettings.make({ playSound: true, sound: value, requestPermissions: false }),
            )
          : closed;
      },
      PressedSetup: ($, { action }) => {
        const { busy, wizard, state } = $.model;
        if (busy) return $.model;
        const prompts = action === "allow-screen-recording" || action === "allow-accessibility";
        return $.evolve({ busy: true, error: null }).run(
          RunSetup.make({
            action,
            resumeWasEnabled:
              prompts && wizard !== null && state?.macPermissions ? wizard.wasEnabled : null,
          }),
        );
      },
      Settled: ($, { state }) => $.evolve({ busy: false, ...(state === null ? {} : { state }) }),
      // apps/web's reportSetupError: setup shows it inline; outside setup it becomes a toast.
      Failed: ($, { failure, message }) => {
        const failedStep = $.evolve({ busy: false, error: message });
        if ($.model.wizard !== null) return failedStep;
        const m = messagesFor($.reads.i18n.locale);
        return failedStep.send(
          Toast.Owner,
          Toast.add({
            id: "snap-shot-setup-error",
            variant: "error",
            title: failureTitle(failure, m),
            description: message || m(msg("Try again.")),
          }),
        );
      },
      FailedRefresh: ($, { message }) => $.evolve({ refreshError: message }),
      // A second press on the recorder stops it, as Escape does.
      PressedRecord: ($, { target }) =>
        $.model.busy
          ? $.model
          : $.model.recording !== null
            ? $.evolve({ recording: null, heldCodes: [] })
            : $.evolve({
                recording: target,
                recorderHint: null,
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
        const allowPairs = target === "settings" && $.model.state?.mode !== "portal";
        const step = recorderStep(press, $.model.heldCodes, allowPairs, currentPlatform());
        switch (step._tag) {
          case "Ignore":
            return $.model;
          case "Cancel":
            return $.evolve({ recording: null, heldCodes: [] });
          case "Hold":
            return $.evolve({ heldCodes: step.held });
          case "NeedsKey":
            return $.evolve({ recorderHint: "needs-key" });
          case "NeedsModifier":
            return $.evolve({ recorderHint: "needs-modifier" });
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
        const { candidate, busy } = $.model;
        if (busy || candidate === null || !canSaveShortcut($.model)) return $.model;
        return $.evolve({ busy: true, error: null }).run(
          SaveSettings.make({ shortcut: candidate, requestPermissions: false }),
        );
      },
      PressedCancelShortcut: ($) =>
        $.evolve({ candidate: null, check: null, recording: null, heldCodes: [] }),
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
      AppliedConfig: ($, { result, state }) => {
        const preview = $.model.config.preview;
        const known = state === null ? {} : { state };
        // A clean install finishes setup, as apps/web's CaptureShortcutConfig `onComplete`.
        if (result.warning || preview?.operation !== "install" || $.model.wizard === null) {
          return $.evolve({ config: { ...$.model.config, working: null, result }, ...known });
        }
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ ...CLOSED_SETUP, ...known })
          .run(clearSnapShotSetupResume())
          .send(
            Toast.Owner,
            Toast.add({
              id: "snap-shot-shortcut-saved",
              variant: "success",
              title: m(msg("Shortcut saved")),
              description: m(msg`Use ${{ shortcut: preview.shortcut }} from another app.`),
            }),
          );
      },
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
      CopiedBinding: ($, { copied }) =>
        copied ? $.evolve({ bindingCopied: true }).run(WaitCopiedReset.make({})) : $.model,
      ResetCopiedBinding: ($) => $.evolve({ bindingCopied: false }),
      PressedOpenSetup: ($, { requested }) => openSetup($, requested),
      OpenedSetup: ($, { step, wasEnabled, state, error }) =>
        $.evolve({
          busy: false,
          error,
          ...(state === null ? {} : { state }),
          config: CLOSED_CONFIG,
          wizard: {
            step,
            wasEnabled,
            checking: false,
            checked: false,
            permissionCheckFailed: false,
          },
        }),
      PressedSetupStep: ($, { step }) => {
        const wizard = $.model.wizard;
        if (wizard === null || wizardBusy($.model) || wizard.step === step) return $.model;
        // Only steps already reached can be revisited.
        if (step === "shortcut") return $.model;
        return $.evolve({
          wizard: { ...wizard, step, checked: false },
          recording: null,
          heldCodes: [],
        });
      },
      PressedSetupCheckAgain: ($) => {
        const wizard = $.model.wizard;
        if (wizard === null || wizardBusy($.model)) return $.model;
        return $.evolve({ wizard: { ...wizard, checking: true, checked: false } }).run(
          CheckSetupAccess.make({}),
        );
      },
      CheckedSetupAccess: ($, { state, error }) => {
        const wizard = $.model.wizard;
        return $.evolve({
          ...(state === null ? {} : { state }),
          ...(error === null ? {} : { error }),
          ...(wizard === null
            ? {}
            : { wizard: { ...wizard, checking: false, checked: state !== null } }),
        });
      },
      ChangedPageVisibility: ($, { visible }) => {
        if (visible === $.model.pageVisible) return $.model;
        const seen = $.evolve({ pageVisible: visible });
        return visible && pollingPermissions($.model)
          ? seen.run(RecheckPermissions.make({}))
          : seen;
      },
      FocusedWindow: ($) =>
        $.model.pageVisible && pollingPermissions($.model)
          ? $.run(RecheckPermissions.make({}))
          : $.model,
      PolledPermissions: ($, { state }) => {
        const wizard = $.model.wizard;
        if (wizard === null) return state === null ? $.model : $.evolve({ state });
        return state === null
          ? $.evolve({ wizard: { ...wizard, permissionCheckFailed: true } })
          : $.evolve({ state, wizard: { ...wizard, permissionCheckFailed: false } });
      },
      PressedSetupContinue: ($) => {
        const { wizard, state } = $.model;
        if (
          wizard === null ||
          state === null ||
          wizardBusy($.model) ||
          !wizardMacPermissionsReady($.model, wizard)
        )
          return $.model;
        return $.evolve({ busy: true, error: null }).run(
          EnableForSetup.make({
            testMacCapture: state.macPermissions !== undefined,
            resumeWasEnabled: state.macPermissions !== undefined ? wizard.wasEnabled : null,
            requestPermissions: state.mode === "direct",
            includeAccessibility: $.model.includeAccessibility,
            turnOn: !$.model.enabled || Boolean(state.message),
          }),
        );
      },
      EnabledForSetup: ($, { state, verified }) => {
        const wizard = $.model.wizard;
        const settled = $.evolve({ busy: false, state });
        return verified && wizard !== null
          ? settled.evolve({
              wizard: { ...wizard, step: "shortcut", checked: false },
              recording: null,
              heldCodes: [],
            })
          : settled;
      },
      PressedSetupFinish: ($) => {
        const { wizard, candidate } = $.model;
        if (wizard === null || wizardBusy($.model)) return $.model;
        if (!shortcutChanged($.model)) return closeSetup($, true);
        if (candidate === null || !canSaveShortcut($.model)) return $.model;
        return $.evolve({ busy: true }).run(
          SaveSettings.make({
            shortcut: candidate,
            requestPermissions: false,
            after: "finish-setup",
          }),
        );
      },
      // A finished setup never turns capture off, so closing it needs no save.
      SavedSetupShortcut: ($, { state }) =>
        state.shortcutRegistered || state.shortcutPending === true
          ? $.evolve({ ...CLOSED_SETUP, busy: false, state }).run(clearSnapShotSetupResume())
          : $.evolve({ busy: false, state }),
      PressedCloseSetup: ($, { completed }) => closeSetup($, completed),
      ClosedSetup: ($, { state }) =>
        $.evolve({ ...CLOSED_SETUP, busy: false, ...(state === null ? {} : { state }) }).run(
          clearSnapShotSetupResume(),
        ),
    },
    subscriptions: ({ model }) => [
      model.recording !== null && Subscription.make("snap-shot-hold-shortcut", holdShortcut),
      pollingPermissions(model) && Subscription.make("snap-shot-permissions", permissionPolls),
      pollingPermissions(model) &&
        HtmlSubscription.onVisibility((visible) => Message.ChangedPageVisibility({ visible })),
      pollingPermissions(model) && HtmlSubscription.onWindow("focus", Message.FocusedWindow()),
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
                  flash: settings.snapShotFlash,
                  playSound: settings.snapShotPlaySound,
                  sound: settings.snapShotSound,
                  shortcut: settings.snapShotShortcut,
                }),
              ),
            ),
          ),
        ),
      ),
      Subscription.make(
        "snap-shot-appearance",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            Stream.zipLatest(core.themeState, core.systemDark).pipe(
              Stream.map(([theme, systemDark]) =>
                Message.ReceivedAppearance({
                  appearance: resolveCoreTheme(theme, systemDark).appearance,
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
              Stream.catch((error) =>
                Stream.succeed(Message.FailedRefresh({ message: error.message })),
              ),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const state = model.state;
      const available = state !== null && state.mode !== "unavailable";
      const feedbackUnavailable = snapShotFeedbackUnavailableMessage(state, m);
      const accessibilityUnavailable = snapShotAccessibilityUnavailableMessage(state, m);

      const shortcutRow = (current: DesktopSnapShotState) => {
        const managed = managedShortcut(current);
        const shortcutStatus = shortcutStatusText(
          model,
          current,
          snapShotShortcutStatus(current, m),
          m,
        );
        const changed = shortcutChanged(model);
        return Settings.Row(h, {
          id: "snap-shot-shortcut",
          title: m(msg("Capture shortcut")),
          description:
            current.linuxBackend === "picker"
              ? m(msg("Choose a window to capture from any app."))
              : m(msg("Capture the window you're using without switching apps.")),
          // A live region from the start, so the recorder's hints are heard.
          status: managed
            ? undefined
            : h.span
                .attr("role", "status")
                .class(shortcutStatus === null ? "sr-only" : "")
                .children(shortcutStatus),
          control: managed
            ? Button(h, {
                size: "xs",
                variant: "outline",
                disabled: model.busy,
                onPress: Message.PressedOpenSetup({ requested: "shortcut" }),
              }).children(m(msg("Change shortcut")))
            : h.div.class("flex items-center gap-2").children(
                ShortcutRecorder(h, m, model, {
                  target: "settings",
                  shown: changed ? model.candidate : (current.shortcut ?? model.savedShortcut),
                  label: changed ? null : (current.shortcutLabel ?? null),
                  disabled: model.busy,
                  allowModifierPairs: current.mode !== "portal",
                }),
                changed
                  ? [
                      Button(h, {
                        size: "xs",
                        disabled: !canSaveShortcut(model) || model.busy,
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
                    : null,
              ),
        });
      };

      // apps/web's sound menu: Off, or a sound with a button beside it that plays it.
      const soundRow = () => {
        const selection = model.playSound ? model.sound : "off";
        const off = m(msg({ context: "snapshot sound turned off" })`Off`);
        const click = m(msg({ context: "name of a camera-shutter sound" })`Click`);
        const whoosh = m(msg("Whoosh (Default)"));
        // apps/web's <T>Whoosh <span>(Default)</span></T>: the marker is muted inside the name.
        const [before = "", after = ""] = m(msg`Whoosh ${{ default: DEFAULT_SLOT }}`).split(
          DEFAULT_SLOT,
        );
        const whooshName = () =>
          h.span.children(
            before,
            h.span
              .class("text-muted-foreground")
              .children(m(msg({ context: "snapshot sound default marker" })`(Default)`)),
            after,
          );
        const label = selection === "off" ? off : selection === "soft-pop" ? whoosh : click;
        const sounds = [
          { value: "soft-pop", name: whoosh, play: m(msg("Play Whoosh")) },
          { value: "camera-shutter", name: click, play: m(msg("Play Click")) },
        ] as const;
        return Settings.Row(h, {
          id: "snap-shot-sound",
          title: m(msg("Capture sound")),
          description: m(msg("Choose the sound played when capture starts.")),
          control: Menu.Root(h, {
            key: "snap-shot-sound",
            props: {
              open: model.soundMenuOpen,
              align: "end",
              items: [
                { value: "off", label: off, checked: selection === "off" },
                ...sounds.flatMap((sound) => [
                  { value: sound.value, label: sound.name, checked: selection === sound.value },
                  { value: `play:${sound.value}`, label: sound.play },
                ]),
              ],
            },
            onEmit: Menu.events(h, {
              onOpen: () => Message.ChangedSoundMenu({ open: true }),
              onClose: () => Message.ChangedSoundMenu({ open: false }),
              onPick: (value) => Message.PickedSoundMenuItem({ value }),
            }),
            view: (menu) =>
              h.div.class("contents").children(
                menu
                  .trigger({ element: h.button.attr("type", "button") })
                  .attr("data-slot", "select-trigger")
                  .attr("aria-label", m(msg`Snapshot sound: ${{ sound: label }}`))
                  .disabled(!available)
                  .class(selectButtonClass("sm"), "w-auto min-w-0")
                  .children(
                    h.span
                      .class("min-w-0 flex-1 truncate text-left")
                      .children(selection === "soft-pop" ? whooshName() : label),
                    Icons.chevronDown(h, 14).class("-me-1 opacity-70"),
                  ),
                Menu.Popup(h, menu).children(
                  menu.radioGroup(h.div).children(
                    Menu.RadioItem(h, menu, { value: "off", closeOnClick: true })
                      .key("off")
                      .children(off),
                    sounds.map((sound) =>
                      h.div
                        .key(sound.value)
                        .class("grid grid-cols-[1fr_auto]")
                        .children(
                          Menu.RadioItem(h, menu, {
                            value: sound.value,
                            closeOnClick: true,
                          }).children(sound.value === "soft-pop" ? whooshName() : sound.name),
                          Menu.Item(h, menu, {
                            value: `play:${sound.value}`,
                            closeOnClick: false,
                          })
                            .attr("aria-label", sound.play)
                            .children(Icons.play(h, 16)),
                        ),
                    ),
                  ),
                ),
              ),
          }),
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
              description: snapShotDescription(state, m),
              status:
                model.busy && model.wizard === null
                  ? m(msg("Updating capture settings…"))
                  : model.refreshError !== null
                    ? `${m(msg("Couldn't check capture setup"))}. ${model.refreshError || m(msg("Try again."))}`
                    : snapShotStatus(state, model.enabled, m),
              control: h.div.class("flex items-center gap-2").children(
                model.enabled && !snapShotSetupComplete(state, model.includeAccessibility)
                  ? Button(h, {
                      size: "xs",
                      variant: "outline",
                      disabled: model.busy,
                      onPress: Message.PressedOpenSetup({ requested: "resume" }),
                    }).children(snapShotSetupButtonLabel(state, m))
                  : null,
                Switch(h, {
                  checked: model.enabled || model.wizard !== null,
                  disabled: !available || model.busy,
                  label: m(msg("Enable snapshots")),
                  onToggle: Message.ToggledEnabled(),
                }),
              ),
            }),
            model.enabled && available
              ? Settings.Row(h, {
                  id: "snap-shot-accessibility",
                  title: m(msg("Include app text")),
                  description: m(
                    msg("Include text and controls when the app makes them available."),
                  ),
                  status: accessibilityUnavailable,
                  control: Switch(h, {
                    checked: accessibilityUnavailable === undefined && model.includeAccessibility,
                    disabled: model.busy || accessibilityUnavailable !== undefined,
                    label: m(msg("Include app text in snapshots")),
                    onToggle: Message.ToggledAccessibility(),
                  }),
                })
              : null,
            model.enabled && available && state ? shortcutRow(state) : null,
            model.enabled && available ? soundRow() : null,
            model.enabled && available
              ? Settings.Row(h, {
                  id: "snap-shot-flash",
                  title: m(msg("Capture flash")),
                  description: m(msg("Show a gentle cue on the captured window.")),
                  status: feedbackUnavailable,
                  control: Switch(h, {
                    checked: model.flash && feedbackUnavailable === undefined,
                    disabled: feedbackUnavailable !== undefined,
                    label: m(msg("Flash captured window")),
                    onToggle: Message.ToggledFlash(),
                  }),
                })
              : null,
            model.enabled && available
              ? Settings.Row(h, {
                  id: "snap-shot-animations",
                  title: m(msg("Capture animations")),
                  description: m(msg("Animate captured windows into your draft.")),
                  status: feedbackUnavailable,
                  control: Switch(h, {
                    checked: model.animations && feedbackUnavailable === undefined,
                    disabled: model.busy || feedbackUnavailable !== undefined,
                    label: m(msg("Animate snapshots")),
                    onToggle: Message.ToggledAnimations(),
                  }),
                })
              : null,
          ],
        }),
        model.wizard !== null && state !== null
          ? SnapShotSetupDialog(h, m, model, model.wizard, state)
          : null,
      );
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(
        SaveSettings.layer,
        RunSetup.layer,
        PrepareSetup.layer,
        CheckSetupAccess.layer,
        RecheckPermissions.layer,
        EnableForSetup.layer,
        CheckShortcut.layer,
        ConfigCommands.layer,
        CopyBinding.layer,
      ),
    ),
  );
