import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Validation from "effect/ui/Validation";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  ClientServerSettingsPatch,
  NotificationMode,
  type ClientSettings,
} from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ClientSettingsPatch } from "../../domain/settings/clientSettingsPatch.ts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { DesktopWindow } from "../../lib/desktop.ts";
import { asText, messagesFor } from "../../i18n/messages.ts";
import { ThemePaletteId } from "../../lib/theme.ts";
import * as ServerSettingsApi from "../../services/ServerSettingsApi.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import { OpenCloudSignIn } from "../cloud/t3ConnectCommands.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import { LiveDevicePreferences } from "../../queries/LiveDevicePreferences.ts";
import { LiveTheme } from "../../queries/LiveTheme.ts";
import { CheckFontFamily } from "../../queries/settings/CheckFontFamily.ts";
import { GetSpeechCatalog } from "../../queries/settings/GetSpeechCatalog.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import { LiveVoiceEnvironments } from "../../queries/settings/LiveVoiceEnvironments.ts";
import type { CoreVoiceEnvironment } from "../../services/SettingsCoreApi.ts";
import { rememberEnabledGrouping } from "./projectGroupingMemory.ts";
import type { SessionGrantsResult } from "./connections/connectionsData.ts";
import { LiveCloudAuth } from "../../queries/settings/LiveCloudAuth.ts";
import {
  CoreDevicePreferences,
  CoreDevicePreferencesPatch,
  CoreMicrophone,
  CoreServerState,
  CoreSpeechAction,
  CoreSpeechCatalog,
  errorMessage,
  NotificationPermission,
} from "../../domain/settings/CoreSettingsDomain.ts";
import { parseThemeBatch, parseThemeFiles } from "./CoreThemeImport.ts";
import { editableThemeRoleFor, isThemeColorRole } from "./themeEditorFamilies.ts";
import { formatBytes } from "./DataFormat.ts";
import {
  CoreAppearanceMode,
  CoreThemeState,
  CoreThemeStatePatch,
  resolveCoreTheme,
  standardColors,
  themeColorsFor,
  themeIdFromName,
  withInstalledThemeId,
  themeMergeTarget,
  themeModes,
  findTheme,
  CoreThemeDefinition,
  CoreThemeSyntax,
} from "../../domain/settings/CoreThemes.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { type FoldTargets, foldsHoldingTarget, openFoldsOnSearchJump } from "./searchFallbacks.ts";
import { Alert, Settings, Skeleton, Toast } from "../../ui/index.ts";
import { DiscoverInstalledFonts, LiveInstalledFonts } from "../../queries/LiveInstalledFonts.ts";

/**
 * One component shape for every core settings page: it reads the device client settings, the
 * device-local preferences and (when asked) the server's settings, and writes patches back.
 */
export const CoreFormProps = Schema.Struct({
  ...SettingsSectionProps.fields,
  theme: Schema.optionalKey(Schema.Literals(["dark", "light"])),
  palette: Schema.optionalKey(ThemePaletteId),
  inAppNotifications: Schema.optionalKey(Schema.Boolean),
  /** apps/web's useHiddenSettingsState `captainsEnabled`: on for any connected environment. */
  captainsEnabled: Schema.optionalKey(Schema.Boolean),
});
export type CoreFormProps = typeof CoreFormProps.Type;

export const FontFamilyKey = Schema.Literals([
  "fontFamilySans",
  "fontFamilyCode",
  "fontFamilyComposer",
  "fontFamilyTerminal",
]);
export type FontFamilyKey = typeof FontFamilyKey.Type;

/**
 * The font families as typed, before they're saved. The device checks each one (installed, and
 * monospace where asked) as a debounced query; a family it refuses is never saved.
 */
export const FontFamilyValidation = Validation.make(
  {
    fontFamilySans: {},
    fontFamilyCode: {},
    fontFamilyComposer: {},
    fontFamilyTerminal: {},
  },
  { mode: "onBlur" },
);
export type FontFamilyForm = typeof FontFamilyValidation.State.Type;

const EMPTY_FONT_FORM = FontFamilyValidation.init({
  fontFamilySans: "",
  fontFamilyCode: "",
  fontFamilyComposer: "",
  fontFamilyTerminal: "",
});

/** Code and terminal fonts must be monospace; the interface and prompt fonts need not be. */
const FONT_IS_MONOSPACE: Readonly<Record<FontFamilyKey, boolean>> = {
  fontFamilySans: false,
  fontFamilyCode: true,
  fontFamilyComposer: false,
  fontFamilyTerminal: true,
};

/** The check a typed family needs, or undefined while the field is untouched or empty. */
const fontCheckArgs = (form: FontFamilyForm, key: FontFamilyKey) => {
  const family = form.values[key].trim();
  return form.edited.includes(key) && family.length > 0
    ? { family, monospace: FONT_IS_MONOSPACE[key] }
    : undefined;
};

/** Forgets a field's draft, so it shows the saved value again. */
const clearFontDraft = (form: FontFamilyForm, key: FontFamilyKey): FontFamilyForm => ({
  ...form,
  values: { ...form.values, [key]: "" },
  edited: form.edited.filter((name) => name !== key),
  touched: form.touched.filter((name) => name !== key),
});

/** The import or editor dialog the theme library has open. */
export const CoreThemeDialog = Schema.Union([
  Schema.TaggedStruct("Import", {
    text: Schema.String,
    error: Schema.NullOr(Schema.String),
    fileName: Schema.NullOr(Schema.String),
    dropActive: Schema.Boolean,
  }),
  Schema.TaggedStruct("Editor", {
    editingId: Schema.NullOr(Schema.String),
    name: Schema.String,
    appearance: Schema.Literals(["light", "dark"]),
    colors: Schema.Record(Schema.String, Schema.String),
    /** Colors edited for the other appearance, kept while this one shows. */
    palettes: Schema.optionalKey(
      Schema.Struct({
        light: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        dark: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
    /** The source theme's code colors, kept when the theme saves. */
    syntax: Schema.optionalKey(CoreThemeSyntax),
    /** Besides the one shown, the palettes a new theme saves: its source's and those edited. */
    saves: Schema.optionalKey(Schema.Array(Schema.Literals(["light", "dark"]))),
    /** The "Filter colors" field's text. */
    colorQuery: Schema.optionalKey(Schema.String),
    /** The color whose uses the app spotlights, as apps/web's selected role. */
    selectedRole: Schema.optionalKey(Schema.String),
    /** How many places the spotlight found, once it has looked. */
    usageCount: Schema.optionalKey(Schema.Number),
    /** Inspect is armed: the next press in the app picks the color under it. */
    inspecting: Schema.optionalKey(Schema.Boolean),
    /** Counts picks, so each one scrolls its row into view once. */
    picks: Schema.optionalKey(Schema.Number),
    error: Schema.NullOr(Schema.String),
  }),
]);
export type CoreThemeDialog = typeof CoreThemeDialog.Type;

export const CoreFormModel = Schema.Struct({
  server: Schema.NullOr(CoreServerState),
  serverError: Schema.NullOr(Schema.String),
  open: Schema.Record(Schema.String, Schema.Boolean),
  /** Folds opened at least once, which a fold keeping its rows mounted reads. */
  opened: Schema.Record(Schema.String, Schema.Boolean),
  drafts: Schema.Record(Schema.String, Schema.String),
  savingServer: Schema.Boolean,
  microphones: Schema.Array(CoreMicrophone),
  systemDark: Schema.Boolean,
  fonts: FontFamilyValidation.State,
  /** Fonts committed while their check was still running; each saves once its check passes. */
  pendingFonts: Schema.Array(FontFamilyKey),
  /** The family field that has focus, whose picker opens once the installed fonts arrive. */
  fontFocus: Schema.NullOr(FontFamilyKey),
  themeDialog: Schema.NullOr(CoreThemeDialog),
  removeThemeId: Schema.NullOr(Schema.String),
  /** A speech action's failure; a failed catalog read shows from its query. */
  speechError: Schema.NullOr(Schema.String),
  speechBusy: Schema.Boolean,
  status: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type CoreFormModel = typeof CoreFormModel.Type;

/** A draft's text field, by draft id, which `CommittedDrafts` can focus. */
export const DraftField = Html.ref("CoreFormDraftField", "textarea");

export const CoreFormMessage = UiSchema.TaggedEnum({
  PressedCloudSignIn: {},
  ReceivedServerState: { state: CoreServerState },
  FailedServerState: { message: Schema.String },
  ChangedClientSettings: { patch: ClientSettingsPatch },
  ChangedDevicePreferences: { patch: CoreDevicePreferencesPatch },
  ChangedServerSettings: { patch: ClientServerSettingsPatch },
  SucceededUpdateServerSettings: {},
  FailedUpdateServerSettings: { message: Schema.String },
  ToggledFold: { id: Schema.String },
  /** A menu or dialog that reports open and close separately, such as a `Menu`'s events. */
  ChangedFold: { id: Schema.String, open: Schema.Boolean },
  UpdatedDraft: { id: Schema.String, value: Schema.String },
  /** A settings write that also empties the drafts it came from, as a dictionary add does. */
  CommittedDrafts: {
    clear: Schema.Array(Schema.String),
    /** The draft whose `DraftField` takes focus again, as a disabled Add button drops it. */
    focus: Schema.optional(Schema.String),
    client: Schema.optional(ClientSettingsPatch),
    server: Schema.optional(ClientServerSettingsPatch),
  },
  SelectedNotificationMode: { mode: NotificationMode },
  CompletedRequestNotificationPermission: {
    mode: NotificationMode,
    permission: NotificationPermission,
  },
  PressedCopy: { text: Schema.String, label: Schema.String },
  SucceededCopyText: { label: Schema.String },
  FailedCopyText: { message: Schema.String },
  ReceivedSystemDark: { dark: Schema.Boolean },
  ChangedThemeState: { patch: CoreThemeStatePatch },
  UpdatedFontFamily: { key: FontFamilyKey, value: Schema.String },
  CommittedFontFamily: { key: FontFamilyKey },
  CheckedFontFamily: { key: FontFamilyKey },
  /** apps/web asks for the installed fonts when a family field takes focus. */
  FocusedFontFamily: { key: FontFamilyKey },
  BlurredFontFamily: {},
  PickedFontFamily: { key: FontFamilyKey, family: Schema.String },
  RefusedFontFamily: { family: Schema.String },
  PressedImportTheme: {},
  UpdatedThemeImportText: { value: Schema.String },
  ChoseThemeFile: { file: Schema.instanceOf(File) },
  /** Several files, which install at once as apps/web's batch import does. */
  ChoseThemeFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  /** The desktop app's native picker, which reads the file in its main process. */
  PressedChooseThemeFiles: {},
  PickedThemeFile: { name: Schema.String, text: Schema.String },
  CancelledThemeFilePicker: {},
  ChangedThemeDrop: { active: Schema.Boolean },
  InstalledThemeCollection: {
    collectionId: Schema.String,
    themes: Schema.Array(CoreThemeDefinition),
  },
  SucceededReadThemeFile: { text: Schema.String },
  /** `failures` are files that could not be read, already worded for the viewer. */
  ReadThemeBatch: {
    files: Schema.Array(Schema.Struct({ name: Schema.String, text: Schema.String })),
    failures: Schema.Array(Schema.String),
  },
  FailedReadThemeFile: { message: Schema.String },
  PressedInstallThemes: {},
  /** `copyOf` names the card a Duplicate copies, the standard theme included. */
  PressedCreateTheme: {
    seedId: Schema.NullOr(Schema.String),
    copyOf: Schema.optionalKey(Schema.String),
  },
  PressedEditTheme: { id: Schema.String },
  UpdatedThemeEditorName: { value: Schema.String },
  SelectedThemeEditorAppearance: { appearance: Schema.Literals(["light", "dark"]) },
  UpdatedThemeEditorColor: { role: Schema.String, value: Schema.String },
  UpdatedThemeColorFilter: { value: Schema.String },
  ToggledThemeRoleUsage: { role: Schema.String },
  CountedThemeRoleUsage: { count: Schema.Number },
  PressedInspectThemeColors: {},
  PickedInspectedThemeRole: { role: Schema.String },
  DisarmedThemeInspect: {},
  CancelledThemeInspect: {},
  PressedSaveTheme: {},
  ClosedThemeDialog: {},
  PressedRemoveTheme: { id: Schema.String },
  PressedConfirmRemoveTheme: {},
  PressedCancelRemoveTheme: {},
  PressedSpeechAction: { action: CoreSpeechAction },
  PressedRefreshSpeech: {},
  SucceededSpeechAction: {},
  FailedSpeechAction: { message: Schema.String },
  PressedInAppNotifications: {},
  PressedNotificationsOnlyWhenNeeded: {},
  PressedOpenSection: { section: Schema.String },
  PressedRefreshMicrophones: {},
  CompletedListMicrophones: { devices: Schema.Array(CoreMicrophone) },
  DismissedStatus: {},
});
export type CoreFormMessage = typeof CoreFormMessage.Type;

export const CoreFormEvents = UiSchema.TaggedEnum({
  SelectedTheme: { theme: Schema.Literals(["dark", "light"]) },
  SelectedPalette: { palette: ThemePaletteId },
  ToggledInAppNotifications: {},
  SelectedSection: { section: Schema.String },
});
export type CoreFormEvents = typeof CoreFormEvents.Type;

export class UpdateClientSettings extends Command.Service<UpdateClientSettings>()(
  "t3/settingsCore/UpdateClientSettings",
  { args: { patch: ClientSettingsPatch }, success: Component.Noop, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ patch }) => api.updateClientSettings(patch).pipe(Effect.as(Component.noop));
    }),
  );
}

class UpdateDevicePreferences extends Command.Service<UpdateDevicePreferences>()(
  "t3/settingsCore/UpdateDevicePreferences",
  { args: { patch: CoreDevicePreferencesPatch }, success: Component.Noop, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ patch }) => api.updateDevicePreferences(patch).pipe(Effect.as(Component.noop));
    }),
  );
}

class UpdateServerSettings extends Command.Service<UpdateServerSettings>()(
  "t3/settingsCore/UpdateServerSettings",
  { args: { patch: ClientServerSettingsPatch }, success: CoreFormMessage, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // The scoped environment's settings, as the page's scope picker chose.
      const api = yield* ServerSettingsApi.ServerSettingsApi;
      return ({ patch }) =>
        api.updateServerSettings(patch).pipe(
          Effect.match({
            onSuccess: () => CoreFormMessage.SucceededUpdateServerSettings(),
            onFailure: (error) =>
              CoreFormMessage.FailedUpdateServerSettings({
                message: ServerSettingsApi.serverSettingsErrorText(error),
              }),
          }),
        );
    }),
  );
}

class RequestNotificationPermission extends Command.Service<RequestNotificationPermission>()(
  "t3/settingsCore/RequestNotificationPermission",
  { args: { mode: NotificationMode }, success: CoreFormMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ mode }) =>
        api.requestNotificationPermission.pipe(
          Effect.map((permission) =>
            CoreFormMessage.CompletedRequestNotificationPermission({ mode, permission }),
          ),
        );
    }),
  );
}

class CopyText extends Command.Service<CopyText>()("t3/settingsCore/CopyText", {
  args: { text: Schema.String, label: Schema.String },
  success: CoreFormMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ text, label }) =>
        api.copyText(text).pipe(
          Effect.match({
            onSuccess: () => CoreFormMessage.SucceededCopyText({ label }),
            onFailure: (error) =>
              CoreFormMessage.FailedCopyText({ message: SettingsCoreApi.coreErrorText(error) }),
          }),
        );
    }),
  );
}

class ListMicrophones extends Command.Service<ListMicrophones>()(
  "t3/settingsCore/ListMicrophones",
  { args: {}, success: CoreFormMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        api.listMicrophones.pipe(
          Effect.map((devices) => CoreFormMessage.CompletedListMicrophones({ devices })),
        );
    }),
  );
}

class UpdateThemeState extends Command.Service<UpdateThemeState>()(
  "t3/settingsCore/UpdateThemeState",
  { args: { patch: CoreThemeStatePatch }, success: Component.Noop, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ patch }) => api.updateThemeState(patch).pipe(Effect.as(Component.noop));
    }),
  );
}

class ReadThemeFile extends Command.Service<ReadThemeFile>()("t3/settingsCore/ReadThemeFile", {
  args: { file: Schema.instanceOf(File) },
  success: CoreFormMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ file }) =>
        api.readTextFile(file).pipe(
          Effect.match({
            onSuccess: (text) => CoreFormMessage.SucceededReadThemeFile({ text }),
            onFailure: (error) =>
              CoreFormMessage.FailedReadThemeFile({
                message: SettingsCoreApi.coreErrorText(error),
              }),
          }),
        );
    }),
  );
}

// The main process leaves an oversized file's text empty (apps/web's limit is 256 KB).
const MAX_THEME_FILE_BYTES = 256 * 1024;

const oversizedThemeFile = (locale: string, size: number) =>
  messagesFor(locale)(
    msg`That file is ${{ size: formatBytes(size) }}. Theme files are only a few KB, so this one was not read (limit ${{ limit: formatBytes(MAX_THEME_FILE_BYTES) }}).`,
  );

type ThemeBatch = {
  readonly files: Array<{ readonly name: string; readonly text: string }>;
  readonly failures: Array<string>;
};

class ReadThemeFiles extends Command.Service<ReadThemeFiles>()("t3/settingsCore/ReadThemeFiles", {
  args: { files: Schema.Array(Schema.instanceOf(File)), locale: Schema.String },
  success: CoreFormMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ files, locale }) =>
        Effect.gen(function* () {
          const batch: ThemeBatch = { files: [], failures: [] };
          for (const file of files) {
            if (file.size > MAX_THEME_FILE_BYTES) {
              batch.failures.push(`${file.name}: ${oversizedThemeFile(locale, file.size)}`);
              continue;
            }
            const text = yield* Effect.result(api.readTextFile(file));
            if (text._tag === "Success") batch.files.push({ name: file.name, text: text.success });
            else
              batch.failures.push(
                `${file.name}: ${messagesFor(locale)(SettingsCoreApi.coreErrorText(text.failure))}`,
              );
          }
          return CoreFormMessage.ReadThemeBatch(batch);
        });
    }),
  );
}

class PickThemeFiles extends Command.Service<PickThemeFiles>()("t3/settingsCore/PickThemeFiles", {
  args: { locale: Schema.String },
  success: CoreFormMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ locale }) =>
        host.pickThemeFiles.pipe(
          Effect.map((picked) => {
            if (picked && picked.length > 1) {
              const batch: ThemeBatch = { files: [], failures: [] };
              for (const file of picked) {
                if (file.size > MAX_THEME_FILE_BYTES)
                  batch.failures.push(`${file.name}: ${oversizedThemeFile(locale, file.size)}`);
                else batch.files.push({ name: file.name, text: file.text });
              }
              return CoreFormMessage.ReadThemeBatch(batch);
            }
            const file = picked?.[0];
            if (file === undefined) return CoreFormMessage.CancelledThemeFilePicker();
            if (file.size > MAX_THEME_FILE_BYTES) {
              return CoreFormMessage.FailedReadThemeFile({
                message: oversizedThemeFile(locale, file.size),
              });
            }
            return CoreFormMessage.PickedThemeFile({ name: file.name, text: file.text });
          }),
          Effect.catch((error) =>
            Effect.succeed(CoreFormMessage.FailedReadThemeFile({ message: error.message })),
          ),
        );
    }),
  );
}

/** Reads the speech catalog again, as after the environment installs or removes a model. */
class RefreshSpeech extends Command.Service<RefreshSpeech>()("t3/settingsCore/RefreshSpeech", {
  args: {},
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => GetSpeechCatalog.invalidate().pipe(Effect.as(Component.noop))),
  );
}

class RunSpeechAction extends Command.Service<RunSpeechAction>()(
  "t3/settingsCore/RunSpeechAction",
  {
    args: { environmentId: EnvironmentId, action: CoreSpeechAction },
    success: CoreFormMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ environmentId, action }) =>
        api.runSpeechAction(environmentId, action).pipe(
          Effect.match({
            onSuccess: () => CoreFormMessage.SucceededSpeechAction(),
            onFailure: (error) =>
              CoreFormMessage.FailedSpeechAction({ message: SettingsCoreApi.coreErrorText(error) }),
          }),
          // Either way the catalog may have changed.
          Effect.tap(() => GetSpeechCatalog.invalidate()),
        );
    }),
  );
}

/** A theme id free in the library, so a copy never replaces the theme it was made from. */
/** The theme's code colors for the appearance the editor saves, as apps/web's editor keeps them. */
function editorSyntax(
  theme: { readonly syntax?: CoreThemeSyntax | undefined } | null,
  appearance: "light" | "dark",
): CoreThemeSyntax | undefined {
  const styles = theme?.syntax?.[appearance];
  if (!styles) return undefined;
  return appearance === "dark" ? { dark: styles } : { light: styles };
}

type ThemeEditor = Extract<CoreThemeDialog, { _tag: "Editor" }>;

const otherAppearance = (appearance: "light" | "dark") =>
  appearance === "light" ? "dark" : "light";

/** The draft's colors for `appearance`: edited, else the edited theme's own, else the standard. */
function editorColorsFor(
  dialog: ThemeEditor,
  editing: CoreThemeDefinition | null,
  appearance: "light" | "dark",
): Readonly<Record<string, string>> {
  if (appearance === dialog.appearance) return dialog.colors;
  return (
    dialog.palettes?.[appearance] ??
    (editing === null ? null : themeColorsFor(editing, appearance)) ??
    standardColors(appearance)
  );
}

/** The draft shown in `appearance`, the colors of the one it leaves kept. */
/** apps/web clearInspectorSelection: Inspect off and nothing spotlit. */
const withoutInspection = ({
  inspecting: _inspecting,
  selectedRole: _role,
  usageCount: _count,
  ...dialog
}: ThemeEditor): ThemeEditor => dialog;

const inEditor =
  (edit: (dialog: ThemeEditor) => ThemeEditor) =>
  (dialog: CoreThemeDialog | null): CoreThemeDialog | null =>
    dialog?._tag === "Editor" ? edit(dialog) : dialog;

function withEditorAppearance(
  dialog: ThemeEditor,
  editing: CoreThemeDefinition | null,
  appearance: "light" | "dark",
): ThemeEditor {
  if (dialog.appearance === appearance) return dialog;
  return {
    ...dialog,
    appearance,
    colors: { ...editorColorsFor(dialog, editing, appearance) },
    palettes: { ...dialog.palettes, [dialog.appearance]: dialog.colors },
  };
}

/**
 * apps/web's appearanceLockReason: an edited theme keeps the palettes it has, and a new theme
 * named like an installed one adds only the palette that one lacks.
 */
export function themeEditorLock(
  state: CoreThemeState,
  dialog: ThemeEditor,
  appearance: "light" | "dark",
): string | null {
  const editing = state.customThemes.find((theme) => theme.id === dialog.editingId) ?? null;
  if (editing !== null) {
    if (themeModes(editing).includes(appearance)) return null;
    return appearance === "light"
      ? asText(
          msg`“${{ label: editing.label }}” has no light palette. Create a theme with the same name to add one.`,
        )
      : asText(
          msg`“${{ label: editing.label }}” has no dark palette. Create a theme with the same name to add one.`,
        );
  }
  const target = themeMergeTarget(state, dialog.name, null);
  if (target === null || !themeModes(target).includes(appearance)) return null;
  return appearance === "light"
    ? asText(msg`“${{ label: target.label }}” already has a light palette.`)
    : asText(msg`“${{ label: target.label }}” already has a dark palette.`);
}

/** apps/web's handleSubmit: the patch a save writes, or the error it stops on. */
function savedThemePatch(
  state: CoreThemeState,
  dialog: ThemeEditor,
  name: string,
): { readonly patch: CoreThemeStatePatch } | { readonly error: string } {
  const editing = state.customThemes.find((theme) => theme.id === dialog.editingId) ?? null;
  const target = themeMergeTarget(state, name, dialog.editingId);
  const draftCss = editing?.css ?? "";
  if (target?.css && draftCss && target.css !== draftCss) {
    return {
      error: asText(
        msg`“${{ label: target.label }}” has different custom CSS. Use the same CSS or pick another name.`,
      ),
    };
  }
  const css = draftCss || target?.css;
  const colorsOf = (appearance: "light" | "dark") => editorColorsFor(dialog, editing, appearance);
  // A merge keeps the target's name and id; the palettes it adds become its variants.
  const merged = (
    modes: ReadonlyArray<"light" | "dark">,
    into: CoreThemeDefinition,
    syntax: CoreThemeSyntax | undefined,
  ): CoreThemeDefinition => ({
    ...into,
    variants: {
      ...into.variants,
      ...Object.fromEntries(modes.map((mode) => [mode, { ...colorsOf(mode) }])),
    },
    ...(css ? { css } : {}),
    syntax: { ...into.syntax, ...syntax },
  });
  const selectMerged = (theme: CoreThemeDefinition, without: string | null) => ({
    patch: {
      customThemes: state.customThemes
        .filter((candidate) => candidate.id !== without)
        .map((candidate) => (candidate.id === theme.id ? theme : candidate)),
      preference: theme.id,
      halves: { light: null, dark: null },
    },
  });
  if (editing !== null && target !== null) {
    const edited = themeModes(editing);
    const taken = themeModes(target);
    const collision = edited.find((mode) => taken.includes(mode));
    if (collision !== undefined) {
      return {
        error:
          collision === "light"
            ? asText(
                msg`“${{ label: target.label }}” already has a light palette. Pick another name.`,
              )
            : asText(
                msg`“${{ label: target.label }}” already has a dark palette. Pick another name.`,
              ),
      };
    }
    const syntax = Object.fromEntries(
      edited.flatMap((mode) => {
        const styles = editing.syntax?.[mode];
        return styles === undefined ? [] : [[mode, styles]];
      }),
    );
    return selectMerged(merged(edited, target, syntax), editing.id);
  }
  if (editing !== null) {
    const base = editing.appearance;
    const variant = otherAppearance(base);
    const theme: CoreThemeDefinition = {
      id: editing.id,
      label: name,
      appearance: base,
      colors: { ...colorsOf(base) },
      ...(themeModes(editing).length > 1
        ? { variants: { [variant]: { ...colorsOf(variant) } } }
        : {}),
      ...(editing.collection ? { collection: editing.collection } : {}),
      ...(css ? { css } : {}),
      ...(editing.syntax ? { syntax: editing.syntax } : {}),
    };
    // An edit keeps what is selected, so a mix holding the edited theme stays as it was.
    return {
      patch: {
        customThemes: state.customThemes.map((candidate) =>
          candidate.id === theme.id ? theme : candidate,
        ),
      },
    };
  }
  if (target !== null) {
    if (themeModes(target).includes(dialog.appearance)) {
      return {
        error: asText(
          msg`“${{ label: target.label }}” already has light and dark palettes. Pick another name.`,
        ),
      };
    }
    return selectMerged(
      merged([dialog.appearance], target, editorSyntax(dialog, dialog.appearance)),
      null,
    );
  }
  const id = freeThemeId(state, themeIdFromName(name));
  const variant = otherAppearance(dialog.appearance);
  const theme: CoreThemeDefinition = {
    id,
    label: name,
    appearance: dialog.appearance,
    colors: dialog.colors,
    ...(dialog.saves?.includes(variant)
      ? { variants: { [variant]: { ...colorsOf(variant) } } }
      : {}),
    ...(dialog.syntax ? { syntax: dialog.syntax } : {}),
  };
  return {
    patch: {
      customThemes: [...state.customThemes, theme],
      // A new theme fills only its own half, so the other appearance keeps its theme.
      halves: { ...state.halves, [dialog.appearance]: id },
    },
  };
}

function freeThemeId(state: CoreThemeState, base: string): string {
  const taken = (id: string) => findTheme(state, id) !== null;
  if (!taken(base)) return base;
  let index = 2;
  while (taken(`${base}-${index}`)) index += 1;
  return `${base}-${index}`;
}

/** Installs imported themes (replacing same-id custom ones) and selects the first. */
function installThemes(
  state: CoreThemeState,
  themes: ReadonlyArray<CoreThemeDefinition>,
): CoreThemeStatePatch {
  const custom = new Map(state.customThemes.map((theme) => [theme.id, theme]));
  for (const parsed of themes) {
    const theme = withInstalledThemeId(parsed, state.customThemes);
    const builtIn = findTheme(state, theme.id) !== null && !custom.has(theme.id);
    if (builtIn) throw new Error(asText(msg`The theme id "${{ id: theme.id }}" is reserved.`));
    custom.set(theme.id, theme);
  }
  const first = withInstalledThemeId(themes[0]!, state.customThemes);
  return {
    customThemes: [...custom.values()],
    preference: first.id,
    halves: { light: null, dark: null },
  };
}

/**
 * Status and error text is stored as given: `msg()` text from this app (see `asText`) resolves in
 * the UI language, and anything else (server errors) has no translation, so it shows as it came.
 */
export function resolveCopy(m: M, text: string): string {
  return m(text);
}

function needsDesktopNotifications(mode: NotificationMode): boolean {
  return mode === "notifications" || mode === "notifications-and-sound";
}

export interface CoreFormContext {
  /** Resolves `msg()` copy in the UI language. */
  readonly m: M;
  readonly model: CoreFormModel;
  readonly props: CoreFormProps;
  readonly client: ClientSettings;
  readonly device: CoreDevicePreferences;
  readonly server: CoreServerState | null;
  /** The theme library, on pages that follow it; null until it arrives. */
  readonly theme: CoreThemeState | null;
  /** T3 Connect's sign-in state, on pages that follow it; null until known. */
  readonly cloudAuthStatus: CloudAuth.CloudAuthState["status"] | null;
  /** This window is the desktop app. */
  readonly desktop: boolean;
  /**
   * apps/web's destination `prepared`: the environment this device transcribes on locally, when
   * it is connected, can transcribe, and lets this session dictate. Null otherwise.
   */
  readonly speechEnvironmentId: EnvironmentId | null;
  /** That environment's speech catalog, on pages that load it; null until it arrives. */
  readonly speech: CoreSpeechCatalog | null;
  /** Why the catalog couldn't be read, or a speech action failed. */
  readonly speechError: string | null;
  /** Each font family field as typed and checked. */
  readonly fonts: Validation.Validated<FontFamilyForm["values"]>["fields"];
  /** The browser lists the installed fonts, so each family is picked from them (apps/web). */
  readonly installedFonts: boolean;
}

const loaded = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
  AsyncResult.isSuccess(result) ? result.value : null;

/** The environment a device that transcribes on an environment (not a cloud provider) chose. */
const localVoiceEnvironmentOf = (device: CoreDevicePreferences | null) =>
  device?.voiceDestination === "environment" ? device.voiceEnvironmentId : null;

/** apps/web's useVoiceTranscriptionDestination `prepared`, for a local environment choice. */
function speechEnvironmentOf(
  device: CoreDevicePreferences | null,
  environments: ReadonlyArray<CoreVoiceEnvironment> | null,
  grants: SessionGrantsResult | null,
): EnvironmentId | null {
  const environmentId = localVoiceEnvironmentOf(device);
  const environment = environments?.find((entry) => entry.environmentId === environmentId);
  return environment !== undefined &&
    environment.connected &&
    environment.voiceTranscription === true &&
    grantsScope(grants, AuthOrchestrationOperateScope)
    ? environment.environmentId
    : null;
}

const fontErrors = (result: AsyncResult.AsyncResult<string | null, never>) =>
  AsyncResult.map(result, (problem) => (problem === null ? [] : [problem]));

type FontChecks = {
  readonly fontSans: AsyncResult.AsyncResult<string | null, never>;
  readonly fontCode: AsyncResult.AsyncResult<string | null, never>;
  readonly fontComposer: AsyncResult.AsyncResult<string | null, never>;
  readonly fontTerminal: AsyncResult.AsyncResult<string | null, never>;
};

/** One function derives the font fields for `view` and `update`, as 06_forms/20 has it. */
const validateFonts = (form: FontFamilyForm, queries: FontChecks) =>
  FontFamilyValidation.validate(form, {
    fontFamilySans: fontErrors(queries.fontSans),
    fontFamilyCode: fontErrors(queries.fontCode),
    fontFamilyComposer: fontErrors(queries.fontComposer),
    fontFamilyTerminal: fontErrors(queries.fontTerminal),
  });

const checkedFont = (key: FontFamilyKey) => (result: AsyncResult.AsyncResult<string | null>) =>
  AsyncResult.isSuccess(result) && !result.waiting
    ? CoreFormMessage.CheckedFontFamily({ key })
    : undefined;

export type CoreFormH = Html.H<CoreFormMessage>;

/** Shorthands that section views use to write one setting. */
export const setClient = (patch: ClientSettingsPatch) =>
  CoreFormMessage.ChangedClientSettings({ patch });
export const setServer = (patch: typeof ClientServerSettingsPatch.Type) =>
  CoreFormMessage.ChangedServerSettings({ patch });
export const setDevice = (patch: CoreDevicePreferencesPatch) =>
  CoreFormMessage.ChangedDevicePreferences({ patch });
export const toggleFold = (id: string) => CoreFormMessage.ToggledFold({ id });
export const setFold = (id: string, open: boolean) => CoreFormMessage.ChangedFold({ id, open });
export const setTheme = (patch: CoreThemeStatePatch) =>
  CoreFormMessage.ChangedThemeState({ patch });
export const setAppearanceMode = (appearanceMode: CoreAppearanceMode) =>
  CoreFormMessage.ChangedThemeState({ patch: { appearanceMode } });

export function makeCoreSettingsForm<C extends View.Children<CoreFormMessage>>(options: {
  readonly name: string;
  /** Also follow the server's settings; rows that write them stay disabled until it arrives. */
  readonly server: boolean;
  /** Ask the browser for its microphones when the page opens. */
  readonly microphones?: boolean;
  /** Load the environment's transcription status and models when the page opens. */
  readonly speech?: boolean;
  /** Follow apps/web's theme library and the OS appearance. */
  readonly theme?: boolean;
  /** Follow the installed font list, for font family rows that pick from it. */
  readonly installedFonts?: boolean;
  /** Follow T3 Connect's sign-in state, for rows that offer sign-in. */
  readonly cloudAuth?: boolean;
  /** apps/web's AdvancedSettings `targetIds`: each fold opens when a search jump names a row in it. */
  readonly foldTargets?: FoldTargets<string>;
  readonly view: (h: CoreFormH, context: CoreFormContext) => C;
}) {
  return Html.component({
    name: options.name,
    props: CoreFormProps,
    model: CoreFormModel,
    message: CoreFormMessage,
    events: CoreFormEvents,
    // Optional so a page renders English when mounted without App, as in its tests.
    reads: { i18n: I18n, desktop: DesktopWindow },
    queries: {
      client: { query: LiveClientSettings, args: () => ({}) },
      device: { query: LiveDevicePreferences, args: () => ({}) },
      theme: { query: LiveTheme, args: () => (options.theme ? {} : undefined) },
      cloudAuth: { query: LiveCloudAuth, args: () => (options.cloudAuth ? {} : undefined) },
      voiceEnvironments: {
        query: LiveVoiceEnvironments,
        args: () => (options.speech ? {} : undefined),
      },
      voiceGrants: {
        query: GetSessionGrants,
        args: ({ queries }) => {
          const environmentId = localVoiceEnvironmentOf(loaded(queries.device));
          return options.speech && environmentId !== null ? { environmentId } : undefined;
        },
      },
      speech: {
        query: GetSpeechCatalog,
        args: ({ queries }) => {
          const environmentId = speechEnvironmentOf(
            loaded(queries.device),
            loaded(queries.voiceEnvironments),
            loaded(queries.voiceGrants),
          );
          return options.speech && environmentId !== null ? { environmentId } : undefined;
        },
      },
      installedFonts: {
        query: LiveInstalledFonts,
        args: () => (options.installedFonts === true ? {} : undefined),
      },
      fontSans: {
        query: CheckFontFamily,
        debounce: "300 millis",
        args: ({ model }) => fontCheckArgs(model.fonts, "fontFamilySans"),
        onChange: checkedFont("fontFamilySans"),
      },
      fontCode: {
        query: CheckFontFamily,
        debounce: "300 millis",
        args: ({ model }) => fontCheckArgs(model.fonts, "fontFamilyCode"),
        onChange: checkedFont("fontFamilyCode"),
      },
      fontComposer: {
        query: CheckFontFamily,
        debounce: "300 millis",
        args: ({ model }) => fontCheckArgs(model.fonts, "fontFamilyComposer"),
        onChange: checkedFont("fontFamilyComposer"),
      },
      fontTerminal: {
        query: CheckFontFamily,
        debounce: "300 millis",
        args: ({ model }) => fontCheckArgs(model.fonts, "fontFamilyTerminal"),
        onChange: checkedFont("fontFamilyTerminal"),
      },
    },
  })
    .make({
      init: ($) => {
        const step = $.set({
          server: null,
          serverError: null,
          open: Object.fromEntries(
            foldsHoldingTarget($.props.searchTarget, options.foldTargets ?? []).map((id) => [
              id,
              true,
            ]),
          ),
          opened: Object.fromEntries(
            foldsHoldingTarget($.props.searchTarget, options.foldTargets ?? []).map((id) => [
              id,
              true,
            ]),
          ),
          drafts: {},
          savingServer: false,
          microphones: [],
          systemDark: false,
          fonts: EMPTY_FONT_FORM,
          pendingFonts: [],
          fontFocus: null,
          themeDialog: null,
          removeThemeId: null,
          speechError: null,
          speechBusy: false,
          status: null,
          error: null,
        });
        return options.microphones ? step.run(ListMicrophones.make({})) : step;
      },
      update: {
        PressedCloudSignIn: ($) => $.run(OpenCloudSignIn.make({})),
        ReceivedServerState: ($, { state }) => $.evolve({ server: state, serverError: null }),
        FailedServerState: ($, { message }) => $.evolve({ serverError: message }),
        ChangedClientSettings: ($, { patch }) =>
          $.evolve({ error: null }).run(
            UpdateClientSettings.make({ patch }),
            ...rememberEnabledGrouping(patch),
          ),
        ChangedDevicePreferences: ($, { patch }) => $.run(UpdateDevicePreferences.make({ patch })),
        ChangedServerSettings: ($, { patch }) =>
          $.model.server === null
            ? $
            : $.evolve({
                server: (server) =>
                  server === null
                    ? server
                    : { ...server, settings: applyServerSettingsPatch(server.settings, patch) },
                savingServer: true,
                error: null,
              }).run(UpdateServerSettings.make({ patch })),
        SucceededUpdateServerSettings: ($) => $.evolve({ savingServer: false }),
        FailedUpdateServerSettings: ($, { message }) =>
          $.evolve({ savingServer: false, error: message }),
        ToggledFold: ($, { id }) =>
          $.evolve({
            open: (open) => ({ ...open, [id]: !open[id] }),
            opened: (opened) => ({ ...opened, [id]: true }),
          }),
        ChangedFold: ($, { id, open: next }) =>
          $.evolve({
            open: (open) => ({ ...open, [id]: next }),
            opened: (opened) => (next ? { ...opened, [id]: true } : opened),
          }),
        UpdatedDraft: ($, { id, value }) =>
          $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: value }) }),
        CommittedDrafts: ($, { clear, focus, client, server }) => {
          const emptied = $.evolve({
            drafts: (drafts) =>
              Object.fromEntries(Object.entries(drafts).filter(([id]) => !clear.includes(id))),
          });
          const cleared =
            focus === undefined
              ? emptied
              : emptied.run(HtmlCommand.focus(DraftField.at(focus), () => Component.noop));
          const withClient =
            client === undefined || loaded($.queries.client) === null
              ? cleared
              : cleared.evolve({ error: null }).run(UpdateClientSettings.make({ patch: client }));
          return server === undefined || $.model.server === null
            ? withClient
            : withClient
                .evolve({
                  server: {
                    ...$.model.server,
                    settings: applyServerSettingsPatch($.model.server.settings, server),
                  },
                  savingServer: true,
                  error: null,
                })
                .run(UpdateServerSettings.make({ patch: server }));
        },
        SelectedNotificationMode: ($, { mode }) =>
          needsDesktopNotifications(mode)
            ? $.evolve({ status: null }).run(RequestNotificationPermission.make({ mode }))
            : $.evolve({ status: null }).run(
                UpdateClientSettings.make({ patch: { notificationMode: mode } }),
              ),
        CompletedRequestNotificationPermission: ($, { mode, permission }) =>
          permission === "granted"
            ? $.evolve({ status: null }).run(
                UpdateClientSettings.make({ patch: { notificationMode: mode } }),
              )
            : $.evolve({
                status:
                  permission === "unsupported"
                    ? msg(
                        "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.",
                      )
                    : msg(
                        "Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.",
                      ),
              }),
        PressedCopy: ($, { text, label }) => $.run(CopyText.make({ text, label })),
        SucceededCopyText: ($, { label }) =>
          $.evolve({
            status: asText(
              msg`Copied ${{ label: resolveCopy(messagesFor($.reads.i18n.locale), label) }}.`,
            ),
          }),
        FailedCopyText: ($, { message }) => $.evolve({ error: message }),
        ReceivedSystemDark: ($, { dark }) => $.evolve({ systemDark: dark }),
        ChangedThemeState: ($, { patch }) =>
          loaded($.queries.theme) === null ? $ : $.run(UpdateThemeState.make({ patch })),
        UpdatedFontFamily: ($, { key, value }) =>
          $.evolve({
            fonts: FontFamilyValidation.change(key, value),
            pendingFonts: (pending) => pending.filter((name) => name !== key),
          }),
        // Saves a family the device accepts, waits on one it is still checking, and leaves a
        // refused one unsaved with its error showing.
        CommittedFontFamily: ($, { key }) => {
          if (!$.model.fonts.edited.includes(key)) return $;
          const fonts = FontFamilyValidation.blur($.model.fonts, key);
          // oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- key is a FontFamilyKey, the literal union the validation's fields are keyed by
          const field = validateFonts(fonts, $.queries).fields[key];
          if (field._tag === "Validating") {
            return $.evolve({
              fonts,
              pendingFonts: (pending) => [...pending.filter((name) => name !== key), key],
            });
          }
          if (field._tag === "Invalid") return $.evolve({ fonts });
          const value = fonts.values[key].trim();
          return $.evolve({ fonts: clearFontDraft(fonts, key) }).run(
            UpdateClientSettings.make({ patch: { [key]: value } }),
          );
        },
        FocusedFontFamily: ($, { key }) =>
          $.evolve({ fontFocus: key }).run(
            DiscoverInstalledFonts.make({}).pipe(Command.map(() => Component.noop)),
          ),
        BlurredFontFamily: ($) => $.evolve({ fontFocus: null }),
        PickedFontFamily: ($, { key, family }) =>
          $.evolve({ fonts: clearFontDraft($.model.fonts, key), fontFocus: null }).run(
            UpdateClientSettings.make({ patch: { [key]: family } }),
          ),
        RefusedFontFamily: ($, { family }) => {
          const m = messagesFor($.reads.i18n.locale);
          return $.send(
            Toast.Owner,
            Toast.add({
              id: "font-not-monospace",
              variant: "error",
              title: m(msg`"${{ font: family }}" isn't monospace`),
              description: m(
                msg("Code and terminal need a fixed-width font, so the current font was kept."),
              ),
            }),
          );
        },
        CheckedFontFamily: ($, { key }) => {
          if (!$.model.pendingFonts.includes(key)) return $;
          // oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- key is a FontFamilyKey, the literal union the validation's fields are keyed by
          const field = validateFonts($.model.fonts, $.queries).fields[key];
          if (field._tag === "Validating") return $;
          const pendingFonts = $.model.pendingFonts.filter((name) => name !== key);
          if (field._tag === "Invalid") return $.evolve({ pendingFonts });
          const value = $.model.fonts.values[key].trim();
          return $.evolve({ pendingFonts, fonts: clearFontDraft($.model.fonts, key) }).run(
            UpdateClientSettings.make({ patch: { [key]: value } }),
          );
        },
        PressedImportTheme: ($) =>
          $.evolve({
            themeDialog: {
              _tag: "Import",
              text: "",
              error: null,
              fileName: null,
              dropActive: false,
            },
          }),
        ChangedThemeDrop: ($, { active }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Import" ? { ...dialog, dropActive: active } : dialog,
          }),
        UpdatedThemeImportText: ($, { value }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Import" ? { ...dialog, text: value, error: null } : dialog,
          }),
        ChoseThemeFile: ($, { file }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Import"
                ? { ...dialog, fileName: file.name, dropActive: false }
                : dialog,
          }).run(ReadThemeFile.make({ file })),
        ChoseThemeFiles: ($, { files }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Import" ? { ...dialog, dropActive: false } : dialog,
          }).run(ReadThemeFiles.make({ files, locale: $.reads.i18n.locale ?? "" })),
        ReadThemeBatch: ($, { files, failures }) => {
          const dialog = $.model.themeDialog;
          const state = loaded($.queries.theme);
          if (dialog?._tag !== "Import" || state === null) return $;
          const m = messagesFor($.reads.i18n.locale);
          const errors = [...failures];
          let themes: ReadonlyArray<CoreThemeDefinition> = [];
          let patch: CoreThemeStatePatch | null = null;
          try {
            const batch = parseThemeBatch(files);
            errors.push(
              ...batch.failures.map((failure) => `${failure.name}: ${m(failure.message)}`),
            );
            themes = batch.themes;
            if (themes.length > 0) patch = installThemes(state, themes);
          } catch (error) {
            errors.push(m(errorMessage(error)));
          }
          const error = errors.length > 0 ? errors.join("; ") : null;
          if (patch === null) return $.evolve({ themeDialog: { ...dialog, error } });
          return $.evolve({
            themeDialog: error === null ? null : { ...dialog, error },
            status: asText(
              msg`${plural({ count: themes.length }, { "=1": part`${{ label: themes[0]!.label }} added`, other: part`${{ count: themes.length }} themes added` })}`,
            ),
          }).run(UpdateThemeState.make({ patch }));
        },
        PressedChooseThemeFiles: ($) =>
          $.run(PickThemeFiles.make({ locale: $.reads.i18n.locale ?? "" })),
        CancelledThemeFilePicker: ($) => $.model,
        PickedThemeFile: ($, { name, text }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Import"
                ? { ...dialog, fileName: name, text, error: null, dropActive: false }
                : dialog,
          }),
        SucceededReadThemeFile: ($, { text }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Import" ? { ...dialog, text, error: null } : dialog,
          }),
        FailedReadThemeFile: ($, { message }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Import" ? { ...dialog, error: message } : dialog,
          }),
        PressedInstallThemes: ($) => {
          const dialog = $.model.themeDialog;
          const state = loaded($.queries.theme);
          if (dialog?._tag !== "Import" || state === null) return $;
          let patch: CoreThemeStatePatch;
          let themes: ReadonlyArray<CoreThemeDefinition> = [];
          try {
            themes = parseThemeFiles(dialog.text);
            patch = installThemes(state, themes);
          } catch (error) {
            return $.evolve({ themeDialog: { ...dialog, error: errorMessage(error) } });
          }
          return $.evolve({
            themeDialog: null,
            status: asText(
              msg`${plural({ count: themes.length }, { "=1": part`${{ label: themes[0]!.label }} added`, other: part`${{ count: themes.length }} themes added` })}`,
            ),
          }).run(UpdateThemeState.make({ patch }));
        },
        // An Open VSX install replaces the collection it updates, as apps/web's does.
        InstalledThemeCollection: ($, { collectionId, themes }) => {
          const state = loaded($.queries.theme);
          if (state === null || themes.length === 0) return $;
          const base = {
            ...state,
            customThemes: state.customThemes.filter(
              (theme) => theme.collection?.id !== collectionId,
            ),
          };
          let patch: CoreThemeStatePatch;
          try {
            patch = installThemes(base, themes);
          } catch (error) {
            return $.evolve({
              themeDialog: (dialog) =>
                dialog?._tag === "Import" ? { ...dialog, error: errorMessage(error) } : dialog,
            });
          }
          return $.evolve({
            themeDialog: null,
            status: asText(
              msg`${plural({ count: themes.length }, { "=1": part`${{ label: themes[0]!.label }} added`, other: part`${{ count: themes.length }} themes added` })}`,
            ),
          }).run(UpdateThemeState.make({ patch }));
        },
        PressedCreateTheme: ($, { seedId, copyOf }) => {
          const state = loaded($.queries.theme);
          if (state === null) return $;
          const resolved = resolveCoreTheme(state, $.model.systemDark);
          const seed = findTheme(state, seedId);
          const appearance = seed?.appearance ?? resolved.appearance;
          const colors = themeColorsFor(seed, appearance) ?? standardColors(appearance);
          const variant = otherAppearance(appearance);
          // A theme keeps every palette its source has; a copy of the standard theme has both.
          const saves = seed !== null || copyOf !== undefined ? themeModes(seed) : [];
          const syntax = seed?.syntax;
          return $.evolve({
            themeDialog: {
              _tag: "Editor",
              editingId: null,
              name: messagesFor($.reads.i18n.locale)(
                seed || copyOf !== undefined
                  ? msg`${{ label: seed?.label ?? copyOf }} copy`
                  : msg("My theme"),
              ),
              appearance,
              colors: { ...colors },
              ...(saves.includes(variant)
                ? {
                    palettes: {
                      [variant]: { ...(themeColorsFor(seed, variant) ?? standardColors(variant)) },
                    },
                  }
                : {}),
              saves,
              ...(syntax ? { syntax } : {}),
              error: null,
            },
          });
        },
        PressedEditTheme: ($, { id }) => {
          const theme = loaded($.queries.theme)?.customThemes.find(
            (candidate) => candidate.id === id,
          );
          if (!theme) return $;
          const syntax = editorSyntax(theme, theme.appearance);
          return $.evolve({
            themeDialog: {
              _tag: "Editor",
              editingId: theme.id,
              name: theme.label,
              appearance: theme.appearance,
              colors: { ...(themeColorsFor(theme, theme.appearance) ?? theme.colors) },
              ...(syntax ? { syntax } : {}),
              error: null,
            },
          });
        },
        UpdatedThemeEditorName: ($, { value }) => {
          const dialog = $.model.themeDialog;
          if (dialog?._tag !== "Editor") return $;
          const named: ThemeEditor = { ...dialog, name: value, error: null };
          const state = loaded($.queries.theme);
          const target =
            state === null || named.editingId !== null
              ? null
              : themeMergeTarget(state, value, null);
          // Named like a theme that has only this appearance, the draft adds the other one.
          const taken = target === null ? [] : themeModes(target);
          return $.evolve({
            themeDialog:
              taken.length === 1 && taken[0] === named.appearance
                ? withEditorAppearance(named, null, otherAppearance(named.appearance))
                : named,
          });
        },
        SelectedThemeEditorAppearance: ($, { appearance }) => {
          const dialog = $.model.themeDialog;
          const state = loaded($.queries.theme);
          if (dialog?._tag !== "Editor" || state === null) return $;
          if (themeEditorLock(state, dialog, appearance) !== null) return $;
          const editing = state.customThemes.find((theme) => theme.id === dialog.editingId) ?? null;
          return $.evolve({ themeDialog: withEditorAppearance(dialog, editing, appearance) });
        },
        UpdatedThemeEditorColor: ($, { role, value }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Editor"
                ? {
                    ...dialog,
                    colors: { ...dialog.colors, [role]: value },
                    saves: [...new Set([...(dialog.saves ?? []), dialog.appearance])],
                  }
                : dialog,
          }),
        UpdatedThemeColorFilter: ($, { value }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Editor" ? { ...dialog, colorQuery: value } : dialog,
          }),
        ToggledThemeRoleUsage: ($, { role }) =>
          $.evolve({
            themeDialog: inEditor((dialog) => {
              const { selectedRole, usageCount: _count, ...rest } = dialog;
              return selectedRole === role ? rest : { ...rest, selectedRole: role };
            }),
          }),
        CountedThemeRoleUsage: ($, { count }) =>
          $.evolve({
            themeDialog: inEditor((dialog) =>
              dialog.selectedRole === undefined ? dialog : { ...dialog, usageCount: count },
            ),
          }),
        PressedInspectThemeColors: ($) =>
          $.evolve({
            themeDialog: inEditor((dialog) =>
              dialog.inspecting === true
                ? withoutInspection(dialog)
                : { ...dialog, inspecting: true },
            ),
          }),
        // apps/web selectThemeRole: the editor's row for the picked color, revealed.
        PickedInspectedThemeRole: ($, { role }) =>
          $.evolve({
            themeDialog: inEditor((dialog) => {
              const { usageCount: _count, colorQuery: _query, ...rest } = dialog;
              return {
                ...rest,
                selectedRole: isThemeColorRole(role) ? (editableThemeRoleFor(role) ?? role) : role,
                picks: (dialog.picks ?? 0) + 1,
              };
            }),
          }),
        DisarmedThemeInspect: ($) =>
          $.evolve({ themeDialog: inEditor(({ inspecting: _inspecting, ...dialog }) => dialog) }),
        CancelledThemeInspect: ($) => $.evolve({ themeDialog: inEditor(withoutInspection) }),
        PressedSaveTheme: ($) => {
          const dialog = $.model.themeDialog;
          const state = loaded($.queries.theme);
          if (dialog?._tag !== "Editor" || state === null) return $;
          const name = dialog.name.trim();
          if (name.length === 0 || name.length > 48) {
            return $.evolve({
              themeDialog: {
                ...dialog,
                error:
                  name.length === 0
                    ? msg("Name your theme first.")
                    : msg("Theme files need a name (48 characters or fewer)."),
              },
            });
          }
          const saved = savedThemePatch(state, dialog, name);
          if ("error" in saved) return $.evolve({ themeDialog: { ...dialog, error: saved.error } });
          return $.evolve({ themeDialog: null }).run(UpdateThemeState.make({ patch: saved.patch }));
        },
        ClosedThemeDialog: ($) => $.evolve({ themeDialog: null }),
        PressedRemoveTheme: ($, { id }) => $.evolve({ removeThemeId: id }),
        PressedCancelRemoveTheme: ($) => $.evolve({ removeThemeId: null }),
        PressedConfirmRemoveTheme: ($) => {
          const state = loaded($.queries.theme);
          const id = $.model.removeThemeId;
          if (state === null || id === null) return $;
          const patch: CoreThemeStatePatch = {
            customThemes: state.customThemes.filter((theme) => theme.id !== id),
            ...(state.preference === id ? { preference: "system" } : {}),
            halves: {
              light: state.halves.light === id ? null : state.halves.light,
              dark: state.halves.dark === id ? null : state.halves.dark,
            },
          };
          return $.evolve({ removeThemeId: null }).run(UpdateThemeState.make({ patch }));
        },
        PressedSpeechAction: ($, { action }) => {
          const environmentId = speechEnvironmentOf(
            loaded($.queries.device),
            loaded($.queries.voiceEnvironments),
            loaded($.queries.voiceGrants),
          );
          return $.model.speechBusy || environmentId === null
            ? $
            : $.evolve({ speechBusy: true, speechError: null }).run(
                RunSpeechAction.make({ environmentId, action }),
              );
        },
        PressedRefreshSpeech: ($) => $.evolve({ speechError: null }).run(RefreshSpeech.make({})),
        SucceededSpeechAction: ($) => $.evolve({ speechBusy: false }),
        FailedSpeechAction: ($, { message }) =>
          $.evolve({ speechBusy: false, speechError: message }),
        PressedNotificationsOnlyWhenNeeded: ($) => {
          const client = loaded($.queries.client);
          return client === null
            ? $
            : $.run(
                UpdateClientSettings.make({
                  patch: { notificationsOnlyWhenNeeded: !client.notificationsOnlyWhenNeeded },
                }),
              );
        },
        PressedInAppNotifications: ($) => {
          const client = loaded($.queries.client);
          if (client === null) return $;
          const next = !client.inAppNotificationsEnabled;
          const step = $.run(
            UpdateClientSettings.make({ patch: { inAppNotificationsEnabled: next } }),
          );
          // Keeps App's own flag in step until it reads the client setting.
          return $.props.inAppNotifications !== undefined && $.props.inAppNotifications !== next
            ? step.emit(CoreFormEvents.ToggledInAppNotifications())
            : step;
        },
        PressedOpenSection: ($, { section }) => $.emit(CoreFormEvents.SelectedSection({ section })),
        PressedRefreshMicrophones: ($) => $.run(ListMicrophones.make({})),
        CompletedListMicrophones: ($, { devices }) => $.evolve({ microphones: devices }),
        DismissedStatus: ($) => $.evolve({ status: null, error: null }),
      },
      subscriptions: ({ props }) => [
        openFoldsOnSearchJump(props.searchTarget, options.foldTargets ?? [], (id) =>
          CoreFormMessage.ChangedFold({ id, open: true }),
        ),
        options.theme &&
          Subscription.make(
            "system-dark",
            Stream.unwrap(
              Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
                api.systemDark.pipe(
                  Stream.map((dark) => CoreFormMessage.ReceivedSystemDark({ dark })),
                ),
              ),
            ),
          ),
        options.server &&
          Subscription.make(
            "server-state",
            Stream.unwrap(
              Effect.map(ServerSettingsApi.ServerSettingsApi, (api) =>
                api.serverState.pipe(
                  Stream.map((state) => CoreFormMessage.ReceivedServerState({ state })),
                  Stream.catch((error) =>
                    Stream.succeed(
                      CoreFormMessage.FailedServerState({
                        message: ServerSettingsApi.serverSettingsErrorText(error),
                      }),
                    ),
                  ),
                ),
              ),
            ),
          ),
      ],
      view: (h, model) => {
        const m = messagesFor(h.reads.i18n.locale);
        const client = loaded(h.queries.client);
        const device = loaded(h.queries.device);
        if (client === null || device === null) {
          return Settings.Page(h).children(
            h.div.class("space-y-2.5").children(
              h.div
                .class("flex min-h-7 items-center px-3 sm:px-4")
                .children(Skeleton(h, { shape: "pill" }).class("h-4 w-28")),
              h.div.class("rounded-xl border border-border/60 bg-card/40 shadow-xs/5").children(
                Settings.SkeletonRows(h, {
                  label: m(msg("Loading settings…")),
                  controls: ["select", "switch", "switch"],
                }),
              ),
            ),
          );
        }
        return Settings.Page(h).children(
          model.error ? Alert(h, { variant: "error" }).children(resolveCopy(m, model.error)) : null,
          model.status
            ? Alert(h, { variant: "default" }).children(resolveCopy(m, model.status))
            : null,
          options.view(h, {
            m,
            model,
            props: h.props,
            client,
            device,
            server: model.server,
            theme: loaded(h.queries.theme),
            cloudAuthStatus: loaded(h.queries.cloudAuth)?.status ?? null,
            desktop: h.reads.desktop,
            speechEnvironmentId: speechEnvironmentOf(
              loaded(h.queries.device),
              loaded(h.queries.voiceEnvironments),
              loaded(h.queries.voiceGrants),
            ),
            speech: loaded(h.queries.speech),
            speechError:
              model.speechError ??
              Option.getOrNull(
                Option.map(AsyncResult.error(h.queries.speech), SettingsCoreApi.coreErrorText),
              ),
            fonts: validateFonts(model.fonts, h.queries).fields,
            installedFonts: loaded(h.queries.installedFonts)?.status === "granted",
          }),
        );
      },
    })
    .pipe(
      Component.provide(UpdateClientSettings.layer),
      Component.provide(DiscoverInstalledFonts.layer),
      Component.provide(LiveInstalledFonts.layer),
      Component.provide(UpdateDevicePreferences.layer),
      Component.provide(UpdateServerSettings.layer),
      Component.provide(RequestNotificationPermission.layer),
      Component.provide(CopyText.layer),
      Component.provide(ListMicrophones.layer),
      Component.provide(UpdateThemeState.layer),
      Component.provide(
        Layer.mergeAll(
          LiveClientSettings.layer,
          LiveDevicePreferences.layer,
          LiveTheme.layer,
          LiveCloudAuth.layer,
          GetSpeechCatalog.layer,
          LiveVoiceEnvironments.layer,
          GetSessionGrants.layer,
          CheckFontFamily.layer,
        ),
      ),
      Component.provide(RefreshSpeech.layer),
      Component.provide(ReadThemeFile.layer),
      Component.provide(ReadThemeFiles.layer),
      Component.provide(PickThemeFiles.layer),
      Component.provide(RunSpeechAction.layer),
      Component.provide(OpenCloudSignIn.layer),
    );
}
