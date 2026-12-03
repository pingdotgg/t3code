import { Command, Component, Subscription, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  ClientServerSettingsPatch,
  ClientSettingsPatch,
  ClientSettingsSchema,
  NotificationMode,
  type ClientSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { asText, messagesFor } from "../../i18n/messages.ts";
import { ThemePaletteId } from "../../lib/theme.ts";
import * as ServerSettingsApi from "../../services/ServerSettingsApi.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import { OpenCloudSignIn, cloudAuthSubscription } from "../cloud/t3ConnectCommands.ts";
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
import { parseThemeFiles } from "./CoreThemeImport.ts";
import { formatBytes } from "./DataFormat.ts";
import {
  CoreAppearanceMode,
  CoreThemeState,
  CoreThemeStatePatch,
  resolveCoreTheme,
  standardColors,
  themeColorsFor,
  themeIdFromName,
  findTheme,
  CoreThemeDefinition,
  CoreThemeSyntax,
} from "../../domain/settings/CoreThemes.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { Alert, Settings, Skeleton } from "../../ui/index.ts";

/**
 * One component shape for every core settings page: it follows the device client settings, the
 * device-local preferences and (when asked) the server's settings, and writes patches back.
 */
/**
 * The settings a section shows, as the dialog last received them. A section starts from them, so
 * it paints whole on its first frame instead of "Loading settings…" until its own reads arrive.
 */
export const SettingsSnapshot = Schema.Struct({
  client: Schema.NullOr(ClientSettingsSchema),
  device: Schema.NullOr(CoreDevicePreferences),
  theme: Schema.NullOr(CoreThemeState),
  systemDark: Schema.Boolean,
});
export type SettingsSnapshot = typeof SettingsSnapshot.Type;

export const EMPTY_SETTINGS_SNAPSHOT: SettingsSnapshot = {
  client: null,
  device: null,
  theme: null,
  systemDark: false,
};

export const CoreFormProps = Schema.Struct({
  ...SettingsSectionProps.fields,
  initialSettings: Schema.optionalKey(SettingsSnapshot),
  theme: Schema.optionalKey(Schema.Literals(["dark", "light"])),
  palette: Schema.optionalKey(ThemePaletteId),
  inAppNotifications: Schema.optionalKey(Schema.Boolean),
});
export type CoreFormProps = typeof CoreFormProps.Type;

export const FontFamilyKey = Schema.Literals([
  "fontFamilySans",
  "fontFamilyCode",
  "fontFamilyComposer",
  "fontFamilyTerminal",
]);
export type FontFamilyKey = typeof FontFamilyKey.Type;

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
    /** The source theme's code colors for `appearance`, kept when the theme saves. */
    syntax: Schema.optionalKey(CoreThemeSyntax),
    error: Schema.NullOr(Schema.String),
  }),
]);
export type CoreThemeDialog = typeof CoreThemeDialog.Type;

export const CoreFormModel = Schema.Struct({
  client: Schema.NullOr(ClientSettingsSchema),
  device: Schema.NullOr(CoreDevicePreferences),
  server: Schema.NullOr(CoreServerState),
  serverError: Schema.NullOr(Schema.String),
  open: Schema.Record(Schema.String, Schema.Boolean),
  drafts: Schema.Record(Schema.String, Schema.String),
  savingServer: Schema.Boolean,
  microphones: Schema.Array(CoreMicrophone),
  theme: Schema.NullOr(CoreThemeState),
  systemDark: Schema.Boolean,
  fontErrors: Schema.Record(Schema.String, Schema.String),
  themeDialog: Schema.NullOr(CoreThemeDialog),
  removeThemeId: Schema.NullOr(Schema.String),
  speech: Schema.NullOr(CoreSpeechCatalog),
  speechError: Schema.NullOr(Schema.String),
  speechBusy: Schema.Boolean,
  /** T3 Connect's sign-in state, for pages that follow it; null until known. */
  cloudAuthStatus: Schema.NullOr(CloudAuth.CloudAuthStatus),
  status: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type CoreFormModel = typeof CoreFormModel.Type;

export const CoreFormMessage = UiSchema.TaggedEnum({
  ReceivedClientSettings: { settings: ClientSettingsSchema },
  ReceivedCloudAuthStatus: { status: CloudAuth.CloudAuthStatus },
  PressedCloudSignIn: {},
  ReceivedDevicePreferences: { preferences: CoreDevicePreferences },
  ReceivedServerState: { state: CoreServerState },
  FailedServerState: { message: Schema.String },
  ChangedClientSettings: { patch: ClientSettingsPatch },
  ChangedDevicePreferences: { patch: CoreDevicePreferencesPatch },
  ChangedServerSettings: { patch: ClientServerSettingsPatch },
  SucceededUpdateServerSettings: {},
  FailedUpdateServerSettings: { message: Schema.String },
  ToggledFold: { id: Schema.String },
  UpdatedDraft: { id: Schema.String, value: Schema.String },
  /** A settings write that also empties the drafts it came from, as a dictionary add does. */
  CommittedDrafts: {
    clear: Schema.Array(Schema.String),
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
  ReceivedThemeState: { state: CoreThemeState },
  ReceivedSystemDark: { dark: Schema.Boolean },
  ChangedThemeState: { patch: CoreThemeStatePatch },
  CommittedFontFamily: { key: FontFamilyKey, value: Schema.String, monospace: Schema.Boolean },
  CompletedCheckFontFamily: {
    key: FontFamilyKey,
    value: Schema.String,
    problem: Schema.NullOr(Schema.String),
  },
  PressedImportTheme: {},
  UpdatedThemeImportText: { value: Schema.String },
  ChoseThemeFile: { file: Schema.instanceOf(File) },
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
  FailedReadThemeFile: { message: Schema.String },
  PressedInstallThemes: {},
  PressedCreateTheme: { seedId: Schema.NullOr(Schema.String) },
  PressedEditTheme: { id: Schema.String },
  UpdatedThemeEditorName: { value: Schema.String },
  SelectedThemeEditorAppearance: { appearance: Schema.Literals(["light", "dark"]) },
  UpdatedThemeEditorColor: { role: Schema.String, value: Schema.String },
  PressedSaveTheme: {},
  ClosedThemeDialog: {},
  PressedRemoveTheme: { id: Schema.String },
  PressedConfirmRemoveTheme: {},
  PressedCancelRemoveTheme: {},
  CompletedLoadSpeech: { catalog: CoreSpeechCatalog },
  FailedLoadSpeech: { message: Schema.String },
  PressedSpeechAction: { action: CoreSpeechAction },
  PressedRefreshSpeech: {},
  SucceededSpeechAction: {},
  FailedSpeechAction: { message: Schema.String },
  PressedInAppNotifications: {},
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

class UpdateClientSettings extends Command.Service<UpdateClientSettings>()(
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

class CheckFontFamily extends Command.Service<CheckFontFamily>()(
  "t3/settingsCore/CheckFontFamily",
  {
    args: { key: FontFamilyKey, value: Schema.String, monospace: Schema.Boolean },
    success: CoreFormMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ key, value, monospace }) =>
        api
          .checkFontFamily({ family: value, monospace })
          .pipe(
            Effect.map((problem) =>
              CoreFormMessage.CompletedCheckFontFamily({ key, value, problem }),
            ),
          );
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
            const file = picked?.[0];
            if (file === undefined) return CoreFormMessage.CancelledThemeFilePicker();
            if (file.size > MAX_THEME_FILE_BYTES) {
              return CoreFormMessage.FailedReadThemeFile({
                message: messagesFor(locale)(
                  msg`That file is ${{ size: formatBytes(file.size) }}. Theme files are only a few KB, so this one was not read (limit ${{ limit: formatBytes(MAX_THEME_FILE_BYTES) }}).`,
                ),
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

class LoadSpeech extends Command.Service<LoadSpeech>()("t3/settingsCore/LoadSpeech", {
  args: {},
  success: CoreFormMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        api.speechCatalog.pipe(
          Effect.match({
            onSuccess: (catalog) => CoreFormMessage.CompletedLoadSpeech({ catalog }),
            onFailure: (error) =>
              CoreFormMessage.FailedLoadSpeech({ message: SettingsCoreApi.coreErrorText(error) }),
          }),
        );
    }),
  );
}

class RunSpeechAction extends Command.Service<RunSpeechAction>()(
  "t3/settingsCore/RunSpeechAction",
  { args: { action: CoreSpeechAction }, success: CoreFormMessage, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ action }) =>
        api.runSpeechAction(action).pipe(
          Effect.match({
            onSuccess: () => CoreFormMessage.SucceededSpeechAction(),
            onFailure: (error) =>
              CoreFormMessage.FailedSpeechAction({ message: SettingsCoreApi.coreErrorText(error) }),
          }),
        );
    }),
  );
}

/** A theme id free in the library, so a copy never replaces the theme it was made from. */
/** The theme's code colors for the appearance the editor saves, as apps/web's editor keeps them. */
function editorSyntax(
  theme: CoreThemeDefinition | null,
  appearance: "light" | "dark",
): CoreThemeSyntax | undefined {
  const styles = theme?.syntax?.[appearance];
  if (!styles) return undefined;
  return appearance === "dark" ? { dark: styles } : { light: styles };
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
  for (const theme of themes) {
    const builtIn = findTheme(state, theme.id) !== null && !custom.has(theme.id);
    if (builtIn) throw new Error(asText(msg`The theme id "${{ id: theme.id }}" is reserved.`));
    custom.set(theme.id, theme);
  }
  const first = themes[0]!;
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
}

export type CoreFormH = Html.H<CoreFormMessage>;

/** Shorthands that section views use to write one setting. */
export const setClient = (patch: ClientSettingsPatch) =>
  CoreFormMessage.ChangedClientSettings({ patch });
export const setServer = (patch: typeof ClientServerSettingsPatch.Type) =>
  CoreFormMessage.ChangedServerSettings({ patch });
export const setDevice = (patch: CoreDevicePreferencesPatch) =>
  CoreFormMessage.ChangedDevicePreferences({ patch });
export const toggleFold = (id: string) => CoreFormMessage.ToggledFold({ id });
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
  /** Follow T3 Connect's sign-in state, for rows that offer sign-in. */
  readonly cloudAuth?: boolean;
  readonly view: (h: CoreFormH, context: CoreFormContext) => C;
}) {
  return Html.component({
    name: options.name,
    props: CoreFormProps,
    model: CoreFormModel,
    message: CoreFormMessage,
    events: CoreFormEvents,
    // Optional so a page renders English when mounted without App, as in its tests.
    reads: { i18n: { owner: I18n, optional: true } },
  })
    .make({
      init: ($) => {
        const seed = $.props.initialSettings ?? EMPTY_SETTINGS_SNAPSHOT;
        const step = $.set({
          client: seed.client,
          device: seed.device,
          server: null,
          serverError: null,
          open: {},
          drafts: {},
          savingServer: false,
          microphones: [],
          theme: seed.theme,
          systemDark: seed.systemDark,
          fontErrors: {},
          themeDialog: null,
          removeThemeId: null,
          speech: null,
          speechError: null,
          speechBusy: false,
          cloudAuthStatus: null,
          status: null,
          error: null,
        });
        const withMicrophones = options.microphones ? step.run(ListMicrophones.make({})) : step;
        return options.speech ? withMicrophones.run(LoadSpeech.make({})) : withMicrophones;
      },
      update: {
        ReceivedClientSettings: ($, { settings }) => $.evolve({ client: settings }),
        ReceivedCloudAuthStatus: ($, { status }) => $.evolve({ cloudAuthStatus: status }),
        PressedCloudSignIn: ($) => $.run(OpenCloudSignIn.make({})),
        ReceivedDevicePreferences: ($, { preferences }) => $.evolve({ device: preferences }),
        ReceivedServerState: ($, { state }) => $.evolve({ server: state, serverError: null }),
        FailedServerState: ($, { message }) => $.evolve({ serverError: message }),
        ChangedClientSettings: ($, { patch }) =>
          $.evolve({
            client: (client) => (client === null ? client : { ...client, ...patch }),
            error: null,
          }).run(UpdateClientSettings.make({ patch })),
        ChangedDevicePreferences: ($, { patch }) =>
          $.evolve({
            device: (device) => (device === null ? device : { ...device, ...patch }),
          }).run(UpdateDevicePreferences.make({ patch })),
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
        ToggledFold: ($, { id }) => $.evolve({ open: (open) => ({ ...open, [id]: !open[id] }) }),
        UpdatedDraft: ($, { id, value }) =>
          $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: value }) }),
        CommittedDrafts: ($, { clear, client, server }) => {
          const cleared = $.evolve({
            drafts: (drafts) =>
              Object.fromEntries(Object.entries(drafts).filter(([id]) => !clear.includes(id))),
          });
          const withClient =
            client === undefined || $.model.client === null
              ? cleared
              : cleared
                  .evolve({ client: { ...$.model.client, ...client }, error: null })
                  .run(UpdateClientSettings.make({ patch: client }));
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
            : $.evolve({
                status: null,
                client: (client) =>
                  client === null ? client : { ...client, notificationMode: mode },
              }).run(UpdateClientSettings.make({ patch: { notificationMode: mode } })),
        CompletedRequestNotificationPermission: ($, { mode, permission }) =>
          permission === "granted"
            ? $.evolve({
                status: null,
                client: (client) =>
                  client === null ? client : { ...client, notificationMode: mode },
              }).run(UpdateClientSettings.make({ patch: { notificationMode: mode } }))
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
              msg`Copied ${{ label: resolveCopy(messagesFor($.reads.i18n?.locale), label) }}.`,
            ),
          }),
        FailedCopyText: ($, { message }) => $.evolve({ error: message }),
        ReceivedThemeState: ($, { state }) => $.evolve({ theme: state }),
        ReceivedSystemDark: ($, { dark }) => $.evolve({ systemDark: dark }),
        ChangedThemeState: ($, { patch }) => {
          if ($.model.theme === null) return $;
          const next = { ...$.model.theme, ...patch };
          return $.evolve({ theme: next }).run(UpdateThemeState.make({ patch }));
        },
        CommittedFontFamily: ($, { key, value, monospace }) =>
          $.run(CheckFontFamily.make({ key, value: value.trim(), monospace })),
        CompletedCheckFontFamily: ($, { key, value, problem }) => {
          const { [key]: _cleared, ...rest } = $.model.fontErrors;
          if (problem !== null) return $.evolve({ fontErrors: { ...rest, [key]: problem } });
          return $.evolve({
            fontErrors: rest,
            client: (client) => (client === null ? client : { ...client, [key]: value }),
          }).run(UpdateClientSettings.make({ patch: { [key]: value } }));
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
        PressedChooseThemeFiles: ($) =>
          $.run(PickThemeFiles.make({ locale: $.reads.i18n?.locale ?? "" })),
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
          const state = $.model.theme;
          if (dialog?._tag !== "Import" || state === null) return $;
          let patch: CoreThemeStatePatch;
          let themes: ReadonlyArray<CoreThemeDefinition> = [];
          try {
            themes = parseThemeFiles(dialog.text);
            patch = installThemes(state, themes);
          } catch (error) {
            return $.evolve({ themeDialog: { ...dialog, error: errorMessage(error) } });
          }
          const next = { ...state, ...patch };
          return $.evolve({
            theme: next,
            themeDialog: null,
            status: asText(
              msg`${plural({ count: themes.length }, { "=1": part`${{ label: themes[0]!.label }} added`, other: part`${{ count: themes.length }} themes added` })}`,
            ),
          }).run(UpdateThemeState.make({ patch }));
        },
        // An Open VSX install replaces the collection it updates, as apps/web's does.
        InstalledThemeCollection: ($, { collectionId, themes }) => {
          const state = $.model.theme;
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
          const next = { ...base, ...patch };
          return $.evolve({
            theme: next,
            themeDialog: null,
            status: asText(
              msg`${plural({ count: themes.length }, { "=1": part`${{ label: themes[0]!.label }} added`, other: part`${{ count: themes.length }} themes added` })}`,
            ),
          }).run(UpdateThemeState.make({ patch }));
        },
        PressedCreateTheme: ($, { seedId }) => {
          const state = $.model.theme;
          if (state === null) return $;
          const resolved = resolveCoreTheme(state, $.model.systemDark);
          const seed = findTheme(state, seedId);
          const appearance = seed?.appearance ?? resolved.appearance;
          const colors = themeColorsFor(seed, appearance) ?? standardColors(appearance);
          const syntax = editorSyntax(seed, appearance);
          return $.evolve({
            themeDialog: {
              _tag: "Editor",
              editingId: null,
              name: messagesFor($.reads.i18n?.locale)(
                seed ? msg`${{ label: seed.label }} copy` : msg("My theme"),
              ),
              appearance,
              colors: { ...colors },
              ...(syntax ? { syntax } : {}),
              error: null,
            },
          });
        },
        PressedEditTheme: ($, { id }) => {
          const theme = $.model.theme?.customThemes.find((candidate) => candidate.id === id);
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
        UpdatedThemeEditorName: ($, { value }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Editor" ? { ...dialog, name: value, error: null } : dialog,
          }),
        SelectedThemeEditorAppearance: ($, { appearance }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Editor" && dialog.appearance !== appearance
                ? {
                    _tag: "Editor",
                    editingId: dialog.editingId,
                    name: dialog.name,
                    appearance,
                    colors: { ...standardColors(appearance) },
                    error: dialog.error,
                  }
                : dialog,
          }),
        UpdatedThemeEditorColor: ($, { role, value }) =>
          $.evolve({
            themeDialog: (dialog) =>
              dialog?._tag === "Editor"
                ? { ...dialog, colors: { ...dialog.colors, [role]: value } }
                : dialog,
          }),
        PressedSaveTheme: ($) => {
          const dialog = $.model.themeDialog;
          const state = $.model.theme;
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
          const previous = state.customThemes.find((theme) => theme.id === dialog.editingId);
          const id = previous?.id ?? freeThemeId(state, themeIdFromName(name));
          const theme: CoreThemeDefinition = {
            id,
            label: name,
            appearance: dialog.appearance,
            colors: dialog.colors,
            ...(previous?.collection ? { collection: previous.collection } : {}),
            ...(previous?.css ? { css: previous.css } : {}),
            ...(dialog.syntax ? { syntax: dialog.syntax } : {}),
          };
          const patch: CoreThemeStatePatch = {
            customThemes: previous
              ? state.customThemes.map((candidate) => (candidate.id === id ? theme : candidate))
              : [...state.customThemes, theme],
            preference: id,
            halves: { light: null, dark: null },
          };
          const next = { ...state, ...patch };
          return $.evolve({ theme: next, themeDialog: null }).run(UpdateThemeState.make({ patch }));
        },
        ClosedThemeDialog: ($) => $.evolve({ themeDialog: null }),
        PressedRemoveTheme: ($, { id }) => $.evolve({ removeThemeId: id }),
        PressedCancelRemoveTheme: ($) => $.evolve({ removeThemeId: null }),
        PressedConfirmRemoveTheme: ($) => {
          const state = $.model.theme;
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
          const next = { ...state, ...patch };
          return $.evolve({ theme: next, removeThemeId: null }).run(
            UpdateThemeState.make({ patch }),
          );
        },
        CompletedLoadSpeech: ($, { catalog }) =>
          $.evolve({ speech: catalog, speechError: null, speechBusy: false }),
        FailedLoadSpeech: ($, { message }) => $.evolve({ speechError: message, speechBusy: false }),
        PressedSpeechAction: ($, { action }) =>
          $.model.speechBusy
            ? $
            : $.evolve({ speechBusy: true, speechError: null }).run(
                RunSpeechAction.make({ action }),
              ),
        PressedRefreshSpeech: ($) =>
          $.evolve({ speechBusy: true, speechError: null }).run(LoadSpeech.make({})),
        SucceededSpeechAction: ($) => $.run(LoadSpeech.make({})),
        FailedSpeechAction: ($, { message }) =>
          $.evolve({ speechBusy: false, speechError: message }).run(LoadSpeech.make({})),
        PressedInAppNotifications: ($) => {
          const client = $.model.client;
          if (client === null) return $;
          const next = !client.inAppNotificationsEnabled;
          const step = $.evolve({
            client: { ...client, inAppNotificationsEnabled: next },
          }).run(UpdateClientSettings.make({ patch: { inAppNotificationsEnabled: next } }));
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
      subscriptions: () => [
        options.cloudAuth &&
          cloudAuthSubscription("cloud-auth", (state) =>
            CoreFormMessage.ReceivedCloudAuthStatus({ status: state.status }),
          ),
        options.theme &&
          Subscription.make(
            "theme-state",
            Stream.unwrap(
              Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
                api.themeState.pipe(
                  Stream.map((state) => CoreFormMessage.ReceivedThemeState({ state })),
                ),
              ),
            ),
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
        Subscription.make(
          "client-settings",
          Stream.unwrap(
            Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
              api.clientSettings.pipe(
                Stream.map((settings) => CoreFormMessage.ReceivedClientSettings({ settings })),
              ),
            ),
          ),
        ),
        Subscription.make(
          "device-preferences",
          Stream.unwrap(
            Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
              api.devicePreferences.pipe(
                Stream.map((preferences) =>
                  CoreFormMessage.ReceivedDevicePreferences({ preferences }),
                ),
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
        const m = messagesFor(h.reads.i18n?.locale);
        if (model.client === null || model.device === null) {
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
            client: model.client,
            device: model.device,
            server: model.server,
          }),
        );
      },
    })
    .pipe(
      Component.provide(UpdateClientSettings.layer),
      Component.provide(UpdateDevicePreferences.layer),
      Component.provide(UpdateServerSettings.layer),
      Component.provide(RequestNotificationPermission.layer),
      Component.provide(CopyText.layer),
      Component.provide(ListMicrophones.layer),
      Component.provide(UpdateThemeState.layer),
      Component.provide(CheckFontFamily.layer),
      Component.provide(ReadThemeFile.layer),
      Component.provide(PickThemeFiles.layer),
      Component.provide(LoadSpeech.layer),
      Component.provide(RunSpeechAction.layer),
      Component.provide(OpenCloudSignIn.layer),
    );
}
