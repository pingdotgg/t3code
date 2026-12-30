import { textDirection } from "@t3tools/shared/textDirection";
import { separateModelSeed } from "./separateModelSeed.ts";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import { appleSpeechBridge } from "../desktop/speech/appleSpeech.ts";
import type { M } from "gt-i18n";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import { cloudSpeechDisclosure } from "@t3tools/shared/speechCopy";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import {
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechKeys,
  CloudSpeechProvider,
  DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type SpeechCustomWords,
} from "@t3tools/contracts/speech";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  VoiceShortcutMode,
  ClientServerSettingsPatch,
  type ClientSettings,
  type ClientSettingsPatch,
  type VoiceMicrophoneEntry,
} from "@t3tools/contracts/settings";
import { SecretProviderId, SecretReference } from "@t3tools/contracts/secretReference";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { ArrowDown, ArrowUp, GripVertical, KeyRound, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import { Icons } from "../Icons.ts";
import {
  CoreDevicePreferences,
  CoreDevicePreferencesPatch,
  type CoreMicrophone,
  type CoreServerState,
  type CoreSpeechStatus,
} from "../../domain/settings/CoreSettingsDomain.ts";
import { DataModelPicker, DataModelOptionValue } from "./DataModelPicker.ts";
import { DataSelectComponent, SettingsSelect } from "./DataSelect.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import { scopeProjectLabel } from "./CoreScopeSentence.ts";
import {
  DeviceRow,
  devicePreferenceLock,
  lockedBlock,
  projectScopeMembers,
} from "./DataProjectScope.ts";
import {
  CoreFormMessage,
  DraftField,
  makeCoreSettingsForm,
  setClient,
  setDevice,
  setServer,
  toggleFold,
  UpdateClientSettings,
  type CoreFormContext,
  type CoreFormH,
} from "./CoreSettingsForm.ts";
import { VoiceModelBrowser } from "./VoiceModelBrowser.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import { LiveVoiceEnvironments } from "../../queries/settings/LiveVoiceEnvironments.ts";
import type { SessionGrantsResult } from "./connections/connectionsData.ts";
import { withSearchFallbacks } from "./searchFallbacks.ts";
import { languageLabel } from "./voiceModelBrowserLogic.ts";
import {
  Button,
  Dialog,
  Input,
  Label,
  LucideIcon,
  Settings,
  Skeleton,
  Switch,
  Textarea,
  Tooltip,
} from "../../ui/index.ts";
import { MicrophoneTest } from "./CoreMicrophoneTest.ts";
import { catalogCombobox } from "./CatalogCombobox.ts";
import { OpenRouterSignIn } from "./OpenRouterSignIn.ts";
import { SecretSource } from "../../domain/settings/AgentsModel.ts";
import {
  CloudKeyCredential,
  CloudKeyField,
  cloudKeyCredential,
  sameReference,
} from "./CloudKeyField.ts";
import { GetCloudSpeechKeys } from "../../queries/settings/GetCloudSpeechKeys.ts";
import { GetCloudSpeechModels } from "../../queries/settings/GetCloudSpeechModels.ts";
import { ReadAloudSettingsSection } from "./ReadAloudSettings.ts";

/** A product name, shown untranslated, as apps/web. */
const APPLE_SPEECH_LABEL = "Apple Speech";

// apps/web's CloudVoiceConfiguration: consent to send audio to a cloud provider through an
// environment, with the provider's API key saved there, or OpenRouter's from signing in. OpenRouter's
// model is chosen in voice settings. The key is pasted, or read from a secret provider.

const FocusKeyField = Mount.make("FocusKeyField", { args: {} }, (node: HTMLInputElement) =>
  Effect.sync(() => node.focus()).pipe(Effect.as(Component.noop)),
);

const CloudVoiceDialogProps = Schema.Struct({
  provider: CloudSpeechProvider,
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  /** This device already sends its audio to `provider` through this environment. */
  active: Schema.Boolean,
  /** The environment is connected, so its keys can be read and saved. */
  connected: Schema.Boolean,
  /** OpenRouter's model this device dictates with, which enabling keeps. */
  currentModel: Schema.NullOr(Schema.String),
  /** The environment's secret providers the key can be read from. */
  sources: Schema.Array(SecretSource),
  /** The key saved as a reference to one of `sources`, which the dialog opens on. */
  reference: Schema.NullOr(SecretReference),
});

const CloudVoiceDialogMessage = UiSchema.TaggedEnum({
  CompletedLoadCloudKeys: { keys: CloudSpeechKeys },
  FailedLoadCloudKeys: {},
  PressedRetryCloudKeys: {},
  UpdatedKeyDraft: { value: Schema.Redacted(Schema.String) },
  PickedKeySource: { provider: Schema.NullOr(SecretProviderId) },
  PressedSubmitCloud: {},
  SignedInOpenRouter: {},
  PressedUseSavedKey: {},
  PressedRemoveKey: {},
  PressedConfirmRemoveKey: {},
  PressedCancelCloud: {},
  SucceededSaveCloud: {},
  FailedSaveCloud: {},
});

const CloudVoiceDialogEvents = UiSchema.TaggedEnum({ Closed: {} });

/**
 * The device preferences that send audio to `provider` through `environmentId`. OpenRouter keeps
 * the model chosen in voice settings, and starts at the default.
 */
const cloudDestination = (
  provider: CloudSpeechProvider,
  environmentId: EnvironmentId,
  model: string | null,
): CoreDevicePreferencesPatch => ({
  voiceDestination: "cloud",
  voiceEnvironmentId: environmentId,
  voiceCloudProvider: provider,
  voiceCloudModel:
    provider === "openrouter" ? (model ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL) : null,
});

class LoadCloudKeys extends Command.Service<LoadCloudKeys>()("t3/settingsCore/LoadCloudKeys", {
  args: { environmentId: EnvironmentId },
  success: CloudVoiceDialogMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ environmentId }) =>
        api.cloudSpeechKeys(environmentId).pipe(
          Effect.match({
            onSuccess: (keys) => CloudVoiceDialogMessage.CompletedLoadCloudKeys({ keys }),
            onFailure: () => CloudVoiceDialogMessage.FailedLoadCloudKeys(),
          }),
        );
    }),
  );
}

/** Reads the environment's saved keys again, after signing in with OpenRouter. */
class RefreshCloudKeys extends Command.Service<RefreshCloudKeys>()(
  "t3/settingsCore/RefreshCloudKeys",
  { success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => GetCloudSpeechKeys.invalidate().pipe(Effect.as(Component.noop))),
  );
}

/**
 * Saves or removes the key, then, when `enable` is given, points this device at the provider.
 * With a key, the choice waits as pending until the key is saved, as apps/web's
 * pendingCloudAudioChoice: a failed save leaves the previous choice in effect.
 */
class SaveCloudVoice extends Command.Service<SaveCloudVoice>()("t3/settingsCore/SaveCloudVoice", {
  args: {
    environmentId: EnvironmentId,
    provider: CloudSpeechProvider,
    key: Schema.optional(Schema.NullOr(CloudKeyCredential)),
    enable: Schema.NullOr(CoreDevicePreferencesPatch),
  },
  success: CloudVoiceDialogMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ environmentId, provider, key, enable }) =>
        Effect.gen(function* () {
          if (key === undefined) {
            if (enable !== null) yield* api.updateDevicePreferences(enable);
            return;
          }
          const commit = enable === null ? Effect.void : yield* api.pendingCloudVoice(enable);
          yield* api.setCloudSpeechKey(environmentId, provider, key);
          yield* commit;
        }).pipe(
          Effect.match({
            onSuccess: () => CloudVoiceDialogMessage.SucceededSaveCloud(),
            onFailure: () => CloudVoiceDialogMessage.FailedSaveCloud(),
          }),
        );
    }),
  );
}

const CloudVoiceDialog = Html.component({
  name: "CloudVoiceDialog",
  props: CloudVoiceDialogProps,
  model: Schema.Struct({
    keys: Schema.NullOr(CloudSpeechKeys),
    keysFailed: Schema.Boolean,
    /** `Redacted`, so the Router never writes this dialog's state into history. */
    draft: Schema.Redacted(Schema.String),
    /** The secret provider the draft is a reference to, or null for a pasted key. */
    sourceId: Schema.NullOr(SecretProviderId),
    remove: Schema.Boolean,
    busy: Schema.Boolean,
    failed: Schema.Boolean,
  }),
  message: CloudVoiceDialogMessage,
  events: CloudVoiceDialogEvents,
  reads: { i18n: I18n },
  queries: {
    grants: {
      query: GetSessionGrants,
      args: ({ props }) => (props.connected ? { environmentId: props.environmentId } : undefined),
    },
  },
})
  .make({
    init: ($) => {
      const step = $.set({
        keys: null,
        keysFailed: false,
        draft: Redacted.make($.props.reference?.reference ?? ""),
        sourceId: $.props.reference?.provider ?? null,
        remove: false,
        busy: false,
        failed: false,
      });
      if (!$.props.connected) return step;
      return step.run(LoadCloudKeys.make({ environmentId: $.props.environmentId }));
    },
    update: {
      CompletedLoadCloudKeys: ($, { keys }) => $.evolve({ keys, keysFailed: false }),
      FailedLoadCloudKeys: ($) => $.evolve({ keysFailed: true }),
      PressedRetryCloudKeys: ($) =>
        $.evolve({ keysFailed: false }).run(
          LoadCloudKeys.make({ environmentId: $.props.environmentId }),
        ),
      UpdatedKeyDraft: ($, { value }) => $.evolve({ draft: value, failed: false }),
      PickedKeySource: ($, { provider }) =>
        $.evolve({ sourceId: provider, draft: Redacted.make(""), failed: false }),
      PressedSubmitCloud: ($) => {
        const state = cloudDialogState(
          $.props,
          $.model,
          cloudScopes($.queries.grants),
          messagesFor($.reads.i18n.locale),
        );
        if (!state.canSubmit || $.model.busy) return $.model;
        const { provider, environmentId, active, currentModel } = $.props;
        const enable = active ? null : cloudDestination(provider, environmentId, currentModel);
        if (state.credential !== undefined && (!state.routed || state.keyChanged)) {
          return $.evolve({ busy: true, failed: false }).run(
            SaveCloudVoice.make({ environmentId, provider, key: state.credential, enable }),
          );
        }
        return enable === null
          ? $.emit(CloudVoiceDialogEvents.Closed())
          : $.evolve({ busy: true }).run(SaveCloudVoice.make({ environmentId, provider, enable }));
      },
      // OpenRouter saved the key it created on the environment.
      SignedInOpenRouter: ($) => {
        const { provider, environmentId, active, currentModel } = $.props;
        const step = $.run(RefreshCloudKeys.make({}));
        return active
          ? step.emit(CloudVoiceDialogEvents.Closed())
          : step.evolve({ busy: true }).run(
              SaveCloudVoice.make({
                environmentId,
                provider,
                enable: cloudDestination(provider, environmentId, currentModel),
              }),
            );
      },
      PressedUseSavedKey: ($) =>
        $.evolve({ busy: true }).run(
          SaveCloudVoice.make({
            environmentId: $.props.environmentId,
            provider: $.props.provider,
            enable: cloudDestination($.props.provider, $.props.environmentId, $.props.currentModel),
          }),
        ),
      PressedRemoveKey: ($) => $.evolve({ remove: true }),
      PressedConfirmRemoveKey: ($) =>
        $.evolve({ busy: true, failed: false }).run(
          SaveCloudVoice.make({
            environmentId: $.props.environmentId,
            provider: $.props.provider,
            key: null,
            enable: null,
          }),
        ),
      PressedCancelCloud: ($) => ($.model.busy ? $.model : $.emit(CloudVoiceDialogEvents.Closed())),
      SucceededSaveCloud: ($) => $.evolve({ busy: false }).emit(CloudVoiceDialogEvents.Closed()),
      FailedSaveCloud: ($) => $.evolve({ busy: false, failed: true }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { provider, environmentLabel: environment, active } = h.props;
      const name = CLOUD_SPEECH_LABELS[provider];
      const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
      const scopes = cloudScopes(h.queries.grants);
      const state = cloudDialogState(h.props, model, scopes, m);
      const { routed, saved } = state;
      const connected = h.props.connected && scopes.canUse;
      const askAdmin = h.p.children(
        m(msg`Ask an administrator on ${{ environment }} to add an API key.`),
      );
      const keyInput = CloudKeyField(h, {
        id: "voice-cloud-key",
        company,
        sources: state.sources,
        sourceId: state.sourceId,
        referencePlaceholder: state.source?.referencePlaceholder,
        draft: state.draft,
        saved: saved === true,
        disabled: model.busy,
        m,
        onDraft: (value) => CloudVoiceDialogMessage.UpdatedKeyDraft({ value }),
        onSource: (provider) => CloudVoiceDialogMessage.PickedKeySource({ provider }),
        input: (field) => {
          const submitting = field.on("keydown", ({ key }) =>
            key === "Enter" ? CloudVoiceDialogMessage.PressedSubmitCloud() : undefined,
          );
          // apps/web's autoFocus: the field mounts once the saved-key check answers.
          return routed ? submitting : submitting.onMount(FocusKeyField({}));
        },
      });
      const hint =
        state.invalid !== null
          ? state.invalid
          : active && !routed
            ? m(msg("Updating the key keeps dictation enabled."))
            : routed && saved
              ? m(msg("Leave blank to keep the saved key."))
              : null;
      const keyField = [
        routed && connected
          ? OpenRouterSignIn(h, {
              key: "openrouter-sign-in",
              props: { environmentId: h.props.environmentId, disabled: model.busy },
              onEmit: { SignedIn: () => CloudVoiceDialogMessage.SignedInOpenRouter() },
            })
          : null,
        // OpenRouter's sign-in divider names the key field instead.
        routed
          ? null
          : Label(h)
              .attr("for", "voice-cloud-key")
              .children(m(msg("API key"))),
        keyInput,
        hint === null ? null : h.p.class("text-sm text-muted-foreground").children(hint),
      ];
      const body = !connected
        ? h.p.children(
            scopes.loading && h.props.connected
              ? null
              : m(msg`Connect to ${{ environment }} with dictation access to continue.`),
          )
        : model.keysFailed && saved === undefined
          ? Button(h, {
              size: "sm",
              variant: "outline",
              onPress: CloudVoiceDialogMessage.PressedRetryCloudKeys(),
            }).children(m(msg("Retry loading API key")))
          : routed && model.keys !== null && saved === undefined
            ? h.p.children(m(msg`Update ${{ environment }} to use OpenRouter dictation.`))
            : saved === undefined
              ? h.p.attr("role", "status").children(m(msg("Checking for an API key…")))
              : routed
                ? h.div
                    .class("grid gap-3")
                    .children(
                      state.editingKey
                        ? h.div.class("grid gap-2").children(keyField)
                        : !saved
                          ? askAdmin
                          : h.p
                              .class("text-sm text-muted-foreground")
                              .children(
                                m(
                                  msg`Uses the API key saved on ${{ environment }}. This choice applies only to this device.`,
                                ),
                              ),
                    )
                : state.editingKey
                  ? h.div.class("grid gap-2").children(keyField)
                  : !saved
                    ? askAdmin
                    : h.p
                        .class("text-sm text-muted-foreground")
                        .children(
                          m(
                            msg(
                              "This choice applies only to this device. Choose Off to stop sharing.",
                            ),
                          ),
                        );
      const primary = !connected
        ? null
        : model.remove
          ? Button(h, {
              size: "sm",
              variant: "destructive",
              disabled: model.busy,
              onPress: CloudVoiceDialogMessage.PressedConfirmRemoveKey(),
            }).children(m(msg("Remove key")))
          : routed
            ? saved !== undefined && (saved || scopes.canManage)
              ? Button(h, {
                  size: "sm",
                  disabled: model.busy || !state.canSubmit,
                  onPress: CloudVoiceDialogMessage.PressedSubmitCloud(),
                }).children(active ? m(msg({ context: "verb" })`Save`) : m(msg("Save and enable")))
              : null
            : state.editingKey
              ? Button(h, {
                  size: "sm",
                  disabled: model.busy || state.credential === undefined,
                  onPress: CloudVoiceDialogMessage.PressedSubmitCloud(),
                }).children(active ? m(msg("Save key")) : m(msg("Save and enable")))
              : saved && !active
                ? Button(h, {
                    size: "sm",
                    disabled: model.busy,
                    onPress: CloudVoiceDialogMessage.PressedUseSavedKey(),
                  }).children(m(msg`Use ${{ name }}`))
                : null;
      return Dialog.Root(h, {
        key: "voice-cloud-dialog",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => CloudVoiceDialogMessage.PressedCancelCloud() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "md",
            showClose: !model.busy,
            resolve: m,
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(
                  model.remove
                    ? m(msg`Remove the ${{ company }} key?`)
                    : active
                      ? m(msg`Manage ${{ company }} key`)
                      : m(msg`Use ${{ name }} for dictation?`),
                ),
                Dialog.Description(h, dialog).children(
                  model.remove
                    ? m(
                        msg`Everyone using ${{ name }} for dictation on ${{ environment }} will lose access.`,
                      )
                    : active && !routed
                      ? m(
                          msg`Anyone with dictation access to ${{ environment }} can use this API key.`,
                        )
                      : cloudSpeechDisclosure(provider, environment, m),
                ),
              ),
              model.remove ? null : Dialog.Panel(h).children(body),
              model.failed
                ? h.p
                    .attr("role", "alert")
                    .class("px-6 text-sm text-destructive")
                    .children(
                      m(msg("Couldn’t save this change. Check your connection and try again.")),
                    )
                : null,
              Dialog.Footer(h).children(
                connected && scopes.canManage && saved && (active || routed) && !model.remove
                  ? h.div.class("sm:mr-auto").children(
                      Button(h, {
                        size: "sm",
                        variant: "ghost",
                        disabled: model.busy,
                        onPress: CloudVoiceDialogMessage.PressedRemoveKey(),
                      }).children(m(msg("Remove key…"))),
                    )
                  : null,
                Button(h, {
                  size: "sm",
                  variant: "outline",
                  disabled: model.busy,
                  onPress: CloudVoiceDialogMessage.PressedCancelCloud(),
                }).children(m(msg("Cancel"))),
                primary,
              ),
            ],
          }),
      });
    },
  })
  .pipe(
    Component.provide(LoadCloudKeys.layer),
    Component.provide(RefreshCloudKeys.layer),
    Component.provide(SaveCloudVoice.layer),
    Component.provide(GetSessionGrants.layer),
  );

const OpenRouterDictationModelMessage = UiSchema.TaggedEnum({
  ChangedOpen: { open: Schema.Boolean },
  UpdatedQuery: { value: Schema.String },
  PickedModel: { model: Schema.String },
  PressedRetry: {},
});

/** Reads OpenRouter's transcription models again after a failed read. */
class RetryCloudModels extends Command.Service<RetryCloudModels>()(
  "t3/settingsCore/RetryCloudModels",
  { success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => GetCloudSpeechModels.invalidate().pipe(Effect.as(Component.noop))),
  );
}

/** apps/web's OpenRouterDictationModel: the OpenRouter model dictation transcribes with. */
const OpenRouterDictationModel = Html.component({
  name: "OpenRouterDictationModel",
  props: Schema.Struct({ environmentId: EnvironmentId, model: Schema.String }),
  model: Schema.Struct({ open: Schema.Boolean, query: Schema.String }),
  message: OpenRouterDictationModelMessage,
  events: UiSchema.TaggedEnum({ PickedModel: { model: Schema.String } }),
  reads: { i18n: I18n },
  queries: {
    models: {
      query: GetCloudSpeechModels,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
  restore: false,
})
  .make({
    init: () => ({ open: false, query: "" }),
    update: {
      ChangedOpen: ($, { open }) => $.set({ open, query: "" }),
      UpdatedQuery: ($, { value }) => $.evolve({ query: value }),
      PickedModel: ($, { model }) => {
        const step = $.set({ open: false, query: "" });
        return model === "" || model === $.props.model
          ? step
          : step.emit({ _tag: "PickedModel", model });
      },
      PressedRetry: ($) => $.run(RetryCloudModels.make({})),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const models = h.queries.models;
      if (AsyncResult.isSuccess(models)) {
        const current = h.props.model;
        const delisted = !models.value.some((entry) => entry.id === current);
        return h.div.class("grid gap-1").children(
          catalogCombobox(h, m, {
            key: "voice-cloud-model",
            items: models.value,
            value: current,
            open: model.open,
            query: model.query,
            label: m(msg("OpenRouter model")),
            placeholder: m(msg("Search transcription models")),
            empty: m(msg("No transcription model matches.")),
            showIds: true,
            onOpen: OpenRouterDictationModelMessage.ChangedOpen({ open: true }),
            onClose: OpenRouterDictationModelMessage.ChangedOpen({ open: false }),
            onPick: (value) => OpenRouterDictationModelMessage.PickedModel({ model: value }),
            onQuery: (value) => OpenRouterDictationModelMessage.UpdatedQuery({ value }),
          }),
          delisted
            ? h.p
                .attr("role", "alert")
                .class("text-sm text-destructive")
                .children(
                  m(
                    msg`OpenRouter no longer lists ${{ current }}. Dictation stays off until you choose another model.`,
                  ),
                )
            : null,
        );
      }
      return AsyncResult.isFailure(models)
        ? Button(h, {
            size: "sm",
            variant: "outline",
            onPress: OpenRouterDictationModelMessage.PressedRetry(),
          }).children(m(msg("Retry loading models")))
        : h.p
            .attr("role", "status")
            .class("text-sm text-muted-foreground")
            .children(m(msg("Loading transcription models…")));
    },
  })
  .pipe(Component.provide([GetCloudSpeechModels.layer, RetryCloudModels.layer]));

/** apps/web's useEnvironmentScope reads for the dialog: dictate there, and manage its keys. */
function cloudScopes<E>(grants: AsyncResult.AsyncResult<SessionGrantsResult, E>) {
  const value = AsyncResult.isSuccess(grants) ? grants.value : null;
  return {
    loading: value === null,
    canUse: grantsScope(value, AuthOrchestrationOperateScope),
    canManage: grantsScope(value, AuthSettingsWriteScope),
    canUseReferences: grantsScope(value, AuthProvidersManageScope),
  };
}

// apps/web's CleanupModelRow control: a switch for a dedicated cleanup model, then its picker.
// Off means cleanup uses the environment's text generation model.
const CleanupModelProps = Schema.Struct({
  selection: Schema.NullOr(ModelSelection),
  textGeneration: ModelSelection,
});

const CleanupModelMessage = UiSchema.TaggedEnum({
  SucceededLoadModels: { models: Schema.Array(SettingsDataApi.DataModelOption) },
  FailedLoadModels: {},
  ToggledDedicated: {},
  PickedModel: { instanceId: ProviderInstanceId, model: Schema.String },
  ChangedOptions: { options: Schema.Array(DataModelOptionValue) },
});

const CleanupModelEvents = UiSchema.TaggedEnum({
  ChangedSelection: { selection: Schema.NullOr(ModelSelection) },
});

class LoadCleanupModels extends Command.Service<LoadCleanupModels>()(
  "t3/settingsCore/LoadCleanupModels",
  { args: {}, success: CleanupModelMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // Optional: a settings row's control slot can't require a service.
      const api = yield* Effect.serviceOption(SettingsDataApi.SettingsDataApi);
      const models: Effect.Effect<
        ReadonlyArray<SettingsDataApi.DataModelOption>,
        string
      > = Option.match(api, {
        onNone: () => Effect.succeed([]),
        onSome: (service) => service.providerModels,
      });
      return () =>
        models.pipe(
          Effect.match({
            onSuccess: (models) =>
              CleanupModelMessage.SucceededLoadModels({
                models: models.filter((entry) => entry.supportsTextGeneration),
              }),
            onFailure: () => CleanupModelMessage.FailedLoadModels(),
          }),
        );
    }),
  );
}

const selectionWith = (
  instanceId: ProviderInstanceId,
  model: string,
  options: ModelSelection["options"],
): ModelSelection => ({
  instanceId,
  model,
  ...(options === undefined ? {} : { options }),
});

const CleanupModelControl = Html.component({
  name: "CleanupModelControl",
  props: CleanupModelProps,
  model: Schema.Struct({ models: Schema.NullOr(Schema.Array(SettingsDataApi.DataModelOption)) }),
  message: CleanupModelMessage,
  events: CleanupModelEvents,
  // Optional: it is a settings row's control, a slot typed without requirements.
  reads: { i18n: { provider: I18n, optional: true } },
})
  .make({
    init: ($) => $.set({ models: null }).run(LoadCleanupModels.make({})),
    update: {
      SucceededLoadModels: ($, { models }) => $.evolve({ models }),
      FailedLoadModels: ($) => $.evolve({ models: [] }),
      ToggledDedicated: ($) => {
        const text = $.props.textGeneration;
        // apps/web: from the text generation model, unless this environment no longer lists it.
        return $.emit(
          CleanupModelEvents.ChangedSelection({
            selection:
              $.props.selection === null
                ? separateModelSeed({
                    preferred: selectionWith(text.instanceId, text.model, text.options),
                    models: $.model.models ?? [],
                  })
                : null,
          }),
        );
      },
      PickedModel: ($, { instanceId, model }) => {
        const current = $.props.selection;
        return $.emit(
          CleanupModelEvents.ChangedSelection({
            selection:
              current !== null && current.instanceId === instanceId && current.model === model
                ? current
                : selectionWith(instanceId, model, undefined),
          }),
        );
      },
      ChangedOptions: ($, { options }) => {
        const current = $.props.selection;
        return current === null
          ? $.model
          : $.emit(
              CleanupModelEvents.ChangedSelection({
                selection: selectionWith(
                  current.instanceId,
                  current.model,
                  options.map((option) => ({ ...option })),
                ),
              }),
            );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
      const selection = h.props.selection;
      const dedicated = selection !== null;
      const models = model.models ?? [];
      const hasProvider = models.length > 0;
      const instanceKnown =
        selection !== null && models.some((entry) => entry.provider === selection.instanceId);
      const options = selection?.options;
      return h.div
        .class("flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end")
        .children(
          dedicated && model.models !== null && (!hasProvider || !instanceKnown)
            ? h.span
                .class("text-sm text-muted-foreground")
                .children(m(msg("No text generation providers available.")))
            : null,
          selection !== null && hasProvider && instanceKnown
            ? DataModelPicker(h, {
                key: "cleanup-model",
                props: {
                  label: m(msg("Cleanup model")),
                  value: { instanceId: selection.instanceId, model: selection.model },
                  models,
                  optionValues: Array.isArray(options)
                    ? (options as ReadonlyArray<DataModelOptionValue>)
                    : [],
                  showOptions: true,
                  optionsLabel: m(
                    msg`${{ model: m(msg("Cleanup model")) }} ${{ option: m(msg({ context: "heading for model options" })`Options`) }}`,
                  ),
                },
                onEmit: {
                  PickedModel: ({ instanceId, model: picked }) =>
                    CleanupModelMessage.PickedModel({ instanceId, model: picked }),
                  ChangedOptions: ({ options: values }) =>
                    CleanupModelMessage.ChangedOptions({ options: values }),
                },
              })
            : null,
          Switch(h, {
            checked: dedicated,
            disabled: !dedicated && !hasProvider,
            label: m(msg("Use a separate cleanup model")),
            onToggle: CleanupModelMessage.ToggledDedicated(),
          }),
        );
    },
  })
  .pipe(Component.provide(LoadCleanupModels.layer));

type CloudDialogModel = {
  readonly keys: CloudSpeechKeys | null;
  readonly draft: Redacted.Redacted<string>;
  readonly sourceId: SecretProviderId | null;
};

function cloudDialogState(
  props: typeof CloudVoiceDialogProps.Type,
  model: CloudDialogModel,
  scopes: { readonly canManage: boolean; readonly canUseReferences: boolean },
  m: M,
) {
  const routed = props.provider === "openrouter";
  const saved = model.keys === null ? undefined : model.keys[props.provider];
  // apps/web reads references only with permission to manage the environment's providers.
  const sources = scopes.canUseReferences ? props.sources : [];
  const referenced = sources.some((source) => source.id === model.sourceId);
  const sourceId = referenced ? model.sourceId : null;
  const draft = referenced || model.sourceId === null ? model.draft : Redacted.make("");
  const key = cloudKeyCredential(sources, sourceId, draft, m);
  const credential = key.credential;
  const keyChanged = credential !== undefined && !sameReference(credential, props.reference);
  const keyReady = key.typed ? credential !== undefined : saved === true;
  return {
    routed,
    saved,
    sources,
    sourceId,
    draft,
    source: key.source,
    invalid: key.invalid,
    credential,
    keyChanged,
    // Fixed providers edit the key only when nothing is saved or the device already uses them.
    editingKey: scopes.canManage && saved !== undefined && (routed || props.active || !saved),
    canSubmit: routed ? keyReady && (!props.active || keyChanged) : credential !== undefined,
  };
}

// apps/web's "Transcribe with": Off, Apple Speech on this Mac, every environment, and each
// environment's cloud providers ("Cloud via {environment}"), whatever environment is in scope.
const VoiceDestinationMessage = UiSchema.TaggedEnum({
  PickedDestination: { value: Schema.String },
  PressedManageKey: {},
  ClosedCloudDialog: {},
});
const VoiceDestinationEvents = UiSchema.TaggedEnum({
  ChangedDevice: { patch: CoreDevicePreferencesPatch },
});

const PendingCloud = Schema.Struct({ provider: CloudSpeechProvider, environmentId: EnvironmentId });

/** Each choice's select value; a cloud one names its provider first, for its icon. */
const environmentValue = (environmentId: string) => `environment:${environmentId}`;
const cloudValue = (provider: CloudSpeechProvider, environmentId: string) =>
  `cloud:${provider}:${environmentId}`;

function deviceDestinationValue(device: CoreDevicePreferences) {
  const { voiceDestination: destination, voiceEnvironmentId: environmentId } = device;
  if (destination === "cloud" && device.voiceCloudProvider !== null && environmentId !== null) {
    return cloudValue(device.voiceCloudProvider, environmentId);
  }
  if (destination === "environment" && environmentId !== null) {
    return environmentValue(environmentId);
  }
  if (destination === "device") return appleSpeechBridge ? "device" : "other";
  return destination === "unset" ? "unset" : "off";
}

const VoiceDestinationRow = Html.component({
  name: "VoiceDestinationRow",
  props: Schema.Struct({ device: CoreDevicePreferences }),
  model: Schema.Struct({ pendingCloud: Schema.NullOr(PendingCloud) }),
  message: VoiceDestinationMessage,
  events: VoiceDestinationEvents,
  reads: { i18n: I18n },
  queries: {
    environments: { query: LiveVoiceEnvironments, args: () => ({}) },
    // apps/web's canManageKey: settings write access on the cloud choice's environment.
    grants: {
      query: GetSessionGrants,
      args: ({ props }) =>
        props.device.voiceDestination === "cloud" && props.device.voiceEnvironmentId !== null
          ? { environmentId: props.device.voiceEnvironmentId }
          : undefined,
    },
  },
  restore: () => ({ pendingCloud: null }),
})
  .make({
    init: ($) => $.set({ pendingCloud: null }),
    update: {
      PickedDestination: ($, { value }) => {
        if (value === "off") {
          return $.evolve({ pendingCloud: null }).emit(
            VoiceDestinationEvents.ChangedDevice({
              patch: { voiceDestination: "off", voiceEnvironmentId: null },
            }),
          );
        }
        if (value === "device") {
          return $.evolve({ pendingCloud: null }).emit(
            VoiceDestinationEvents.ChangedDevice({
              patch: { voiceDestination: "device", voiceEnvironmentId: null },
            }),
          );
        }
        const environments = AsyncResult.isSuccess($.queries.environments)
          ? $.queries.environments.value
          : [];
        const environment = environments.find(
          (entry) => environmentValue(entry.environmentId) === value,
        );
        if (environment !== undefined) {
          return $.evolve({ pendingCloud: null }).emit(
            VoiceDestinationEvents.ChangedDevice({
              patch: {
                voiceDestination: "environment",
                voiceEnvironmentId: environment.environmentId,
              },
            }),
          );
        }
        // A cloud provider needs consent (and maybe a key) before audio goes there.
        for (const entry of environments) {
          if (!entry.cloudVoiceTranscription) continue;
          const provider = CloudSpeechProvider.literals.find(
            (candidate) => cloudValue(candidate, entry.environmentId) === value,
          );
          if (provider !== undefined) {
            return $.evolve({
              pendingCloud: { provider, environmentId: entry.environmentId },
            });
          }
        }
        return $.model;
      },
      PressedManageKey: ($) => {
        const { voiceCloudProvider: provider, voiceEnvironmentId: environmentId } = $.props.device;
        return provider === null || environmentId === null
          ? $.model
          : $.evolve({ pendingCloud: { provider, environmentId } });
      },
      ClosedCloudDialog: ($) => $.evolve({ pendingCloud: null }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { device } = h.props;
      const environments = AsyncResult.isSuccess(h.queries.environments)
        ? h.queries.environments.value
        : [];
      const destination = device.voiceDestination;
      const cloudProvider = destination === "cloud" ? device.voiceCloudProvider : null;
      const destinationValue = deviceDestinationValue(device);
      const chosen =
        destination === "environment" || destination === "cloud"
          ? environments.find((entry) => entry.environmentId === device.voiceEnvironmentId)
          : undefined;
      const cloudChoices = environments
        .filter((entry) => entry.cloudVoiceTranscription)
        .flatMap((entry) =>
          CloudSpeechProvider.literals.map((provider) => ({
            value: cloudValue(provider, entry.environmentId),
            label: m(
              msg`${{ provider: CLOUD_SPEECH_LABELS[provider] }} via ${{ environment: entry.label }}`,
            ),
            menuLabel: CLOUD_SPEECH_LABELS[provider],
            trigger: {
              text: CLOUD_SPEECH_LABELS[provider],
              muted: ` ${m(msg`via ${{ environment: entry.label }}`)}`,
            },
            group: m(msg`Cloud via ${{ environment: entry.label }}`),
          })),
        );
      const unavailable =
        device.voiceEnvironmentId !== null &&
        (destination === "environment" || cloudProvider !== null) &&
        (chosen === undefined ||
          (cloudProvider !== null &&
            !cloudChoices.some((choice) => choice.value === destinationValue)));
      const choices = [
        { value: "off", label: m(msg("Off")) },
        // apps/web's Apple Speech choice: dictation on this Mac, in the desktop app only.
        ...(appleSpeechBridge ? [{ value: "device", label: APPLE_SPEECH_LABEL }] : []),
        ...environments.map((entry) => ({
          value: environmentValue(entry.environmentId),
          label: entry.label,
          group: m(msg("On an environment")),
        })),
        ...cloudChoices,
        ...(unavailable
          ? [
              {
                value: destinationValue,
                label: m(msg("Chosen environment (unavailable)")),
                // apps/web's trigger keeps the provider: "OpenAI via unavailable environment".
                ...(cloudProvider === null
                  ? {}
                  : {
                      trigger: {
                        text: CLOUD_SPEECH_LABELS[cloudProvider],
                        muted: ` ${m(msg`via ${{ environment: chosen?.label ?? m(msg("unavailable environment")) }}`)}`,
                      },
                    }),
              },
            ]
          : []),
        ...(destinationValue === "other" ? [{ value: "other", label: APPLE_SPEECH_LABEL }] : []),
      ];
      const localDefault = environments.find((entry) => entry.localDefault);
      const unsupported =
        destination === "environment" &&
        chosen !== undefined &&
        chosen.voiceTranscription === false;
      const grants = AsyncResult.isSuccess(h.queries.grants) ? h.queries.grants.value : null;
      const canManageKey = grantsScope(grants, AuthSettingsWriteScope);
      const manageLabel = m(msg("Manage key"));
      const pending = model.pendingCloud;
      const pendingEnvironment =
        pending === null
          ? undefined
          : environments.find((entry) => entry.environmentId === pending.environmentId);
      return h.div.class("contents").children(
        Settings.Row(h, {
          id: "voice-transcription-destination",
          title: m(msg("Transcribe with")),
          description: unsupported
            ? m(
                msg`${{ label: chosen.label }} can’t transcribe audio locally. Choose another destination.`,
              )
            : destinationValue === "other"
              ? m(msg("Chosen in the T3 Code app. Pick Off or an environment to change it here."))
              : destinationValue === "unset" && localDefault !== undefined
                ? m(
                    msg`Your first dictation uses ${{ label: localDefault.label }}, so audio stays on this computer.`,
                  )
                : m(msg("Where your speech is turned into text.")),
          control: h.div
            .class("flex w-full min-w-0 items-center gap-1.5 @min-[32rem]/settings-row:w-auto")
            .children(
              DataSelectComponent(h, {
                key: "voice-transcription-destination",
                props: {
                  label: m(msg("Transcribe with")),
                  value: destinationValue === "unset" ? null : destinationValue,
                  placeholder: m(msg("Not set")),
                  placeholderAsValue: true,
                  choices,
                  iconSet: "voice-destination",
                  width:
                    "min-w-0 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:max-w-72",
                },
                onEmit: {
                  Picked: ({ value }) =>
                    value === destinationValue
                      ? undefined
                      : VoiceDestinationMessage.PickedDestination({ value }),
                },
              }),
              cloudProvider !== null && chosen !== undefined && canManageKey
                ? Tooltip.Trigger(h, {
                    key: "manage-cloud-key",
                    label: manageLabel,
                    render: (trigger) =>
                      Button(h, {
                        element: trigger(h.button),
                        variant: "ghost",
                        size: "icon-sm",
                        onPress: VoiceDestinationMessage.PressedManageKey(),
                      })
                        .attr("aria-label", manageLabel)
                        .children(LucideIcon(h, KeyRound, { size: 16 })),
                  })
                : null,
            ),
        }),
        pending !== null && pendingEnvironment !== undefined
          ? CloudVoiceDialog(h, {
              key: `voice-cloud-${pending.provider}-${pending.environmentId}`,
              props: {
                provider: pending.provider,
                environmentId: pending.environmentId,
                environmentLabel: pendingEnvironment.label,
                connected: pendingEnvironment.connected,
                active:
                  cloudProvider === pending.provider &&
                  device.voiceEnvironmentId === pending.environmentId,
                currentModel:
                  cloudProvider === "openrouter" &&
                  pending.provider === "openrouter" &&
                  device.voiceEnvironmentId === pending.environmentId
                    ? device.voiceCloudModel
                    : null,
                sources: pendingEnvironment.secretSources,
                reference:
                  pendingEnvironment.cloudSpeechReferences.find(
                    (entry) => entry.provider === pending.provider,
                  )?.secret ?? null,
              },
              onEmit: { Closed: () => VoiceDestinationMessage.ClosedCloudDialog() },
            })
          : null,
      );
    },
  })
  .pipe(Component.provide([LiveVoiceEnvironments.layer, GetSessionGrants.layer]));

// Port of apps/web/src/components/settings/VoiceSettingsPanel.tsx for what a browser can set:
// microphone order, dictation shortcut, where audio goes, filtering, the dictionary and cleanup.

const SHORTCUT_MODES: Record<VoiceShortcutMode, { label: Marked; hint: string }> = {
  auto: {
    label: msg({ context: "dictation shortcut mode" })`Auto`,
    hint: msg("Tap to toggle, hold to talk"),
  },
  hold: {
    label: msg({ context: "dictation shortcut mode: record while the key is held" })`Hold`,
    hint: msg("Record while held"),
  },
  toggle: {
    label: msg({ context: "dictation shortcut mode: tap to start and stop" })`Toggle`,
    hint: msg("Tap to start, tap to stop"),
  },
};
const isVoiceShortcutMode = Schema.is(VoiceShortcutMode);
const SYSTEM_DEFAULT: VoiceMicrophoneEntry = { kind: "default" };
// Browser aliases for whichever device the OS picks; the order keeps them as System default.
const ALIAS_DEVICE_IDS = new Set(["", "default", "communications"]);

function microphoneKey(entry: VoiceMicrophoneEntry): string {
  return entry.kind === "default" ? "default" : `device:${entry.deviceId}`;
}

function microphoneOrder(settings: ClientSettings): ReadonlyArray<VoiceMicrophoneEntry> {
  if (settings.voiceMicrophones.length === 0) {
    return settings.voiceMicrophone
      ? [{ kind: "device", deviceId: settings.voiceMicrophone, label: "" }, SYSTEM_DEFAULT]
      : [SYSTEM_DEFAULT];
  }
  const keys = new Set<string>();
  const order = settings.voiceMicrophones.filter((entry) => {
    const key = microphoneKey(entry);
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
  return keys.has("default") ? order : [...order, SYSTEM_DEFAULT];
}

/** New labelled devices join right after System default, as apps/web remembers them. */
function rememberMicrophones(
  order: ReadonlyArray<VoiceMicrophoneEntry>,
  devices: ReadonlyArray<CoreMicrophone>,
): ReadonlyArray<VoiceMicrophoneEntry> | null {
  let next: VoiceMicrophoneEntry[] | null = null;
  for (const device of devices) {
    if (!device.label || ALIAS_DEVICE_IDS.has(device.deviceId)) continue;
    const current: ReadonlyArray<VoiceMicrophoneEntry> = next ?? order;
    const index = current.findIndex(
      (entry) => entry.kind === "device" && entry.deviceId === device.deviceId,
    );
    const existing = current[index];
    if (existing?.kind === "device" && existing.label === device.label) continue;
    next ??= [...order];
    const entry: VoiceMicrophoneEntry = {
      kind: "device",
      deviceId: device.deviceId,
      label: device.label,
    };
    if (index === -1) next.splice(next.findIndex((item) => item.kind === "default") + 1, 0, entry);
    else next[index] = entry;
  }
  return next;
}

function moveMicrophone(
  order: ReadonlyArray<VoiceMicrophoneEntry>,
  key: string,
  steps: number,
): ReadonlyArray<VoiceMicrophoneEntry> {
  const from = order.findIndex((entry) => microphoneKey(entry) === key);
  const to = Math.max(0, Math.min(order.length - 1, from + steps));
  if (from === -1 || from === to) return order;
  const next = [...order];
  const [moved] = next.splice(from, 1);
  if (moved) next.splice(to, 0, moved);
  return next;
}

/** The device voice input opens: the first remembered microphone that is connected. */
function preferredMicrophoneId(
  order: ReadonlyArray<VoiceMicrophoneEntry>,
  devices: ReadonlyArray<CoreMicrophone>,
): string {
  const devicesKnown = devices.some((device) => device.deviceId);
  const entry = order.find(
    (candidate) =>
      candidate.kind === "default" ||
      !devicesKnown ||
      devices.some((device) => device.deviceId === candidate.deviceId),
  );
  return entry?.kind === "device" ? entry.deviceId : "";
}

const MICROPHONE_DRAG_TYPE = "application/x-t3code-microphone";

function MicrophoneList(
  h: CoreFormH,
  m: M,
  order: ReadonlyArray<VoiceMicrophoneEntry>,
  devices: ReadonlyArray<CoreMicrophone>,
) {
  const devicesKnown = devices.some((device) => device.deviceId);
  const connected = (entry: VoiceMicrophoneEntry) =>
    entry.kind === "default" ||
    !devicesKnown ||
    devices.some((device) => device.deviceId === entry.deviceId);
  const inUse = microphoneKey(order.find(connected) ?? SYSTEM_DEFAULT);
  const keys = order.map(microphoneKey);
  return h.ol
    .attr("aria-label", m(msg("Microphones, preferred first")))
    .class("divide-y divide-border/60 rounded-lg border border-border/60")
    .children(
      order.map((entry, index) => {
        const key = keys[index]!;
        const name =
          entry.kind === "default"
            ? m(msg("System default"))
            : entry.label || m(msg("Saved microphone"));
        const move = (steps: number) =>
          setClient({ voiceMicrophones: moveMicrophone(order, key, steps) });
        return h.li
          .key(key)
          .class(
            // Phones put the marker and controls on a second line so names stay readable.
            "grid grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-2 py-1.5 ps-3 pe-1.5 @min-[32rem]/settings-row:grid-cols-[1rem_auto_minmax(0,1fr)_auto_auto]",
          )
          .dropTarget({ accepts: [MICROPHONE_DRAG_TYPE], dropEffect: "move" })
          .on("drop", ({ data }) => {
            const from = keys.indexOf(data[MICROPHONE_DRAG_TYPE] ?? "");
            return from === -1 || from === index ? undefined : move(index - from);
          })
          .children(
            h.span.class("text-xs tabular-nums text-muted-foreground").children(String(index + 1)),
            h.span
              .class(
                "col-span-2 text-sm leading-5 break-words @min-[32rem]/settings-row:col-span-1",
              )
              .children(name),
            h.span
              .class("col-start-2 flex @min-[32rem]/settings-row:col-start-auto")
              .children(
                inUse === key
                  ? h.span
                      .class("rounded-sm bg-success/12 px-1 text-2xs text-success-foreground")
                      .children(m(msg("In use")))
                  : entry.kind === "device" && devicesKnown && !connected(entry)
                    ? h.span
                        .class("text-2xs text-muted-foreground")
                        .children(m(msg("Not connected")))
                    : null,
              ),
            // Pointer-only, as apps/web's; the step buttons reorder from the keyboard.
            h.span
              .attr("aria-hidden", "true")
              .class(
                "hidden size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 hover:text-foreground active:cursor-grabbing @min-[32rem]/settings-row:flex",
              )
              .draggable({ [MICROPHONE_DRAG_TYPE]: key }, { effectAllowed: "move" })
              .children(LucideIcon(h, GripVertical, { size: 14 })),
            h.span.class("flex items-center gap-0.5").children(
              Button(h, {
                variant: "ghost-muted",
                size: "icon-xs",
                disabled: index === 0,
                onPress: move(-1),
              })
                .attr("aria-label", m(msg`Move ${{ name }} up`))
                .children(LucideIcon(h, ArrowUp)),
              Button(h, {
                variant: "ghost-muted",
                size: "icon-xs",
                disabled: index === order.length - 1,
                onPress: move(1),
              })
                .attr("aria-label", m(msg`Move ${{ name }} down`))
                .children(LucideIcon(h, ArrowDown)),
              entry.kind === "device"
                ? Button(h, {
                    variant: "ghost-muted",
                    size: "icon-xs",
                    onPress: setClient({
                      voiceMicrophones: order.filter(
                        (candidate) => microphoneKey(candidate) !== key,
                      ),
                    }),
                  })
                    .attr("aria-label", m(msg`Forget ${{ name }}`))
                    .children(LucideIcon(h, X))
                : h.span.attr("aria-hidden", "true").class("size-7 sm:size-6"),
            ),
          );
      }),
    );
}

/** Vocabulary stored on the environment, or on the project picked in the scope sentence. */
function ProjectDictionaryRow(h: CoreFormH, context: CoreFormContext, server: CoreServerState) {
  const { m, model, props } = context;
  const members = projectScopeMembers(props);
  const label =
    props.projectScope === null || props.projectScope === undefined
      ? null
      : scopeProjectLabel(props.projects, props.projectScope, server.environmentId);
  const overrides = server.settings.projectSettingsOverrides;
  const first = members[0];
  const words =
    (first === undefined ? undefined : overrides[first]?.speechProjectCustomWords) ??
    server.settings.speechProjectCustomWords;
  const write = (speechProjectCustomWords: SpeechCustomWords) => ({
    server:
      members.length === 0
        ? { speechProjectCustomWords }
        : {
            projectSettingsOverrides: Object.fromEntries(
              members.map((id) => [id, { ...overrides[id], speechProjectCustomWords }]),
            ),
          },
  });
  const projectScoped = members.length > 0;
  return Settings.Row(h, {
    id: "speech-project-dictionary",
    title: projectScoped ? m(msg("Project dictionary")) : m(msg("Shared dictionary")),
    badge: InheritanceBadge(h, m, props, server.settings, "speechProjectCustomWords"),
    description: projectScoped
      ? m(msg`Used by everyone who dictates in ${{ label: label ?? "" }}.`)
      : m(msg("Used by everyone who dictates on this environment.")),
    children: [
      h.div.class("mt-3 pb-2").children(
        DictionaryEditor(h, m, model, {
          draftId: "speech-project-dictionary",
          label: projectScoped ? m(msg("project dictionary")) : m(msg("shared dictionary")),
          words,
          disabled: false,
          change: write,
        }),
      ),
    ],
  });
}

const normalizeTerm = (value: string) => value.replace(/\s+/g, " ").trim().normalize("NFC");

/** apps/web's DictionaryEditor: comma-separated words in, chips out, each with its own aliases. */
function DictionaryEditor(
  h: CoreFormH,
  m: M,
  model: CoreFormContext["model"],
  options: {
    readonly draftId: string;
    readonly label: string;
    readonly words: SpeechCustomWords;
    readonly disabled?: boolean | undefined;
    /** The settings write for a new word list. */
    readonly change: (words: SpeechCustomWords) => {
      readonly client?: ClientSettingsPatch;
      readonly server?: typeof ClientServerSettingsPatch.Type;
    };
  },
) {
  const { draftId, words, label } = options;
  const disabled = options.disabled === true;
  const aliasTermId = `${draftId}#alias-term`;
  const aliasValueId = `${draftId}#alias`;
  const termDraft = model.drafts[draftId] ?? "";
  const aliasTerm = model.drafts[aliasTermId] ?? "";
  const aliasValue = model.drafts[aliasValueId] ?? "";
  const spellings = new Set(
    words.flatMap(({ term, aliases }) =>
      [term, ...aliases].map((word) => word.toLocaleLowerCase()),
    ),
  );
  const seen = new Set(spellings);
  const newTerms = termDraft
    .split(/[,\n]/)
    .map(normalizeTerm)
    .filter((term) => {
      const key = term.toLocaleLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const canAddTerm =
    !disabled &&
    newTerms.length > 0 &&
    newTerms.every((term) => term.length <= 50) &&
    words.length + newTerms.length <= 100;
  const addTerm = canAddTerm
    ? CoreFormMessage.CommittedDrafts({
        clear: [draftId],
        focus: draftId,
        ...options.change([...words, ...newTerms.map((term) => ({ term, aliases: [] }))]),
      })
    : undefined;
  const alias = normalizeTerm(aliasValue);
  const addAlias =
    alias && alias.length <= 50 && !spellings.has(alias.toLocaleLowerCase())
      ? CoreFormMessage.CommittedDrafts({
          clear: [aliasTermId, aliasValueId],
          ...options.change(
            words.map((entry) =>
              entry.term === aliasTerm && entry.aliases.length < 8
                ? { term: entry.term, aliases: [...entry.aliases, alias] }
                : entry,
            ),
          ),
        })
      : undefined;
  const closeAlias = CoreFormMessage.CommittedDrafts({ clear: [aliasTermId, aliasValueId] });
  return [
    h.div.class("flex items-start gap-2").children(
      // One line while empty, so a wrapped placeholder never makes the field taller than Add.
      h.div.class("min-w-0 flex-1 [&_textarea]:placeholder-shown:whitespace-nowrap").children(
        Textarea(h, { autosize: true })
          .attr("rows", "1")
          .attr("maxlength", "5100")
          .attr("disabled", disabled ? "" : undefined)
          .attr("placeholder", m(msg("Add words, separated by commas")))
          .attr("dir", "auto")
          .attr("aria-label", m(msg`Add a word or phrase to the ${{ label }}`))
          .ref(DraftField.at(draftId))
          .value(termDraft)
          .on("input", ({ value }) => CoreFormMessage.UpdatedDraft({ id: draftId, value }))
          .on(
            "keydown",
            ({ key, shift, composing }) =>
              key !== "Enter" || shift || composing
                ? undefined
                : (addTerm ?? CoreFormMessage.UpdatedDraft({ id: draftId, value: termDraft })),
            { preventDefault: true },
          ),
      ),
      Button(h, { variant: "outline", disabled: !addTerm, onPress: addTerm }).children(
        Icons.plus(h, 16),
        m(msg("Add")),
      ),
    ),
    words.length > 0
      ? h.ul
          .attr("aria-label", m(msg`${{ label }} entries`))
          .class(
            "mt-2.5 flex flex-col gap-1.5 @min-[32rem]/settings-row:flex-row @min-[32rem]/settings-row:flex-wrap",
          )
          .children(
            words.map(({ term, aliases }) =>
              h.li
                .key(term)
                .class(
                  "flex items-center gap-1 rounded-md border border-border/60 bg-muted/30 py-0.5 pl-2 pr-0.5 text-xs",
                )
                .children(
                  h.bdi.attr("dir", textDirection(term)).class("font-medium").children(term),
                  aliases.length > 0
                    ? h.span
                        .class("text-muted-foreground")
                        .children(
                          "← ",
                          ...aliases.flatMap((alias, index) => [
                            index > 0 ? ", " : null,
                            h.bdi.attr("dir", textDirection(alias)).children(alias),
                          ]),
                        )
                    : null,
                  aliasTerm === term
                    ? Input(h, {
                        value: aliasValue,
                        onUpdate: (value) =>
                          CoreFormMessage.UpdatedDraft({ id: aliasValueId, value }),
                        width: "w-32",
                      })
                        .attr("type", "text")
                        .attr("autofocus", "")
                        .attr("maxlength", "50")
                        .attr("aria-label", m(msg`Alias for ${{ term }}`))
                        .attr("placeholder", m(msg("Misspelling")))
                        .class("ms-auto")
                        .on("blur", () => closeAlias)
                        .on(
                          "keydown",
                          ({ key }) =>
                            key === "Escape" ? closeAlias : key === "Enter" ? addAlias : undefined,
                          { preventDefault: true },
                        )
                    : Button(h, {
                        size: "xs",
                        variant: "ghost-muted",
                        disabled: disabled || aliases.length >= 8,
                        onPress: CoreFormMessage.UpdatedDraft({ id: aliasTermId, value: term }),
                      })
                        .attr("aria-label", m(msg`Add an alias for ${{ term }}`))
                        .attr("dir", "auto")
                        .class("ms-auto")
                        .children(m(msg("Alias"))),
                  Button(h, {
                    size: "icon-xs",
                    variant: "ghost-muted",
                    disabled,
                    onPress: CoreFormMessage.CommittedDrafts({
                      clear: [],
                      ...options.change(words.filter((entry) => entry.term !== term)),
                    }),
                  })
                    .attr("aria-label", m(msg`Remove ${{ term }}`))
                    .children(Icons.x(h, 16)),
                ),
            ),
          )
      : null,
  ];
}

/** The language picker, for an environment model or a cloud provider's language list. */
function LanguageRow<Msg>(
  h: Html.H<Msg>,
  m: M,
  locale: string,
  speechLanguage: string,
  options: {
    readonly languages: ReadonlyArray<string>;
    readonly supportsLanguageDetection: boolean;
    readonly description: string;
    /** What "automatic" reads as in the trigger; Apple Speech says "Auto". */
    readonly automaticLabel?: string | undefined;
    readonly onChange: (speechLanguage: string) => Msg;
    /** Why this device's choice is read-only in the page's scope, if it is. */
    readonly lock: string | null;
  },
) {
  // apps/web's SpeechLanguageSelect: the trigger names what transcription will actually use.
  const languageName = (code: string) => languageLabel(code, locale);
  const preference = speechLanguage;
  const resolved = effectiveSpeechLanguage(options, preference);
  const effective =
    resolved === "auto"
      ? (options.automaticLabel ?? m(msg("Auto-detect")))
      : languageName(resolved);
  const unavailable =
    preference !== "auto" && preference !== resolved
      ? m(msg`${{ language: languageName(preference) }} unavailable`)
      : null;
  const preferenceLabel = unavailable
    ? m(msg`${{ language: effective }} (${{ unavailable }})`)
    : preference === "auto" && resolved !== "auto"
      ? m(msg`Auto (${{ language: effective }})`)
      : effective;
  const languageOptions = [
    {
      value: "auto",
      label: preference === "auto" ? preferenceLabel : m(msg("Auto-detect")),
      menuLabel: m(msg({ context: "automatic language detection" })`Auto`),
    },
    ...(unavailable === null
      ? []
      : [{ value: preference, label: preferenceLabel, menuLabel: unavailable }]),
    ...options.languages
      .map((code) => ({ value: code, label: languageName(code) }))
      .toSorted((left, right) => left.label.localeCompare(right.label, locale)),
  ];
  const languageValue = preference;
  return DeviceRow(h, options.lock, {
    id: "speech-language",
    title: m(msg("Language")),
    description: options.description,
    control: SettingsSelect(h, {
      key: "speech-language",
      label: m(msg("Transcription language")),
      value: languageValue,
      options: languageOptions,
      onChange: options.onChange,
      width: "w-full max-w-64 sm:w-auto sm:min-w-40",
    }),
  });
}

/** The UI language, for language names; "system" follows the browser, as I18n does. */
const uiLocale = (client: ClientSettings) =>
  client.language === "system" && typeof navigator !== "undefined"
    ? navigator.language
    : client.language;

/** apps/web's supportsAppleSpeechLocale: Apple Speech has a locale for this language. */
const supportsAppleSpeechLocale = (available: ReadonlyArray<string>, locale: string) => {
  const language = locale.toLowerCase().split("-")[0];
  return available.some((candidate) => candidate.toLowerCase().split("-")[0] === language);
};

const AppleSpeechLanguageMessage = UiSchema.TaggedEnum({
  LoadedLocales: { locales: Schema.Array(Schema.String) },
  PickedLanguage: { speechLanguage: Schema.String },
});

class LoadAppleSpeechLocales extends Command.Service<LoadAppleSpeechLocales>()(
  "settings/voice/LoadAppleSpeechLocales",
  { success: AppleSpeechLanguageMessage },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.tryPromise({
        try: () => appleSpeechBridge?.supportedLocales() ?? Promise.resolve([]),
        catch: () => null,
      }).pipe(
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
        Effect.map((locales) => AppleSpeechLanguageMessage.LoadedLocales({ locales })),
      ),
    ),
  );
}

/** apps/web's Language row for Apple Speech: the Mac's installed speech locales. */
const AppleSpeechLanguageRow = Html.component({
  name: "AppleSpeechLanguageRow",
  props: Schema.Struct({ speechLanguage: Schema.String, lock: Schema.NullOr(Schema.String) }),
  model: Schema.Struct({ locales: Schema.Array(Schema.String) }),
  message: AppleSpeechLanguageMessage,
  reads: { i18n: I18n },
})
  .make({
    init: ($) => $.set({ locales: [] }).run(LoadAppleSpeechLocales.make({})),
    update: {
      LoadedLocales: ($, { locales }) => $.evolve({ locales }),
      PickedLanguage: ($, { speechLanguage }) =>
        $.run(UpdateClientSettings.make({ patch: { speechLanguage } })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const preference = h.props.speechLanguage;
      const languages =
        !model.locales.includes(preference) && supportsAppleSpeechLocale(model.locales, preference)
          ? [...model.locales, preference]
          : model.locales;
      return LanguageRow(h, m, h.reads.i18n.locale, preference, {
        languages,
        supportsLanguageDetection: true,
        description: m(
          msg("Automatic uses your Mac’s language. The first use of a language downloads it."),
        ),
        automaticLabel: m(msg({ context: "automatic language detection" })`Auto`),
        onChange: (speechLanguage) => AppleSpeechLanguageMessage.PickedLanguage({ speechLanguage }),
        lock: h.props.lock,
      });
    },
  })
  .pipe(
    Component.provide(LoadAppleSpeechLocales.layer),
    Component.provide(UpdateClientSettings.layer),
  );

/** The environment model's Language and Translate rows, before the filters as in apps/web. */
function ModelLanguageRows(h: CoreFormH, context: CoreFormContext, status: CoreSpeechStatus) {
  const { m, client } = context;
  return [
    LanguageRow(h, m, uiLocale(client), client.speechLanguage, {
      lock: devicePreferenceLock(context.props, m),
      onChange: (speechLanguage) => setClient({ speechLanguage }),
      languages: status.languages,
      supportsLanguageDetection: status.supportsLanguageDetection,
      description: status.supportsLanguageDetection
        ? m(msg`${{ model: status.model }} detects the language automatically.`)
        : m(msg`${{ model: status.model }} uses one fixed language.`),
    }),
    status.supportsTranslation
      ? DeviceRow(h, devicePreferenceLock(context.props, m), {
          id: "speech-translate-to-english",
          title: m(msg("Translate to English")),
          description: m(msg("Speak any language and get English text.")),
          control: Switch(h, {
            checked: client.speechTranslateToEnglish,
            label: m(msg("Translate to English")),
            onToggle: setClient({ speechTranslateToEnglish: !client.speechTranslateToEnglish }),
          }),
        })
      : null,
  ];
}

function VoiceSettingsView(h: CoreFormH, context: CoreFormContext) {
  const { m } = context;
  const { client, device, server, model, props } = context;
  // apps/web: what this device saves stays read-only while a project is selected.
  const lock = devicePreferenceLock(props, m);
  const order = microphoneOrder(client);
  const remembered = rememberMicrophones(order, model.microphones);
  const destination = device.voiceDestination;
  const cloudProvider = destination === "cloud" ? device.voiceCloudProvider : null;
  const cleanup = device.voiceCleanupEnabled;
  // apps/web's rows follow the destination's environment, whatever the settings scope.
  const speechEnvironmentId = context.speechEnvironmentId;
  const onEnvironment = speechEnvironmentId !== null;
  // The environment's speech catalog is still loading.
  const speechLoading = onEnvironment && context.speech === null && context.speechError === null;
  const speechStatus =
    context.speech !== null && context.speech.status.supported ? context.speech.status : null;
  const prompt = client.speechPostProcessingPrompt;
  const advancedOpen = model.open[VOICE_ADVANCED] === true;
  const [languageRow, translateRow] =
    onEnvironment && speechStatus !== null ? ModelLanguageRows(h, context, speechStatus) : [];
  return [
    Settings.Section(h, {
      id: "voice-transcription",
      title: m(msg("Transcription")),
      children: [
        withSearchFallbacks(
          h,
          VoiceDestinationRow(h, {
            key: "voice-transcription-destination",
            props: { device },
            onEmit: { ChangedDevice: ({ patch }) => setDevice(patch) },
          }),
          // None while the server config or the catalog is still loading: the search reveal
          // would land here and lose its target once the real row appears.
          server === null || speechLoading
            ? []
            : [
                !(speechStatus !== null || cloudProvider !== null || destination === "device") &&
                  "speech-language",
                !onEnvironment && "speech-models",
                !(onEnvironment && speechStatus?.supportsTranslation === true) &&
                  "speech-translate-to-english",
                !(onEnvironment && speechStatus !== null) && "speech-hardware",
                !(onEnvironment && speechStatus !== null) && "speech-streaming",
                !onEnvironment && "transcription-test",
              ],
        ),
        cloudProvider === "openrouter" && device.voiceEnvironmentId !== null
          ? Settings.Row(h, {
              title: m(msg({ context: "speech-to-text model setting" })`Model`),
              description: m(msg("The OpenRouter model that transcribes your dictation.")),
              controls: [
                h.div
                  .class("w-64 max-w-full", lock === null ? "" : "opacity-50")
                  .attr("inert", lock === null ? undefined : "")
                  .attr("title", lock ?? undefined)
                  .children(
                    OpenRouterDictationModel(h, {
                      key: `openrouter-dictation-model-${device.voiceEnvironmentId}`,
                      props: {
                        environmentId: device.voiceEnvironmentId,
                        model: device.voiceCloudModel ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
                      },
                      onEmit: {
                        PickedModel: ({ model: picked }) =>
                          device.voiceEnvironmentId === null
                            ? undefined
                            : setDevice(
                                cloudDestination("openrouter", device.voiceEnvironmentId, picked),
                              ),
                      },
                    }),
                  ),
              ],
            })
          : null,
        onEnvironment && context.speech === null && context.speechError === null
          ? Settings.Row(h, {
              title: m(msg("Language")),
              description: m(msg("Checking which languages the model supports…")),
              control: Skeleton(h, { shape: "card" }).class("h-8 w-40 sm:h-7"),
            })
          : null,
        speechEnvironmentId !== null
          ? VoiceModelBrowser(h, {
              key: `speech-summary-${speechEnvironmentId}`,
              props: {
                environmentId: speechEnvironmentId,
                part: "summary",
                language: client.speechLanguage,
                active: false,
              },
            })
          : null,
        destination === "device" && appleSpeechBridge
          ? AppleSpeechLanguageRow(h, { props: { speechLanguage: client.speechLanguage, lock } })
          : null,
        cloudProvider !== null
          ? LanguageRow(h, m, uiLocale(client), client.speechLanguage, {
              lock,
              onChange: (speechLanguage) => setClient({ speechLanguage }),
              ...cloudSpeechLanguages,
              description: m(msg("The provider detects your language automatically.")),
            })
          : null,
        languageRow ?? null,
        DeviceRow(h, lock, {
          id: "speech-dictionary",
          title: m(msg("Your dictionary")),
          description: m(msg("Names and terms to spell your way, saved on this device.")),
          children: [
            h.div.class("mt-3 pb-2").children(
              lockedBlock(
                h,
                lock,
                DictionaryEditor(h, m, model, {
                  draftId: "speech-dictionary",
                  label: m(msg("Dictionary")),
                  words: client.speechCustomWords,
                  change: (speechCustomWords) => ({ client: { speechCustomWords } }),
                }),
              ),
            ),
          ],
        }),
        withSearchFallbacks(
          h,
          DeviceRow(h, lock, {
            id: "speech-post-processing",
            title: m(msg("Clean up transcripts")),
            description: m(
              msg(
                "Off by default. Sends the transcript and nearby draft text, never audio, to the cleanup model.",
              ),
            ),
            control: Switch(h, {
              checked: cleanup,
              label: m(msg("Clean up transcripts")),
              onToggle: setDevice({ voiceCleanupEnabled: !cleanup }),
            }),
          }),
          [
            !cleanup && "speech-cleanup-instructions",
            !cleanup && "speech-post-processing-model",
            !cleanup && "speech-correction-word",
          ],
        ),
        Settings.Row(h, {
          id: "voice-raw-audio",
          title: m(msg("Raw audio")),
          description: m(
            msg("Attach a recording instead of transcribing it when the model supports audio."),
          ),
          control: Switch(h, {
            checked: device.voiceRawAudio === true,
            label: m(msg("Raw audio")),
            onToggle: setDevice({ voiceRawAudio: device.voiceRawAudio !== true }),
          }),
        }),
        // apps/web keeps the rest under Advanced; it stays mounted once opened, so a microphone
        // test keeps recording while it closes.
        Settings.AdvancedFold(h, {
          key: VOICE_ADVANCED,
          open: advancedOpen,
          onToggle: toggleFold(VOICE_ADVANCED),
          keepMounted: model.opened[VOICE_ADVANCED] === true,
          resolve: m,
          children: [
            AdvancedGroup(h, m(msg("Microphone")), "voice-input", [
              // Refreshing the list changes no preference, so it works in a project scope too.
              Settings.Row(h, {
                id: "voice-microphone",
                title: m(msg("Microphone")),
                description: m(
                  msg("Voice input uses the first connected microphone in this list."),
                ),
                control: Tooltip.Trigger(h, {
                  key: "refresh-microphones",
                  label: m(msg("Refresh microphones")),
                  render: (trigger) =>
                    Button(h, {
                      element: trigger(h.button),
                      variant: "outline",
                      size: "icon-sm",
                      onPress: CoreFormMessage.PressedRefreshMicrophones(),
                    })
                      .attr("aria-label", m(msg("Refresh microphones")))
                      .children(Icons.refreshCw(h, 13)),
                }),
                children: [
                  h.div
                    .class("mt-3 pb-2")
                    .children(
                      lockedBlock(
                        h,
                        lock,
                        MicrophoneList(h, m, remembered ?? order, model.microphones),
                      ),
                    ),
                ],
              }),
              (() => {
                const microphoneId = preferredMicrophoneId(remembered ?? order, model.microphones);
                return MicrophoneTest(h, {
                  key: `microphone-test-${microphoneId}`,
                  props: { microphoneId },
                  onEmit: { GrantedMicrophone: () => CoreFormMessage.PressedRefreshMicrophones() },
                });
              })(),
              DeviceRow(h, lock, {
                id: "dictation-shortcut-mode",
                title: m(msg("Dictation shortcut")),
                description: `${m(SHORTCUT_MODES[client.voiceShortcutMode].hint)}.`,
                control: SettingsSelect(h, {
                  key: "dictation-shortcut-mode",
                  value: client.voiceShortcutMode,
                  label: m(msg("Dictation shortcut mode")),
                  options: VoiceShortcutMode.literals.map((mode) => ({
                    value: mode,
                    label: m(SHORTCUT_MODES[mode].label),
                  })),
                  onChange: (value) =>
                    isVoiceShortcutMode(value)
                      ? setClient({ voiceShortcutMode: value })
                      : undefined,
                  width: "w-full sm:w-40",
                }),
              }),
            ]),
            AdvancedGroup(h, m(msg("Recognition")), undefined, [
              translateRow ?? null,
              DeviceRow(h, lock, {
                id: "speech-silence-filtering",
                title: m(msg("Silence filtering")),
                description:
                  destination === "device"
                    ? m(msg("Apple Speech handles silence itself."))
                    : cloudProvider === "openai"
                      ? m(msg("OpenAI handles silence itself."))
                      : m(msg("Skip silence and background noise before transcribing.")),
                control: Switch(h, {
                  checked: client.speechSilenceFiltering,
                  label: m(msg("Silence filtering")),
                  disabled: destination === "device" || cloudProvider === "openai",
                  onToggle: setClient({ speechSilenceFiltering: !client.speechSilenceFiltering }),
                }),
              }),
              DeviceRow(h, lock, {
                id: "remove-filler-words",
                title: m(msg("Remove filler words")),
                description:
                  destination === "device"
                    ? m(msg("Not available with Apple Speech."))
                    : m(msg("Drop “um” and “uh” from transcripts.")),
                control: Switch(h, {
                  checked: client.speechRemoveFillerWords,
                  label: m(msg("Remove filler words")),
                  disabled: destination === "device",
                  onToggle: setClient({ speechRemoveFillerWords: !client.speechRemoveFillerWords }),
                }),
              }),
              speechEnvironmentId !== null
                ? VoiceModelBrowser(h, {
                    key: `speech-engine-${speechEnvironmentId}`,
                    props: {
                      environmentId: speechEnvironmentId,
                      part: "engine",
                      language: client.speechLanguage,
                      active: advancedOpen,
                      lock,
                    },
                  })
                : null,
            ]),
            speechEnvironmentId !== null
              ? AdvancedGroup(h, m(msg("Models")), undefined, [
                  // apps/web's SpeechModelBrowser, failures as toasts.
                  VoiceModelBrowser(h, {
                    key: `speech-models-${speechEnvironmentId}`,
                    props: {
                      environmentId: speechEnvironmentId,
                      part: "models",
                      language: client.speechLanguage,
                      active: advancedOpen,
                    },
                  }),
                ])
              : null,
            server
              ? AdvancedGroup(h, m(msg("Dictionary")), "voice-dictionary", [
                  ProjectDictionaryRow(h, context, server),
                ])
              : null,
            cleanup
              ? AdvancedGroup(h, m(msg("Cleanup")), undefined, [
                  cleanup
                    ? DeviceRow(h, lock, {
                        // The model list above can push Cleanup off screen after the first
                        // scroll, so a search jump waits for it.
                        id: speechLoading ? undefined : "speech-cleanup-instructions",
                        title: m(msg("Instructions")),
                        description:
                          prompt.mode === "custom"
                            ? m(msg("Your own instructions for cleanup."))
                            : m(msg("Fix punctuation, numbers, lists, and spoken corrections.")),
                        control: SettingsSelect(h, {
                          key: "cleanup-instructions",
                          value: prompt.mode,
                          label: m(msg("Cleanup instructions")),
                          options: [
                            { value: "default", label: m(msg("Built-in")) },
                            { value: "custom", label: m(msg("Custom")) },
                          ],
                          onChange: (value) =>
                            value === "default" || value === "custom"
                              ? setClient({
                                  speechPostProcessingPrompt: {
                                    mode: value,
                                    customInstructions:
                                      value === "custom" && !prompt.customInstructions.trim()
                                        ? DEFAULT_SPEECH_POST_PROCESSING_PROMPT
                                        : prompt.customInstructions,
                                  },
                                })
                              : undefined,
                          width: "w-full sm:w-40",
                        }),
                        children:
                          prompt.mode === "custom"
                            ? [
                                h.div.class("mt-3 pb-2").children(
                                  Textarea(h, { size: "sm" })
                                    .attr("aria-label", m(msg("Custom cleanup instructions")))
                                    .attr("dir", "auto")
                                    .attr("maxlength", "10000")
                                    .attr("rows", "6")
                                    .value(prompt.customInstructions)
                                    .on("change", ({ value }) =>
                                      setClient({
                                        speechPostProcessingPrompt: {
                                          mode: "custom",
                                          customInstructions: value,
                                        },
                                      }),
                                    ),
                                ),
                              ]
                            : [],
                      })
                    : null,
                  cleanup
                    ? Settings.Row(h, {
                        id: "speech-post-processing-model",
                        title: m(msg("Cleanup model")),
                        badge:
                          server === null
                            ? null
                            : InheritanceBadge(
                                h,
                                m,
                                props,
                                server.settings,
                                "speechPostProcessingModelSelection",
                              ),
                        description: m(
                          msg(
                            "Model for transcript cleanup, such as a cheaper or faster one. When disabled, use the text generation model configured for this environment.",
                          ),
                        ),
                        control:
                          server === null
                            ? h.span.class("text-sm text-muted-foreground").children(
                                // Until the server's settings arrive or fail, it is loading.
                                model.serverError === null
                                  ? m(msg("Loading…"))
                                  : m(msg("Connect an environment first.")),
                              )
                            : CleanupModelControl(h, {
                                key: `cleanup-model-${server.environmentId}`,
                                props: {
                                  selection: server.settings.speechPostProcessingModelSelection,
                                  textGeneration: server.settings.textGenerationModelSelection,
                                },
                                onEmit: {
                                  ChangedSelection: ({ selection }) =>
                                    setServer({ speechPostProcessingModelSelection: selection }),
                                },
                              }),
                      })
                    : null,
                  cleanup
                    ? DeviceRow(h, lock, {
                        id: speechLoading ? undefined : "speech-correction-word",
                        title: m(msg("Correction cue")),
                        description: m(
                          msg("The phrase you say to fix a mistake, like “scratch that”."),
                        ),
                        control: Input(h, {
                          value:
                            model.drafts["speech-correction-word"] ?? client.speechCorrectionWord,
                          onUpdate: (value) =>
                            CoreFormMessage.UpdatedDraft({ id: "speech-correction-word", value }),
                          size: "sm",
                          width: "w-full sm:w-40",
                        })
                          .attr("type", "text")
                          .attr("maxlength", "50")
                          .attr(
                            "placeholder",
                            m(msg({ context: "example voice correction cue" })`sorry`),
                          )
                          .attr("aria-label", m(msg("Correction cue")))
                          .attr("dir", "auto")
                          .on("change", ({ value }) =>
                            value.trim() !== client.speechCorrectionWord
                              ? setClient({ speechCorrectionWord: value.trim() })
                              : undefined,
                          ),
                      })
                    : null,
                ])
              : null,
          ],
        }),
      ],
    }),
    ReadAloudSettingsSection(h, { key: "read-aloud", props: { lock } }),
  ];
}

const VOICE_ADVANCED = "voice-advanced";

/** apps/web's AdvancedGroup: a titled run of rows inside Advanced; `id` keeps an older anchor. */
const AdvancedGroup = <C extends View.Children<CoreFormMessage>>(
  h: CoreFormH,
  title: string,
  id: string | undefined,
  children: C,
) =>
  h.div
    .attr("id", id)
    .attr("role", "group")
    .attr("aria-label", title)
    .children(
      h.h3
        .class("px-3 pt-4 pb-1 text-xs font-semibold text-muted-foreground sm:px-4")
        .children(title),
      h.div
        .class("[&>*:not(:first-child)]:border-t [&>*:not(:first-child)]:border-border/50")
        .children(children),
    );

export const VoiceSettings = makeCoreSettingsForm({
  name: "VoiceSettings",
  // Settings search opens Advanced for the rows it holds.
  foldTargets: [
    [
      VOICE_ADVANCED,
      [
        "voice-input",
        "voice-microphone",
        "microphone-test",
        "dictation-shortcut-mode",
        "speech-translate-to-english",
        "speech-silence-filtering",
        "remove-filler-words",
        "speech-streaming",
        "speech-hardware",
        "speech-models",
        "transcription-test",
        "voice-dictionary",
        "speech-project-dictionary",
        "speech-cleanup-instructions",
        "speech-post-processing-model",
        "speech-correction-word",
      ],
    ],
  ],
  server: true,
  microphones: true,
  speech: true,
  view: VoiceSettingsView,
});
