import { Command, Component, Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { msg } from "gt-i18n";
import { appleSpeechBridge } from "../desktop/speech/appleSpeech.ts";
import type { MFunctionType } from "gt-i18n/types";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import { cloudSpeechDisclosure } from "@t3tools/shared/speechCopy";
import {
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechApiKey,
  CloudSpeechKeys,
  CloudSpeechModel,
  CloudSpeechModelId,
  CloudSpeechProvider,
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  ModelSelection,
  EnvironmentId,
  ProviderInstanceId,
  SpeechModelUnloadTimeout,
  VoiceShortcutMode,
  ClientServerSettingsPatch,
  type ClientSettings,
  type ClientSettingsPatch,
  type SpeechCustomWords,
  type VoiceMicrophoneEntry,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ArrowDown, ArrowUp, GripVertical, KeyRound, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import { Icons } from "../Icons.ts";
import {
  CoreDevicePreferencesPatch,
  type CoreMicrophone,
  type CoreServerState,
  type CoreSpeechCatalog,
  type CoreSpeechModel,
} from "./CoreSettingsDomain.ts";
import { DataModelPicker, DataModelOptionValue } from "./DataModelPicker.ts";
import { DataSelectComponent } from "./DataSelect.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import { scopeProjectLabel } from "./CoreScopeSentence.ts";
import { projectScopeMembers } from "./DataProjectScope.ts";
import {
  CoreFormMessage,
  makeCoreSettingsForm,
  setClient,
  setDevice,
  setServer,
  toggleFold,
  type CoreFormContext,
  type CoreFormH,
} from "./CoreSettingsForm.ts";
import { SettingsRow, CoreSelect } from "./CoreSettingsUi.ts";
import {
  Alert,
  Badge,
  Button,
  Combobox,
  Dialog,
  Input,
  Label,
  LucideIcon,
  Settings,
  Skeleton,
  Switch,
  Textarea,
  inputClass,
  Tooltip,
} from "../../ui/index.ts";
import { MicrophoneTest } from "./CoreMicrophoneTest.ts";

// apps/web's CloudVoiceConfiguration: consent to send audio to a cloud provider through an
// environment, with the provider's API key (and OpenRouter's model) saved there. Secret-provider
// references are not offered here; a pasted key is.

const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const isCloudSpeechProvider = Schema.is(CloudSpeechProvider);

const FocusKeyField = Mount.make("FocusKeyField", { args: {} }, (node: HTMLInputElement) =>
  Effect.sync(() => node.focus()).pipe(Effect.as(Component.noop)),
);

const CloudVoiceDialogProps = Schema.Struct({
  provider: CloudSpeechProvider,
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  /** This device already sends its audio to `provider` through this environment. */
  active: Schema.Boolean,
  currentModel: Schema.NullOr(Schema.String),
});

const CloudVoiceDialogMessage = UiSchema.TaggedEnum({
  CompletedLoadCloudKeys: { keys: CloudSpeechKeys },
  FailedLoadCloudKeys: {},
  PressedRetryCloudKeys: {},
  CompletedLoadCloudModels: { models: Schema.Array(CloudSpeechModel) },
  FailedLoadCloudModels: {},
  PressedRetryCloudModels: {},
  UpdatedKeyDraft: { value: Schema.String },
  RequestedOpenModels: {},
  RequestedCloseModels: {},
  UpdatedModelQuery: { value: Schema.String },
  PickedCloudModel: { model: Schema.NullOr(Schema.String) },
  PressedSubmitCloud: {},
  PressedUseSavedKey: {},
  PressedRemoveKey: {},
  PressedConfirmRemoveKey: {},
  PressedCancelCloud: {},
  SucceededSaveCloud: {},
  FailedSaveCloud: {},
});

const CloudVoiceDialogEvents = UiSchema.TaggedEnum({ Closed: {} });

/** The device preferences that send audio to `provider` through `environmentId`. */
const cloudDestination = (
  provider: CloudSpeechProvider,
  environmentId: EnvironmentId,
  model: string,
): CoreDevicePreferencesPatch => ({
  voiceDestination: "cloud",
  voiceEnvironmentId: environmentId,
  voiceCloudProvider: provider,
  voiceCloudModel: provider === "openrouter" && isModelId(model) ? model : null,
});

class LoadCloudKeys extends Command.Service<LoadCloudKeys>()("t3/settingsCore/LoadCloudKeys", {
  args: {},
  success: CloudVoiceDialogMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        api.cloudSpeechKeys.pipe(
          Effect.match({
            onSuccess: (keys) => CloudVoiceDialogMessage.CompletedLoadCloudKeys({ keys }),
            onFailure: () => CloudVoiceDialogMessage.FailedLoadCloudKeys(),
          }),
        );
    }),
  );
}

class LoadCloudModels extends Command.Service<LoadCloudModels>()(
  "t3/settingsCore/LoadCloudModels",
  { args: {}, success: CloudVoiceDialogMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        api.cloudSpeechModels.pipe(
          Effect.match({
            onSuccess: (models) => CloudVoiceDialogMessage.CompletedLoadCloudModels({ models }),
            onFailure: () => CloudVoiceDialogMessage.FailedLoadCloudModels(),
          }),
        );
    }),
  );
}

/** Saves or removes the key, then, when `enable` is given, points this device at the provider. */
class SaveCloudVoice extends Command.Service<SaveCloudVoice>()("t3/settingsCore/SaveCloudVoice", {
  args: {
    provider: CloudSpeechProvider,
    key: Schema.optional(Schema.NullOr(Schema.String)),
    enable: Schema.NullOr(CoreDevicePreferencesPatch),
  },
  success: CloudVoiceDialogMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ provider, key, enable }) =>
        Effect.gen(function* () {
          if (key !== undefined) yield* api.setCloudSpeechKey(provider, key);
          if (enable !== null) yield* api.updateDevicePreferences(enable);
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
    models: Schema.NullOr(Schema.Array(CloudSpeechModel)),
    modelsFailed: Schema.Boolean,
    draft: Schema.String,
    model: Schema.String,
    modelQuery: Schema.String,
    modelsOpen: Schema.Boolean,
    remove: Schema.Boolean,
    busy: Schema.Boolean,
    failed: Schema.Boolean,
  }),
  message: CloudVoiceDialogMessage,
  events: CloudVoiceDialogEvents,
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: ($) => {
      const step = $.set({
        keys: null,
        keysFailed: false,
        models: null,
        modelsFailed: false,
        draft: "",
        model: $.props.active ? ($.props.currentModel ?? "") : "",
        modelQuery: "",
        modelsOpen: false,
        remove: false,
        busy: false,
        failed: false,
      }).run(LoadCloudKeys.make({}));
      return $.props.provider === "openrouter" ? step.run(LoadCloudModels.make({})) : step;
    },
    update: {
      CompletedLoadCloudKeys: ($, { keys }) => $.evolve({ keys, keysFailed: false }),
      FailedLoadCloudKeys: ($) => $.evolve({ keysFailed: true }),
      PressedRetryCloudKeys: ($) => $.evolve({ keysFailed: false }).run(LoadCloudKeys.make({})),
      CompletedLoadCloudModels: ($, { models }) => {
        const picked = models.find((entry) => entry.id === $.model.model);
        return $.evolve({ models, modelsFailed: false, modelQuery: picked?.name ?? "" });
      },
      FailedLoadCloudModels: ($) => $.evolve({ modelsFailed: true }),
      PressedRetryCloudModels: ($) =>
        $.evolve({ modelsFailed: false }).run(LoadCloudModels.make({})),
      UpdatedKeyDraft: ($, { value }) => $.evolve({ draft: value, failed: false }),
      RequestedOpenModels: ($) => $.evolve({ modelsOpen: true }),
      RequestedCloseModels: ($) => $.evolve({ modelsOpen: false }),
      UpdatedModelQuery: ($, { value }) => $.evolve({ modelQuery: value }),
      PickedCloudModel: ($, { model }) =>
        $.evolve({
          model: model ?? "",
          modelQuery: $.model.models?.find((entry) => entry.id === model)?.name ?? "",
          modelsOpen: false,
        }),
      PressedSubmitCloud: ($) => {
        const state = cloudDialogState($.props, $.model);
        if (!state.canSubmit || $.model.busy) return $.model;
        const { provider, environmentId, active } = $.props;
        const grantChanges = !active || state.modelChanged;
        const enable = grantChanges
          ? cloudDestination(provider, environmentId, $.model.model)
          : null;
        if (state.credential !== undefined && (!state.routed || state.keyChanged)) {
          return $.evolve({ busy: true, failed: false }).run(
            SaveCloudVoice.make({ provider, key: state.credential, enable }),
          );
        }
        // A model-only change never writes to the environment.
        return enable === null
          ? $.emit(CloudVoiceDialogEvents.Closed())
          : $.evolve({ busy: true }).run(SaveCloudVoice.make({ provider, enable }));
      },
      PressedUseSavedKey: ($) =>
        $.evolve({ busy: true }).run(
          SaveCloudVoice.make({
            provider: $.props.provider,
            enable: cloudDestination($.props.provider, $.props.environmentId, $.model.model),
          }),
        ),
      PressedRemoveKey: ($) => $.evolve({ remove: true }),
      PressedConfirmRemoveKey: ($) =>
        $.evolve({ busy: true, failed: false }).run(
          SaveCloudVoice.make({ provider: $.props.provider, key: null, enable: null }),
        ),
      PressedCancelCloud: ($) => ($.model.busy ? $.model : $.emit(CloudVoiceDialogEvents.Closed())),
      SucceededSaveCloud: ($) => $.evolve({ busy: false }).emit(CloudVoiceDialogEvents.Closed()),
      FailedSaveCloud: ($) => $.evolve({ busy: false, failed: true }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
      const { provider, environmentLabel: environment, active } = h.props;
      const name = CLOUD_SPEECH_LABELS[provider];
      const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
      const state = cloudDialogState(h.props, model);
      const { routed, saved } = state;
      const askAdmin = h.p.children(
        m(msg("Ask an administrator on {environment} to add an API key.", { environment })),
      );
      const keyInput = Input(h, {
        value: model.draft,
        disabled: model.busy,
        onUpdate: (value) => CloudVoiceDialogMessage.UpdatedKeyDraft({ value }),
      })
        .attr("id", "voice-cloud-key")
        .attr("type", "password")
        .attr("name", "key")
        .attr("autocomplete", "off")
        .attr("spellcheck", "false")
        .attr("maxlength", "4096")
        .attr("aria-label", m(msg("{company} API key", { company })))
        .attr(
          "placeholder",
          saved === true
            ? m(msg("Stored secret, enter a new value to replace"))
            : m(msg("Enter API key")),
        )
        .on("keydown", ({ key }) =>
          key === "Enter" ? CloudVoiceDialogMessage.PressedSubmitCloud() : undefined,
        );
      const keyField = [
        Label(h)
          .attr("for", "voice-cloud-key")
          .children(routed && saved ? m(msg("Replace API key")) : m(msg("API key"))),
        // apps/web's autoFocus: the field mounts once the saved-key check answers.
        routed ? keyInput : keyInput.onMount(FocusKeyField({})),
        h.p.class("text-sm text-muted-foreground").children(
          model.draft.trim() && state.credential === undefined
            ? m(msg("Enter an API key, not a URL or secret reference."))
            : active && !routed
              ? m(msg("Updating the key keeps dictation enabled."))
              : routed && saved
                ? m(msg("Leave blank to keep the saved key."))
                : m(
                    msg("Anyone with dictation access to {environment} can bill this key.", {
                      environment,
                    }),
                  ),
        ),
      ];
      const query = model.modelQuery.trim().toLowerCase();
      const picked = model.models?.find((entry) => entry.id === model.model);
      const listed = (model.models ?? []).filter(
        (entry) =>
          query === "" ||
          entry.name === model.modelQuery ||
          entry.name.toLowerCase().includes(query) ||
          entry.id.toLowerCase().includes(query),
      );
      const delisted =
        active &&
        h.props.currentModel !== null &&
        model.models !== null &&
        !model.models.some((entry) => entry.id === h.props.currentModel);
      const modelPicker =
        model.models === null
          ? model.modelsFailed
            ? Button(h, {
                size: "sm",
                variant: "outline",
                onPress: CloudVoiceDialogMessage.PressedRetryCloudModels(),
              }).children(m(msg("Retry loading models")))
            : h.p
                .attr("role", "status")
                .class("text-sm text-muted-foreground")
                .children(m(msg("Loading transcription models…")))
          : h.div.class("grid gap-1").children(
              Combobox.Root(h, {
                key: "voice-cloud-model",
                props: {
                  open: model.modelsOpen,
                  inputValue: model.modelQuery,
                  items: model.models.map((entry) => ({ value: entry.id, label: entry.name })),
                  filteredItems: listed.map((entry) => ({ value: entry.id, label: entry.name })),
                  value: model.model || null,
                  autoHighlight: true,
                  disabled: model.busy,
                },
                onEmit: Combobox.events(h, {
                  onOpen: () => CloudVoiceDialogMessage.RequestedOpenModels(),
                  onClose: () => CloudVoiceDialogMessage.RequestedCloseModels(),
                  onPick: (value) => CloudVoiceDialogMessage.PickedCloudModel({ model: value }),
                  onInputValue: (value) => CloudVoiceDialogMessage.UpdatedModelQuery({ value }),
                }),
                view: (combobox) =>
                  h.div.class("contents").children(
                    Combobox.Input(h, combobox, {
                      label: m(msg("OpenRouter model")),
                      placeholder: m(msg("Search transcription models")),
                      size: "sm",
                      resolve: m,
                    }),
                    Combobox.Content(h, combobox, {
                      empty: m(msg("No transcription model matches.")),
                      resolve: m,
                      children: combobox.items.map(({ value, label }) =>
                        combobox
                          .item({
                            element: h.div.class(
                              "flex min-h-8 cursor-pointer select-none items-center rounded-sm px-2 py-1 text-sm text-foreground outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-selected:bg-foreground/[0.08]",
                            ),
                            value,
                          })
                          .children(
                            h.span
                              .class("flex min-w-0 flex-col")
                              .children(
                                h.span.class("truncate").children(label),
                                h.span
                                  .class("truncate text-xs text-muted-foreground")
                                  .children(value),
                              ),
                          ),
                      ),
                    }),
                  ),
              }),
              delisted
                ? h.p
                    .attr("role", "alert")
                    .class("text-sm text-destructive")
                    .children(
                      m(
                        msg(
                          "OpenRouter no longer lists {current}. Dictation stays off until you choose another model.",
                          { current: h.props.currentModel ?? "" },
                        ),
                      ),
                    )
                : picked
                  ? h.p.class("truncate text-xs text-muted-foreground").children(picked.id)
                  : null,
            );
      const body =
        model.keysFailed && saved === undefined
          ? Button(h, {
              size: "sm",
              variant: "outline",
              onPress: CloudVoiceDialogMessage.PressedRetryCloudKeys(),
            }).children(m(msg("Retry loading API key")))
          : routed && model.keys !== null && saved === undefined
            ? h.p.children(
                m(msg("Update {environment} to use OpenRouter dictation.", { environment })),
              )
            : saved === undefined
              ? h.p.attr("role", "status").children(m(msg("Checking for an API key…")))
              : routed
                ? h.div
                    .class("grid gap-3")
                    .children(
                      h.div
                        .class("grid gap-2")
                        .children(Label(h).children(m(msg("Model"))), modelPicker),
                      state.editingKey
                        ? h.div.class("grid gap-2").children(keyField)
                        : !saved
                          ? askAdmin
                          : h.p
                              .class("text-sm text-muted-foreground")
                              .children(
                                m(
                                  msg(
                                    "Uses the API key saved on {environment}. This choice applies only to this device.",
                                    { environment },
                                  ),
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
      const primary = model.remove
        ? Button(h, {
            size: "sm",
            variant: "destructive",
            disabled: model.busy,
            onPress: CloudVoiceDialogMessage.PressedConfirmRemoveKey(),
          }).children(m(msg("Remove key")))
        : routed
          ? saved !== undefined
            ? Button(h, {
                size: "sm",
                disabled: model.busy || !state.canSubmit,
                onPress: CloudVoiceDialogMessage.PressedSubmitCloud(),
              }).children(active ? m(msg("Save", { $context: "verb" })) : m(msg("Save and enable")))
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
                }).children(m(msg("Use {name}", { name })))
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
                    ? m(msg("Remove the {company} key?", { company }))
                    : active
                      ? routed
                        ? m(msg("Manage OpenRouter dictation"))
                        : m(msg("Manage {company} key", { company }))
                      : m(msg("Use {name} for dictation?", { name })),
                ),
                Dialog.Description(h, dialog).children(
                  model.remove
                    ? m(
                        msg(
                          "Everyone using {name} for dictation on {environment} will lose access.",
                          { name, environment },
                        ),
                      )
                    : active && !routed
                      ? m(
                          msg(
                            "Anyone with dictation access to {environment} can use this API key.",
                            { environment },
                          ),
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
                saved && (active || routed) && !model.remove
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
    Component.provide(LoadCloudModels.layer),
    Component.provide(SaveCloudVoice.layer),
  );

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
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: ($) => $.set({ models: null }).run(LoadCleanupModels.make({})),
    update: {
      SucceededLoadModels: ($, { models }) => $.evolve({ models }),
      FailedLoadModels: ($) => $.evolve({ models: [] }),
      ToggledDedicated: ($) => {
        const text = $.props.textGeneration;
        return $.emit(
          CleanupModelEvents.ChangedSelection({
            selection:
              $.props.selection === null
                ? selectionWith(text.instanceId, text.model, text.options)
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
                    msg("{model} {option}", {
                      model: m(msg("Cleanup model")),
                      option: m(msg("Options", { $context: "heading for model options" })),
                    }),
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
  readonly models: ReadonlyArray<CloudSpeechModel> | null;
  readonly draft: string;
  readonly model: string;
};

function cloudDialogState(props: typeof CloudVoiceDialogProps.Type, model: CloudDialogModel) {
  const routed = props.provider === "openrouter";
  const saved = model.keys === null ? undefined : model.keys[props.provider];
  const trimmed = model.draft.trim();
  const credential = isApiKey(trimmed) ? trimmed : undefined;
  const keyChanged = credential !== undefined;
  const modelChosen =
    isModelId(model.model) && (model.models?.some((entry) => entry.id === model.model) ?? false);
  const keyReady = trimmed ? credential !== undefined : saved === true;
  const modelChanged = model.model !== (props.active ? (props.currentModel ?? "") : "");
  return {
    routed,
    saved,
    credential,
    keyChanged,
    modelChanged,
    // Fixed providers edit the key only when nothing is saved or the device already uses them.
    editingKey: saved !== undefined && (routed || props.active || !saved),
    canSubmit: routed
      ? modelChosen && keyReady && (!props.active || modelChanged || keyChanged)
      : credential !== undefined,
  };
}

// Port of apps/web/src/components/settings/VoiceSettingsPanel.tsx for what a browser can set:
// microphone order, dictation shortcut, where audio goes, filtering, the dictionary and cleanup.

const SHORTCUT_MODES: Record<VoiceShortcutMode, { label: string; hint: string }> = {
  auto: {
    label: msg("Auto", { $context: "dictation shortcut mode" }),
    hint: msg("Tap to toggle, hold to talk"),
  },
  hold: {
    label: msg("Hold", { $context: "dictation shortcut mode: record while the key is held" }),
    hint: msg("Record while held"),
  },
  toggle: {
    label: msg("Toggle", { $context: "dictation shortcut mode: tap to start and stop" }),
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
  m: MFunctionType,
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
                .attr("aria-label", m(msg("Move {name} up", { name })))
                .children(LucideIcon(h, ArrowUp)),
              Button(h, {
                variant: "ghost-muted",
                size: "icon-xs",
                disabled: index === order.length - 1,
                onPress: move(1),
              })
                .attr("aria-label", m(msg("Move {name} down", { name })))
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
                    .attr("aria-label", m(msg("Forget {name}", { name })))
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
  return SettingsRow(h, {
    m,
    id: "speech-project-dictionary",
    title: projectScoped ? m(msg("Project dictionary")) : m(msg("Shared dictionary")),
    badge: InheritanceBadge(h, m, props, server.settings, "speechProjectCustomWords"),
    description: projectScoped
      ? m(msg("Used by everyone who dictates in {label}.", { label: label ?? "" }))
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
  m: MFunctionType,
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
        Textarea(h)
          .attr("rows", "1")
          .attr("maxlength", "5100")
          .attr("disabled", disabled ? "" : undefined)
          .attr("placeholder", m(msg("Add words, separated by commas")))
          .attr("aria-label", m(msg("Add a word or phrase to the {label}", { label })))
          .class("field-sizing-content max-h-64 min-h-0 max-sm:min-h-0")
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
          .attr("aria-label", `${label} entries`)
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
                  h.span.class("font-medium").children(term),
                  aliases.length > 0
                    ? h.span.class("text-muted-foreground").children(`← ${aliases.join(", ")}`)
                    : null,
                  aliasTerm === term
                    ? h.input
                        .attr("type", "text")
                        .attr("autofocus", "")
                        .attr("maxlength", "50")
                        .attr("aria-label", m(msg("Alias for {term}", { term })))
                        .attr("placeholder", m(msg("Misspelling")))
                        .class(inputClass(), "ms-auto w-32")
                        .value(aliasValue)
                        .on("input", ({ value }) =>
                          CoreFormMessage.UpdatedDraft({ id: aliasValueId, value }),
                        )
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
                        .attr("aria-label", m(msg("Add an alias for {term}", { term })))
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
                    .attr("aria-label", m(msg("Remove {term}", { term })))
                    .children(Icons.x(h, 16)),
                ),
            ),
          )
      : null,
  ];
}

const UNLOAD_LABELS: Record<SpeechModelUnloadTimeout, string> = {
  never: msg("Never"),
  immediately: msg("Right after each transcription"),
  min_2: msg("After 2 minutes"),
  min_5: msg("After 5 minutes"),
  min_10: msg("After 10 minutes"),
  min_15: msg("After 15 minutes"),
  hour_1: msg("After 1 hour"),
};

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

function SpeechModelRow(h: CoreFormH, m: MFunctionType, model: CoreSpeechModel, busy: boolean) {
  const action =
    model.state === "installed"
      ? model.active
        ? null
        : Button(h, {
            variant: "outline",
            size: "xs",
            disabled: busy,
            onPress: CoreFormMessage.PressedSpeechAction({
              action: { _tag: "Select", modelId: model.id },
            }),
          })
            .attr("aria-label", m(msg("Use {name}", { name: model.name })))
            .children(m(msg("Use")))
      : model.state === "downloadable"
        ? Button(h, {
            variant: "outline",
            size: "xs",
            disabled: busy,
            onPress: CoreFormMessage.PressedSpeechAction({
              action: { _tag: "Download", modelId: model.id },
            }),
          })
            .attr("aria-label", m(msg("Download {name}", { name: model.name })))
            .children(m(msg("Download")))
        : Button(h, {
            variant: "outline",
            size: "xs",
            onPress: CoreFormMessage.PressedSpeechAction({
              action: { _tag: "Cancel", modelId: model.id },
            }),
          })
            .attr("aria-label", m(msg("Cancel downloading {name}", { name: model.name })))
            .children(m(msg("Cancel")));
  return h.li
    .key(model.id)
    .class("flex items-start gap-3 px-3 py-2.5")
    .children(
      h.div
        .class("min-w-0 flex-1 space-y-0.5")
        .children(
          h.div
            .class("flex flex-wrap items-center gap-1.5")
            .children(
              h.span.class("text-sm font-medium text-foreground").children(model.name),
              model.active
                ? Badge(h, { variant: "success", size: "sm" }).children(m(msg("In use")))
                : null,
              model.recommended
                ? Badge(h, { variant: "info", size: "sm" }).children(m(msg("Recommended")))
                : null,
              model.state === "downloading" || model.state === "verifying"
                ? Badge(h, { variant: "warning", size: "sm" }).children(
                    model.state === "verifying" ? m(msg("Verifying")) : m(msg("Downloading")),
                  )
                : null,
            ),
          h.p.class("text-xs text-muted-foreground").children(model.description),
          h.p
            .class("text-[11px] text-muted-foreground")
            .children(
              `${formatBytes(model.size)} · ${
                model.languages.length === 1
                  ? languageName(model.languages[0]!)
                  : `${model.languages.length} languages`
              }`,
            ),
        ),
      h.div.class("flex shrink-0 items-center gap-1").children(
        action,
        model.state === "installed" && !model.active
          ? Button(h, {
              variant: "ghost-destructive",
              size: "icon-xs",
              disabled: busy,
              onPress: CoreFormMessage.PressedSpeechAction({
                action: { _tag: "Remove", modelId: model.id },
              }),
            })
              .attr("aria-label", m(msg("Remove {name}", { name: model.name })))
              .children(Icons.trash(h, 12))
          : null,
      ),
    );
}

/** The language picker, for an environment model or a cloud provider's language list. */
function LanguageRow(
  h: CoreFormH,
  m: MFunctionType,
  client: ClientSettings,
  options: {
    readonly languages: ReadonlyArray<string>;
    readonly supportsLanguageDetection: boolean;
    readonly description: string;
  },
) {
  // apps/web's SpeechLanguageSelect: the trigger names what transcription will actually use.
  const preference = client.speechLanguage;
  const resolved = effectiveSpeechLanguage(options, preference);
  const effective = resolved === "auto" ? m(msg("Auto-detect")) : languageName(resolved);
  const unavailable =
    preference !== "auto" && preference !== resolved
      ? m(msg("{language} unavailable", { language: languageName(preference) }))
      : null;
  const preferenceLabel = unavailable
    ? m(msg("{language} ({unavailable})", { language: effective, unavailable }))
    : preference === "auto" && resolved !== "auto"
      ? m(msg("Auto ({language})", { language: effective }))
      : effective;
  const languageOptions = [
    {
      value: "auto",
      label: preference === "auto" ? preferenceLabel : m(msg("Auto-detect")),
      menuLabel: m(msg("Auto", { $context: "automatic language detection" })),
    },
    ...(unavailable === null
      ? []
      : [{ value: preference, label: preferenceLabel, menuLabel: unavailable }]),
    ...options.languages
      .map((code) => ({ value: code, label: languageName(code) }))
      .toSorted((left, right) => left.label.localeCompare(right.label)),
  ];
  const languageValue = preference;
  return languageOptions.length === 0
    ? null
    : SettingsRow(h, {
        m,
        id: "speech-language",
        title: m(msg("Language")),
        description: options.description,
        control: CoreSelect(h, {
          label: m(msg("Transcription language")),
          value: languageValue,
          options: languageOptions,
          onChange: (value) => setClient({ speechLanguage: value }),
          width: "w-full max-w-64 sm:w-auto sm:min-w-40",
        }),
      });
}

function SpeechRows(h: CoreFormH, context: CoreFormContext, catalog: CoreSpeechCatalog) {
  const { m } = context;
  const { client, model } = context;
  const status = catalog.status;
  if (!status.supported) {
    return [
      SettingsRow(h, {
        m,
        id: "speech-models",
        description: status.reason ?? m(msg("This environment can't transcribe audio.")),
      }),
    ];
  }
  const accelerationOptions = [
    { value: "auto", label: m(msg("Automatic")) },
    { value: "cpu", label: m(msg("CPU only")) },
    ...status.gpuDevices.map((device) => ({ value: device.id, label: device.name })),
  ];
  return [
    LanguageRow(h, m, client, {
      languages: status.languages,
      supportsLanguageDetection: status.supportsLanguageDetection,
      description: status.supportsLanguageDetection
        ? m(msg("{model} detects the language automatically.", { model: status.model }))
        : m(msg("{model} uses one fixed language.", { model: status.model })),
    }),
    status.supportsTranslation
      ? SettingsRow(h, {
          m,
          title: m(msg("Translate to English")),
          description: m(msg("Speak any language and get English text.")),
          control: Switch(h, {
            checked: client.speechTranslateToEnglish,
            label: m(msg("Translate to English")),
            onToggle: setClient({ speechTranslateToEnglish: !client.speechTranslateToEnglish }),
          }),
        })
      : null,
    SettingsRow(h, {
      m,
      id: "speech-models",
      description: m(msg("Models run on this environment. Download one, then choose it.")),
      control: Tooltip.Trigger(h, {
        key: "refresh-speech",
        label: m(msg("Refresh transcription models")),
        render: (trigger) =>
          Button(h, {
            element: trigger(h.button),
            variant: "outline",
            size: "icon-sm",
            disabled: model.speechBusy,
            onPress: CoreFormMessage.PressedRefreshSpeech(),
          })
            .attr("aria-label", m(msg("Refresh transcription models")))
            .children(Icons.refreshCw(h, 13)),
      }),
      children: [
        h.ul
          .attr("aria-label", m(msg("Transcription models")))
          .class("mt-3 mb-2 divide-y divide-border rounded-lg border border-border")
          .children(catalog.models.map((entry) => SpeechModelRow(h, m, entry, model.speechBusy))),
      ],
    }),
    Settings.AdvancedFold(h, {
      open: model.open["speech-advanced"] === true,
      onToggle: toggleFold("speech-advanced"),
      children: [
        status.supportsStreaming
          ? SettingsRow(h, {
              m,
              id: "speech-streaming",
              description: m(msg("Show words while you speak instead of after you stop.")),
              control: Switch(h, {
                checked: client.speechStreaming,
                label: m(msg("Streaming transcription")),
                onToggle: setClient({ speechStreaming: !client.speechStreaming }),
              }),
            })
          : null,
        SettingsRow(h, {
          m,
          id: "speech-hardware",
          title: m(msg("Hardware")),
          description: m(
            msg("Where this environment runs the model, and when it frees its memory."),
          ),
          control: h.div.class("flex w-full flex-col gap-2 sm:w-auto sm:flex-row").children(
            CoreSelect(h, {
              label: m(msg("Transcription hardware")),
              value: accelerationOptions.some((option) => option.value === status.acceleration)
                ? status.acceleration
                : "auto",
              options: accelerationOptions,
              disabled: model.speechBusy,
              onChange: (acceleration) =>
                CoreFormMessage.PressedSpeechAction({
                  action: { _tag: "Acceleration", acceleration },
                }),
              width: "w-full sm:w-36",
            }),
            CoreSelect(h, {
              label: m(msg("Unload model")),
              value: status.modelUnloadTimeout,
              options: SpeechModelUnloadTimeout.literals.map((timeout) => ({
                value: timeout,
                label: m(UNLOAD_LABELS[timeout]),
              })),
              disabled: model.speechBusy,
              onChange: (timeout) =>
                CoreFormMessage.PressedSpeechAction({
                  action: { _tag: "UnloadTimeout", timeout },
                }),
              width: "min-w-0 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:max-w-72",
            }),
          ),
        }),
      ],
    }),
  ];
}

function VoiceSettingsView(h: CoreFormH, context: CoreFormContext) {
  const { m } = context;
  const { client, device, server, model, props } = context;
  const order = microphoneOrder(client);
  const remembered = rememberMicrophones(order, model.microphones);
  const destination = device.voiceDestination;
  const cloudProvider = destination === "cloud" ? device.voiceCloudProvider : null;
  const chosenHere = server !== null && device.voiceEnvironmentId === server.environmentId;
  const destinationValue =
    destination === "environment"
      ? `environment:${device.voiceEnvironmentId ?? ""}`
      : cloudProvider !== null
        ? `cloud:${cloudProvider}`
        : destination === "off"
          ? "off"
          : destination === "device" && appleSpeechBridge
            ? "device"
            : "other";
  const environmentLabel = server?.environmentLabel ?? m(msg("This environment"));
  const cloudChoices =
    server?.cloudVoiceTranscription === true
      ? CloudSpeechProvider.literals.map((provider) => ({
          value: `cloud:${provider}`,
          label: m(
            msg("{name} via {environment}", {
              name: CLOUD_SPEECH_LABELS[provider],
              environment: environmentLabel,
            }),
          ),
          menuLabel: CLOUD_SPEECH_LABELS[provider],
          group: m(msg("Cloud via {environment}", { environment: environmentLabel })),
        }))
      : [];
  const destinationOptions = [
    { value: "off", label: m(msg("Off")) },
    // apps/web's Apple Speech choice: dictation on this Mac, in the desktop app only.
    ...(appleSpeechBridge ? [{ value: "device", label: m(msg("Apple Speech")) }] : []),
    ...(server
      ? [
          {
            value: `environment:${server.environmentId}`,
            label: environmentLabel,
            group: m(msg("On an environment")),
          },
        ]
      : []),
    ...cloudChoices,
    ...((destination === "environment" || cloudProvider !== null) && !chosenHere
      ? [{ value: destinationValue, label: m(msg("Chosen environment (unavailable)")) }]
      : []),
    ...(destinationValue === "other"
      ? [
          {
            value: "other",
            label:
              destination === "device" ? m(msg("Apple Speech")) : m(msg("Cloud transcription")),
          },
        ]
      : []),
  ];
  const pendingCloud = model.drafts["voice-cloud"] ?? "";
  const manageLabel =
    cloudProvider === "openrouter" ? m(msg("Manage OpenRouter")) : m(msg("Manage key"));
  const unsupported =
    destination === "environment" &&
    server !== null &&
    device.voiceEnvironmentId === server.environmentId &&
    !server.voiceTranscription;
  const cleanup = device.voiceCleanupEnabled;
  const prompt = client.speechPostProcessingPrompt;
  return [
    Settings.Section(h, {
      id: "voice-input",
      title: m(msg("Input")),
      children: [
        SettingsRow(h, {
          m,
          id: "voice-microphone",
          title: m(msg("Microphone")),
          description: m(msg("Voice input uses the first connected microphone in this list.")),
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
              .children(MicrophoneList(h, m, remembered ?? order, model.microphones)),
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
        SettingsRow(h, {
          m,
          id: "dictation-shortcut-mode",
          title: m(msg("Dictation shortcut")),
          description: `${m(SHORTCUT_MODES[client.voiceShortcutMode].hint)}.`,
          control: CoreSelect(h, {
            value: client.voiceShortcutMode,
            label: m(msg("Dictation shortcut mode")),
            options: VoiceShortcutMode.literals.map((mode) => ({
              value: mode,
              label: m(SHORTCUT_MODES[mode].label),
            })),
            onChange: (value) =>
              isVoiceShortcutMode(value) ? setClient({ voiceShortcutMode: value }) : undefined,
            width: "w-full sm:w-40",
          }),
        }),
      ],
    }),
    Settings.Section(h, {
      id: "voice-transcription",
      title: m(msg("Transcription")),
      children: [
        SettingsRow(h, {
          m,
          id: "voice-transcription-destination",
          title: m(msg("Transcribe with")),
          description: unsupported
            ? m(
                msg("{label} can’t transcribe audio locally. Choose another destination.", {
                  label: environmentLabel,
                }),
              )
            : destinationValue === "other"
              ? m(msg("Chosen in the T3 Code app. Pick Off or an environment to change it here."))
              : m(msg("Where your speech is turned into text.")),
          control: h.div
            .class("flex w-full min-w-0 items-center gap-1.5 @min-[32rem]/settings-row:w-auto")
            .children(
              DataSelectComponent(h, {
                key: "voice-transcription-destination",
                props: {
                  label: m(msg("Transcribe with")),
                  value: destinationValue,
                  choices: destinationOptions,
                  iconSet: "voice-destination",
                  width:
                    "min-w-0 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:max-w-72",
                },
                onEmit: {
                  Picked: ({ value }) => {
                    if (value === "off") {
                      return setDevice({ voiceDestination: "off", voiceEnvironmentId: null });
                    }
                    if (value === "device") {
                      return setDevice({ voiceDestination: "device", voiceEnvironmentId: null });
                    }
                    if (value.startsWith("environment:") && server) {
                      return setDevice({
                        voiceDestination: "environment",
                        voiceEnvironmentId: server.environmentId,
                      });
                    }
                    // A cloud provider needs consent (and maybe a key) before audio goes there.
                    const provider = value.slice("cloud:".length);
                    return value.startsWith("cloud:") && value !== destinationValue
                      ? CoreFormMessage.UpdatedDraft({ id: "voice-cloud", value: provider })
                      : undefined;
                  },
                },
              }),
              cloudProvider !== null && chosenHere
                ? Tooltip.Trigger(h, {
                    key: "manage-cloud-key",
                    label: manageLabel,
                    render: (trigger) =>
                      Button(h, {
                        element: trigger(h.button),
                        variant: "ghost",
                        size: "icon-sm",
                        onPress: CoreFormMessage.UpdatedDraft({
                          id: "voice-cloud",
                          value: cloudProvider,
                        }),
                      })
                        .attr("aria-label", manageLabel)
                        .children(LucideIcon(h, KeyRound, { size: 16 })),
                  })
                : null,
            ),
        }),
        server !== null && isCloudSpeechProvider(pendingCloud)
          ? CloudVoiceDialog(h, {
              key: `voice-cloud-${pendingCloud}`,
              props: {
                provider: pendingCloud,
                environmentId: server.environmentId,
                environmentLabel,
                active: cloudProvider === pendingCloud && chosenHere,
                currentModel:
                  cloudProvider === "openrouter" && pendingCloud === "openrouter"
                    ? device.voiceCloudModel
                    : null,
              },
              onEmit: {
                Closed: () => CoreFormMessage.UpdatedDraft({ id: "voice-cloud", value: "" }),
              },
            })
          : null,
        cloudProvider !== null
          ? LanguageRow(h, m, client, {
              ...cloudSpeechLanguages,
              description: m(msg("The provider detects your language automatically.")),
            })
          : null,
        SettingsRow(h, {
          m,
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
        SettingsRow(h, {
          m,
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
        ...(destination === "environment" && device.voiceEnvironmentId === server?.environmentId
          ? model.speech
            ? SpeechRows(h, context, model.speech)
            : model.speechError
              ? [
                  SettingsRow(h, {
                    m,
                    id: "speech-models",
                    description: Alert(h, { variant: "error", size: "sm" }).children(
                      model.speechError,
                    ),
                    control: Button(h, {
                      variant: "outline",
                      size: "sm",
                      onPress: CoreFormMessage.PressedRefreshSpeech(),
                    }).children(m(msg("Try again"))),
                  }),
                ]
              : [
                  SettingsRow(h, {
                    m,
                    title: m(msg("Language")),
                    description: m(msg("Checking which languages the model supports…")),
                    control: Skeleton(h, { shape: "card" }).class("h-8 w-40 sm:h-7"),
                  }),
                  SettingsRow(h, {
                    m,
                    id: "speech-models",
                    description: m(msg("Checking which models this environment has…")),
                  }),
                ]
          : []),
        model.speech && model.speechError
          ? h.div
              .class("px-3 pb-3 sm:px-4")
              .children(Alert(h, { variant: "error", size: "sm" }).children(model.speechError))
          : null,
      ],
    }),
    Settings.Section(h, {
      id: "voice-dictionary",
      title: m(msg("Dictionary")),
      children: [
        SettingsRow(h, {
          m,
          id: "speech-dictionary",
          title: m(msg("Your dictionary")),
          description: m(msg("Names and terms to spell your way, saved on this device.")),
          children: [
            h.div.class("mt-3 pb-2").children(
              DictionaryEditor(h, m, model, {
                draftId: "speech-dictionary",
                label: m(msg("Dictionary")),
                words: client.speechCustomWords,
                change: (speechCustomWords) => ({ client: { speechCustomWords } }),
              }),
            ),
          ],
        }),
        server ? ProjectDictionaryRow(h, context, server) : null,
      ],
    }),
    Settings.Section(h, {
      id: "speech-post-processing",
      title: m(msg("Cleanup")),
      children: [
        SettingsRow(h, {
          m,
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
        cleanup
          ? SettingsRow(h, {
              m,
              title: m(msg("Instructions")),
              description:
                prompt.mode === "custom"
                  ? m(msg("Your own instructions for cleanup."))
                  : m(msg("Fix punctuation, numbers, lists, and spoken corrections.")),
              control: CoreSelect(h, {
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
          ? SettingsRow(h, {
              m,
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
                  ? h.span
                      .class("text-sm text-muted-foreground")
                      .children(m(msg("Connect an environment first.")))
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
          ? SettingsRow(h, {
              m,
              id: "speech-correction-word",
              title: m(msg("Correction cue")),
              description: m(msg("The phrase you say to fix a mistake, like “scratch that”.")),
              control: h.input
                .attr("type", "text")
                .attr("maxlength", "50")
                .attr("placeholder", m(msg("sorry")))
                .attr("aria-label", m(msg("Correction cue")))
                .class(inputClass({ size: "sm" }), "w-full sm:w-40")
                .value(model.drafts["speech-correction-word"] ?? client.speechCorrectionWord)
                .on("input", ({ value }) =>
                  CoreFormMessage.UpdatedDraft({ id: "speech-correction-word", value }),
                )
                .on("change", ({ value }) =>
                  value.trim() !== client.speechCorrectionWord
                    ? setClient({ speechCorrectionWord: value.trim() })
                    : undefined,
                ),
            })
          : null,
      ],
    }),
  ];
}

export const VoiceSettings = makeCoreSettingsForm({
  name: "VoiceSettings",
  server: true,
  microphones: true,
  speech: true,
  view: VoiceSettingsView,
});
