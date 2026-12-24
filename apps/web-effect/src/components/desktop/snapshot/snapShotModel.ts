import * as UiSchema from "effect/ui/UiSchema";
import type * as Html from "effect/ui/html/Html";
import {
  DesktopCaptureConfigApplied,
  DesktopCaptureConfigPreview,
  DesktopSnapShotSetupAction,
  DesktopSnapShotShortcutAvailability,
  DesktopSnapShotState,
} from "@t3tools/contracts/ipc";
import {
  isModifierPairShortcut,
  SnapShotShortcut,
  SnapShotSound,
} from "@t3tools/contracts/settings";
import { KeybindingShortcut } from "@t3tools/contracts/keybindings";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { commandLabel, currentPlatform } from "../../settings/CoreKeybindingsLogic.ts";
import { CaptureSetupRequest, CaptureSetupStep } from "./snapShotSetup.ts";
import { sameSnapShotShortcut, snapShotKeybindingConflict } from "./snapShotShortcut.ts";

// The SnapShot settings page and its setup wizard share one Model: the wizard records the same
// shortcut, runs the same setup actions and shows the same desktop state as the page.

export const RecorderTarget = Schema.Literals(["settings", "config"]);
export type RecorderTarget = typeof RecorderTarget.Type;

const ConfigFailure = Schema.Struct({
  message: Schema.String,
  detail: Schema.NullOr(Schema.String),
});

/** apps/web's CaptureShortcutConfig, for Niri and Hyprland, inside the wizard's Shortcut step. */
export const ConfigPanel = Schema.Struct({
  preview: Schema.NullOr(DesktopCaptureConfigPreview),
  result: Schema.NullOr(DesktopCaptureConfigApplied),
  error: Schema.NullOr(ConfigFailure),
  working: Schema.NullOr(Schema.Literals(["reading", "writing"])),
  /** Keys recorded for the config, as the desktop's binding syntax takes them. */
  keys: Schema.NullOr(Schema.String),
  customFile: Schema.Boolean,
});
export type ConfigPanel = typeof ConfigPanel.Type;

export const CLOSED_CONFIG: ConfigPanel = {
  preview: null,
  result: null,
  error: null,
  working: null,
  keys: null,
  customFile: false,
};

/** apps/web's SnapShotSetupDialog while it is open. */
export const SetupWizard = Schema.Struct({
  step: CaptureSetupStep,
  /** Capture was on before setup opened, so closing setup leaves it on. */
  wasEnabled: Schema.Boolean,
  checking: Schema.Boolean,
  /** A "Check again" answered, so the step says what it found. */
  checked: Schema.Boolean,
  /** The last macOS permission check failed; the next poll retries it. */
  permissionCheckFailed: Schema.Boolean,
});
export type SetupWizard = typeof SetupWizard.Type;

/** Which step failed, for apps/web's error toast title. */
export const SetupFailure = Schema.Literals([
  "check",
  "setup",
  "shortcut-permissions",
  "save",
  "app-text",
  "verify",
]);
export type SetupFailure = typeof SetupFailure.Type;

export const Message = UiSchema.TaggedEnum({
  ReceivedSettings: {
    enabled: Schema.Boolean,
    includeAccessibility: Schema.Boolean,
    animations: Schema.Boolean,
    flash: Schema.Boolean,
    playSound: Schema.Boolean,
    sound: SnapShotSound,
    shortcut: SnapShotShortcut,
  },
  ReceivedKeybindings: {
    keybindings: Schema.Array(
      Schema.Struct({ command: Schema.String, shortcut: KeybindingShortcut }),
    ),
  },
  ReceivedState: { state: DesktopSnapShotState },
  ReceivedAppearance: { appearance: Schema.Literals(["light", "dark"]) },
  ToggledEnabled: {},
  ToggledAccessibility: {},
  ToggledAnimations: {},
  ToggledFlash: {},
  ChangedSoundMenu: { open: Schema.Boolean },
  /** A sound menu item: `off`, a sound, or `play:<sound>` to hear it. */
  PickedSoundMenuItem: { value: Schema.String },
  PressedSetup: { action: DesktopSnapShotSetupAction },
  Settled: { state: Schema.NullOr(DesktopSnapShotState) },
  Failed: { failure: SetupFailure, message: Schema.String },
  /** A background read of the capture state failed; the next one that succeeds clears it. */
  FailedRefresh: { message: Schema.String },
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
  CopiedBinding: { copied: Schema.Boolean },
  ResetCopiedBinding: {},
  PressedOpenSetup: { requested: CaptureSetupRequest },
  OpenedSetup: {
    step: CaptureSetupStep,
    wasEnabled: Schema.Boolean,
    state: Schema.NullOr(DesktopSnapShotState),
    error: Schema.NullOr(Schema.String),
  },
  PressedSetupStep: { step: CaptureSetupStep },
  PressedSetupCheckAgain: {},
  CheckedSetupAccess: {
    state: Schema.NullOr(DesktopSnapShotState),
    error: Schema.NullOr(Schema.String),
  },
  PolledPermissions: { state: Schema.NullOr(DesktopSnapShotState) },
  ChangedPageVisibility: { visible: Schema.Boolean },
  FocusedWindow: {},
  PressedSetupContinue: {},
  EnabledForSetup: { state: DesktopSnapShotState, verified: Schema.Boolean },
  PressedSetupFinish: {},
  SavedSetupShortcut: { state: DesktopSnapShotState },
  /** Closes setup; `completed` keeps capture on even when setup turned it on itself. */
  PressedCloseSetup: { completed: Schema.Boolean },
  ClosedSetup: { state: Schema.NullOr(DesktopSnapShotState) },
});
export type Message = typeof Message.Type;

export const Model = Schema.Struct({
  enabled: Schema.Boolean,
  includeAccessibility: Schema.Boolean,
  animations: Schema.Boolean,
  flash: Schema.Boolean,
  playSound: Schema.Boolean,
  sound: SnapShotSound,
  soundMenuOpen: Schema.Boolean,
  savedShortcut: Schema.NullOr(SnapShotShortcut),
  keybindings: Schema.Array(
    Schema.Struct({ command: Schema.String, shortcut: KeybindingShortcut }),
  ),
  state: Schema.NullOr(DesktopSnapShotState),
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  /** apps/web's `refreshError`: why the last background read of the capture state failed. */
  refreshError: Schema.NullOr(Schema.String),
  /** A shortcut recorded but not saved yet. */
  candidate: Schema.NullOr(SnapShotShortcut),
  recording: Schema.NullOr(RecorderTarget),
  /** apps/web's recorder hint: why the last key press while recording was not a shortcut. */
  recorderHint: Schema.NullOr(Schema.Literals(["needs-key", "needs-modifier"])),
  heldCodes: Schema.Array(Schema.String),
  /** The desktop's answer for `candidate`; `availability` is null while it checks. */
  check: Schema.NullOr(
    Schema.Struct({
      shortcut: SnapShotShortcut,
      availability: Schema.NullOr(DesktopSnapShotShortcutAvailability),
    }),
  ),
  config: ConfigPanel,
  /** Whether the page was last seen visible, so only a change rechecks permissions. */
  pageVisible: Schema.Boolean,
  /** The app's light or dark appearance, for the config review's diff. */
  appearance: Schema.Literals(["light", "dark"]),
  /** The manual binding was just copied, so its button says so for a moment. */
  bindingCopied: Schema.Boolean,
  wizard: Schema.NullOr(SetupWizard),
  /**
   * apps/web's resume marker as the page found it: whether capture was on before a setup macOS
   * interrupted. Cleared once setup reopens, or the user opens or closes it.
   */
  resume: Schema.NullOr(Schema.Boolean),
});
export type Model = typeof Model.Type;

export type H = Html.H<Message>;

export function managedShortcut(state: DesktopSnapShotState | null): boolean {
  return state?.linuxBackend === "niri" || state?.linuxBackend === "hyprland";
}

export function shortcutChanged(model: Model): boolean {
  return (
    !managedShortcut(model.state) &&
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

export function canSaveShortcut(model: Model): boolean {
  return (
    shortcutChanged(model) &&
    candidateConflict(model) === null &&
    model.check?.availability?.available === true
  );
}

/** apps/web's usePermissionStatus `enabled`: setup waits on macOS permissions at Access. */
export function pollingPermissions(model: Model): boolean {
  return (
    model.wizard?.step === "access" &&
    model.state?.macPermissions !== undefined &&
    !wizardBusy(model)
  );
}

/** apps/web's dialog `busy`: a setup action, a check, or a config read or write is running. */
export function wizardBusy(model: Model): boolean {
  return model.busy || model.wizard?.checking === true || model.config.working !== null;
}

/** apps/web's SnapShotSettings `shortcutStatus`, shown under the recorder on the page and in setup. */
/** What a recording shortcut tells the user: how to record, or why the last press didn't. */
export function recordingStatusText(model: Pick<Model, "recorderHint">, m: M): string {
  return model.recorderHint === "needs-key"
    ? m(msg("Add a letter, number, or function key to your shortcut."))
    : model.recorderHint === "needs-modifier"
      ? m(msg("Try a shortcut such as Ctrl+Shift+2."))
      : m(msg("Press your shortcut. Esc cancels."));
}

export function shortcutStatusText(
  model: Model,
  state: DesktopSnapShotState,
  fallback: string | null,
  m: M,
): string | null {
  const changed = shortcutChanged(model);
  const conflict = candidateConflict(model);
  const check = model.check;
  const display = changed ? model.candidate : (state.shortcut ?? model.savedShortcut);
  if (model.recording === "settings") return recordingStatusText(model, m);
  if (conflict !== null)
    return m(msg`T3 Code already uses this for "${{ command: commandLabel(conflict, m) }}".`);
  if (check !== null && check.availability === null) return m(msg("Checking shortcut…"));
  if (check?.availability)
    return check.availability.available ? m(msg("Ready to save.")) : check.availability.message;
  if (
    state.mode === "portal" &&
    !state.shortcutLabel &&
    display !== null &&
    isModifierPairShortcut(display)
  )
    return m(msg("Try a shortcut such as Ctrl+Shift+2."));
  return fallback;
}
