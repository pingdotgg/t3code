import { Command, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  ClientServerSettingsPatch,
  EnvironmentId,
  globalIdleCompaction,
  ProjectId,
  ProviderInstanceId,
  UsageLimitSourceId,
  type IdleCompactionMode,
  type ServerSettings,
  TextGeneratorConfig,
} from "@t3tools/contracts";
import {
  getBackgroundActivityBaseProfile,
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import { Check, Info, Server } from "lucide";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import { mFallback, msg, plural, part } from "gt-i18n";
import { asText, messagesFor } from "../../i18n/messages.ts";
import type { M as Messages } from "gt-i18n";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import { I18n } from "../../i18n/I18n.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { Icons } from "../Icons.ts";
import type { AgentsEnvironment } from "../../domain/settings/AgentsModel.ts";
import { providerDefinition } from "./AgentsProviderLogic.ts";
import { AgentsAcpSessionsTag } from "../../queries/settings/GetAcpSessions.ts";
import { GetAcpSessions } from "../../queries/settings/GetAcpSessions.ts";
import { GetAgentsProviderSettings } from "../../queries/settings/GetAgentsProviderSettings.ts";
import { GetTextGeneratorModels } from "../../queries/settings/GetTextGeneratorModels.ts";
import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { formatAccessTimestamp, AgentsBanner } from "./AgentsSettingsUi.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import {
  Badge,
  Button,
  Dialog,
  LucideIcon,
  NumberField,
  Settings,
  Switch,
  Field,
  Input,
  RadioGroup,
} from "../../ui/index.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";
import * as Effect from "effect/Effect";

type Patch = Parameters<typeof SaveServerSettings.make>[0]["patch"];

const saveWith =
  <M>(map: (error: string | null) => M) =>
  (patch: Patch) =>
    SaveServerSettings.make({ patch }).pipe(agentsResult(map));

const settingsOf = (
  result: AsyncResult.AsyncResult<
    { readonly settings: ServerSettings },
    SettingsAgentsApi.SettingsAgentsError
  >,
) => (AsyncResult.isSuccess(result) ? result.value.settings : null);

const UsageSourceDraft = Schema.Struct({
  kind: Schema.Literals(["cliproxy", "http"]),
  url: Schema.String,
  label: Schema.String,
  /** `Redacted`, so the Router never writes this section's state into history. */
  key: Schema.Redacted(Schema.String),
});
type UsageSourceDraft = typeof UsageSourceDraft.Type;

class SaveServerSettings extends Command.Service<SaveServerSettings>()(
  "settings/AgentsProviderSections/SaveServerSettings",
  {
    args: { patch: ClientServerSettingsPatch },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => api.saveServerSettings(patch).pipe(Effect.asVoid);
    }),
  );
}

/** Lists a generator's models with unsaved settings, which proves the endpoint and key first. */
class CheckTextGenerator extends Command.Service<CheckTextGenerator>()(
  "settings/AgentsProviderSections/CheckTextGenerator",
  {
    args: { id: ProviderInstanceId, config: Schema.Redacted(TextGeneratorConfig) },
    success: Schema.Number,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ id, config }) =>
        api
          .listTextGeneratorModels({ id, refresh: false, config: Redacted.value(config) })
          .pipe(Effect.map((models) => models.length));
    }),
  );
}

class RunAcpSessionAction extends Command.Service<RunAcpSessionAction>()(
  "settings/AgentsProviderSections/RunAcpSessionAction",
  {
    args: {
      action: Schema.Literals(["import", "delete"]),
      instanceId: ProviderInstanceId,
      projectId: ProjectId,
      sessionId: Schema.String,
      title: Schema.NullOr(Schema.String),
    },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsAcpSessionsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ action, instanceId, projectId, sessionId, title }) =>
        (action === "import"
          ? api.importAcpSession({ instanceId, projectId, sessionId, title })
          : api.deleteAcpSession({ instanceId, projectId, sessionId })
        ).pipe(Effect.asVoid);
    }),
  );
}

const UsageSourcesMessage = UiSchema.TaggedEnum({
  PressedAddSource: { kind: Schema.Literals(["cliproxy", "http"]) },
  ChangedDraftUrl: { value: Schema.String },
  ChangedDraftLabel: { value: Schema.String },
  ChangedDraftKey: { value: Schema.Redacted(Schema.String) },
  PressedCancelDraft: {},
  PressedSaveDraft: {},
  ToggledSource: { id: UsageLimitSourceId, enabled: Schema.Boolean },
  PressedRemove: { id: UsageLimitSourceId },
  PressedCancelRemove: {},
  PressedConfirmRemove: {},
  CompletedSave: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});
type UsageMsg = typeof UsageSourcesMessage.Type;

/** apps/web's sourceIdFromUrl: settings merge by id, so a new hub never replaces another. */
function usageSourceId(
  url: string,
  sources: ServerSettings["usageLimitSources"],
  kind: "http" | "cliproxy",
): UsageLimitSourceId {
  const saved = Record.toEntries(sources).find(
    ([, source]) => source.kind === kind && source.url === url,
  );
  if (saved) return saved[0];
  const host = url.replace(/^[a-z]+:\/\//i, "").split("/")[0] ?? url;
  const slug = host
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = `${kind}-${slug || "source"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) id = `${base}-${suffix}`;
  // A new source's id is minted here, from its URL.
  return UsageLimitSourceId.make(id);
}

/** apps/web's AddUsageLimitSourceDialog check: an HTTP source needs a credential-free http(s) URL. */
function canSaveUsageDraft(draft: UsageSourceDraft): boolean {
  const url = draft.url.trim();
  if (draft.kind === "cliproxy") return url.length > 0 && Redacted.value(draft.key).trim() !== "";
  const endpoint = URL.parse(url);
  return (
    endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password
  );
}

const CLI_PROXY_NAME = "CLI Proxy";
const saveUsage = saveWith((error) => UsageSourcesMessage.CompletedSave({ error }));

export const UsageSourcesSettings = Html.component({
  name: "UsageSourcesSettings",
  props: Schema.Struct({ environmentId: Schema.NullOr(EnvironmentId) }),
  model: Schema.Struct({
    draft: Schema.NullOr(UsageSourceDraft),
    removing: Schema.NullOr(UsageLimitSourceId),
    error: Schema.NullOr(Schema.String),
  }),
  message: UsageSourcesMessage,
  reads: { i18n: I18n },
  queries: {
    settings: {
      query: GetAgentsProviderSettings,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    environment: {
      query: GetAgentsEnvironment,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
}).make({
  init: () => ({ draft: null, removing: null, error: null }),
  update: {
    PressedAddSource: ($, { kind }) =>
      $.evolve({ draft: { kind, url: "", label: "", key: Redacted.make("") } }),
    ChangedDraftUrl: ($, { value }) =>
      $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, url: value }) }),
    ChangedDraftLabel: ($, { value }) =>
      $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, label: value }) }),
    ChangedDraftKey: ($, { value }) =>
      $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, key: value }) }),
    PressedCancelDraft: ($) => $.evolve({ draft: null }),
    PressedSaveDraft: ($) => {
      const draft = $.model.draft;
      const settings = settingsOf($.queries.settings);
      if (draft === null || settings === null || !canSaveUsageDraft(draft)) return $.model;
      const url = draft.url.trim();
      const id = usageSourceId(url, settings.usageLimitSources, draft.kind);
      return $.evolve({ draft: null, error: null }).run(
        saveUsage({
          usageLimitSources: {
            [id]: {
              kind: draft.kind,
              url,
              ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
              managementKey: Redacted.value(draft.key).trim(),
              enabled: true,
            },
          },
        }),
      );
    },
    ToggledSource: ($, { id, enabled }) => {
      const source = settingsOf($.queries.settings)?.usageLimitSources[id];
      return source
        ? $.run(
            saveUsage({
              usageLimitSources: { [id]: { ...source, enabled } },
            }),
          )
        : $.model;
    },
    PressedRemove: ($, { id }) => $.evolve({ removing: id }),
    PressedCancelRemove: ($) => $.evolve({ removing: null }),
    PressedConfirmRemove: ($) =>
      $.model.removing === null
        ? $.model
        : $.evolve({ removing: null }).run(
            saveUsage({
              usageLimitSources: { [$.model.removing]: null },
            }),
          ),
    CompletedSave: ($, { error }) => $.evolve({ error }),
    DismissedError: ($) => $.evolve({ error: null }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const settings = settingsOf(h.queries.settings);
    const environmentLabel = AsyncResult.isSuccess(h.queries.environment)
      ? h.queries.environment.value.environmentLabel
      : "";
    const entries = Record.toEntries(settings?.usageLimitSources ?? {});
    return h.div.class("space-y-2").children(
      Settings.Section(h, {
        id: "usage-providers",
        title: m(msg("Usage providers")),
        headerAction: [
          Button(h, {
            variant: "outline",
            size: "xs",
            onPress: UsageSourcesMessage.PressedAddSource({ kind: "cliproxy" }),
          }).children(Icons.plus(h, 12), m(msg("Add hub"))),
          Button(h, {
            variant: "outline",
            size: "xs",
            onPress: UsageSourcesMessage.PressedAddSource({ kind: "http" }),
          }).children(Icons.plus(h, 12), m(msg("Add HTTP source"))),
        ],
        children: [
          entries.length === 0
            ? Settings.Row(h, { title: m(msg("No usage sources configured.")) })
            : null,
          ...entries.map(([id, source]) => {
            const kindLabel = source.kind === "http" ? m(msg("HTTP quota source")) : CLI_PROXY_NAME;
            const label = source.label?.trim() || source.url;
            return h.div.key(id).children(
              Settings.Row(h, {
                title: label,
                description: `${source.enabled ? kindLabel : m(msg`${{ name: kindLabel }} · Disabled`)}${label !== source.url ? ` · ${source.url}` : ""}`,
                control:
                  model.removing === id
                    ? [
                        h.span
                          .class("text-xs text-muted-foreground")
                          .children(m(msg`Remove ${{ label }}?`)),
                        Button(h, {
                          variant: "ghost-muted",
                          size: "compact",
                          onPress: UsageSourcesMessage.PressedCancelRemove(),
                        }).children(m(msg("Cancel"))),
                        Button(h, {
                          variant: "destructive-outline",
                          size: "compact",
                          onPress: UsageSourcesMessage.PressedConfirmRemove(),
                        }).children(m(msg("Remove"))),
                      ]
                    : [
                        Switch(h, {
                          checked: source.enabled,
                          label: m(msg`Enable ${{ name: label }}`),
                          onToggle: UsageSourcesMessage.ToggledSource({
                            id,
                            enabled: !source.enabled,
                          }),
                        }),
                        Button(h, {
                          variant: "ghost-muted",
                          size: "compact",
                          onPress: UsageSourcesMessage.PressedRemove({ id }),
                        })
                          .attr("aria-label", m(msg`Remove ${{ label }}`))
                          .children(m(msg("Remove"))),
                      ],
              }),
            );
          }),
        ],
      }),
      model.draft === null ? null : UsageSourceDialog(h, m, model.draft, environmentLabel),
      model.error === null
        ? null
        : AgentsBanner(h, {
            tone: "error",
            text: model.error,
            onDismiss: UsageSourcesMessage.DismissedError(),
          }),
    );
  },
});

/** apps/web's AddUsageLimitSourceDialog. */
const UsageSourceDialog = (
  h: Html.H<UsageMsg>,
  m: Messages,
  draft: UsageSourceDraft,
  environmentLabel: string,
) => {
  const http = draft.kind === "http";
  return Dialog.Root(h, {
    key: `usage-source-${draft.kind}`,
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => UsageSourcesMessage.PressedCancelDraft() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              http ? m(msg("Add an HTTP quota source")) : m(msg("Add a CLIProxyAPI hub")),
            ),
            Dialog.Description(h, dialog).children(
              http
                ? m(msg`Read quotas from an endpoint on ${{ environment: environmentLabel }}.`)
                : m(
                    msg`Show the quota of every Codex, Claude, and Grok account the hub pools, next to the providers on ${{ environment: environmentLabel }}. The key stays on that server.`,
                  ),
            ),
          ),
          Dialog.Panel(h).children(
            h.form
              .class("grid gap-4")
              .on("submit", () => UsageSourcesMessage.PressedSaveDraft(), { preventDefault: true })
              .children(
                DialogField(h, {
                  label: http ? m(msg("Endpoint URL")) : m(msg("Hub URL")),
                  value: draft.url,
                  placeholder: "https://hub.example.ts.net:8318",
                  autofocus: true,
                  onInput: (value) => UsageSourcesMessage.ChangedDraftUrl({ value }),
                }),
                DialogField(h, {
                  label: http ? m(msg("Bearer token (optional)")) : m(msg("Management key")),
                  value: Redacted.value(draft.key),
                  placeholder: m(msg("Not set")),
                  type: "password",
                  onInput: (value) =>
                    UsageSourcesMessage.ChangedDraftKey({ value: Redacted.make(value) }),
                }),
                DialogField(h, {
                  label: m(msg("Label (optional)")),
                  value: draft.label,
                  placeholder: m(msg("Defaults to the hub's host name")),
                  onInput: (value) => UsageSourcesMessage.ChangedDraftLabel({ value }),
                }),
                h.button.attr("type", "submit").attr("hidden", ""),
              ),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: "outline",
              onPress: UsageSourcesMessage.PressedCancelDraft(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              disabled: !canSaveUsageDraft(draft),
              onPress: UsageSourcesMessage.PressedSaveDraft(),
            }).children(http ? m(msg("Add source")) : m(msg("Add hub"))),
          ),
        ],
      }),
  });
};

/** A labelled dialog input, as apps/web's `Label` + `Input` pair; the kit Field links them. */
const DialogField = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: string;
    readonly placeholder: string;
    readonly onInput: (value: string) => M;
    readonly type?: "text" | "password" | "url" | undefined;
    readonly autofocus?: boolean | undefined;
    readonly disabled?: boolean | undefined;
  },
) =>
  Field.Root(h, {
    key: options.label,
    props: { disabled: options.disabled === true },
    view: (field) =>
      Field.Item(h, field).children(
        Field.Label(h, field).children(options.label),
        Input(h, {
          element: field.control(h.input),
          value: options.value,
          disabled: options.disabled === true,
          onUpdate: options.onInput,
        })
          .attr("type", options.type ?? "text")
          .attr("placeholder", options.placeholder)
          .attr("autocomplete", "off")
          .attr("spellcheck", "false")
          .attr("autofocus", options.autofocus === true ? "" : undefined),
      ),
  });

const TEXT_GENERATOR_PRESETS = [
  { id: "openai", label: "OpenAI", kind: "openaiCompatible", baseUrl: "https://api.openai.com/v1" },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "openaiCompatible",
    baseUrl: "https://openrouter.ai/api/v1",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
  },
  { id: "custom", label: msg("Custom (OpenAI-compatible)"), kind: "openaiCompatible", baseUrl: "" },
] as const;

function textGeneratorName(config: TextGeneratorConfig, resolve: Messages = mFallback): string {
  if (config.label) return config.label;
  const preset = TEXT_GENERATOR_PRESETS.find(
    (candidate) => candidate.baseUrl === config.baseUrl && candidate.kind === config.kind,
  );
  if (preset) return resolve(preset.label);
  return config.baseUrl.replace(/^[a-z]+:\/\//i, "").split("/")[0] ?? config.baseUrl;
}

const GeneratorDraft = Schema.Struct({
  editingId: Schema.NullOr(ProviderInstanceId),
  preset: Schema.String,
  baseUrl: Schema.String,
  label: Schema.String,
  apiKey: Schema.String,
  step: Schema.Number,
  checking: Schema.Boolean,
  checkError: Schema.NullOr(Schema.String),
  /** Fixed once saved, so editing the form again after Back updates the same generator. */
  savedId: Schema.NullOr(ProviderInstanceId),
  modelCount: Schema.Number,
});
type GeneratorDraft = typeof GeneratorDraft.Type;

const TASKS = [
  { key: "textGenerationModelSelection", label: msg("Thread titles and other generated text") },
  {
    key: "sourceControlWriterModelSelection",
    label: msg("Commit messages, pull requests, and branch names"),
  },
  { key: "speechPostProcessingModelSelection", label: msg("Voice transcript cleanup") },
] as const;

const GENERATOR_STEPS = [msg({ context: "wizard step" })`Connect`, msg("Use it")] as const;

const TextGeneratorsMessage = UiSchema.TaggedEnum({
  PressedAdd: {},
  PressedEdit: { id: ProviderInstanceId },
  ChangedPreset: { preset: Schema.String },
  ChangedDraftField: {
    field: Schema.Literals(["baseUrl", "label"]),
    value: Schema.String,
  },
  ChangedDraftApiKey: { value: Schema.Redacted(Schema.String) },
  ChangedWizardStep: { step: Schema.Number },
  PressedCancelDraft: {},
  PressedConnect: {},
  CompletedCheck: {
    id: ProviderInstanceId,
    config: Schema.Redacted(TextGeneratorConfig),
    modelCount: Schema.Number,
    error: Schema.NullOr(Schema.String),
  },
  ToggledGenerator: { id: ProviderInstanceId, enabled: Schema.Boolean },
  PressedRemove: { id: ProviderInstanceId },
  PressedCancelRemove: {},
  PressedConfirmRemove: {},
  PressedShowModels: { id: ProviderInstanceId },
  ChangedTaskModel: { task: Schema.String, value: Schema.String },
  CompletedSave: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});
type GeneratorMsg = typeof TextGeneratorsMessage.Type;
const saveGenerators = saveWith((error) => TextGeneratorsMessage.CompletedSave({ error }));
const decodeTextGenerator = Schema.decodeUnknownOption(TextGeneratorConfig);

/** apps/web's textGeneratorBrand, as the driver a ProviderIcon draws. */
function textGeneratorBrand(config: Pick<TextGeneratorConfig, "kind" | "baseUrl">): string {
  if (config.kind === "anthropic") return "anthropic";
  const host = URL.parse(config.baseUrl)?.hostname ?? "";
  if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) return "openrouter";
  if (host === "api.openai.com") return "openai";
  return "openaiCompatible";
}

const brandIcon = <M>(h: Html.H<M>, brand: string, displayName: string) =>
  ProviderIcon(h, {
    driver: brand === "anthropic" ? "claudeAgent" : brand,
    displayName,
    size: 20,
  });

function nextGeneratorId(base: string, settings: ServerSettings, environment: AgentsEnvironment) {
  const taken = new Set<string>([
    ...Object.keys(settings.providerInstances),
    ...Object.keys(settings.textGenerators),
    ...environment.providers.map((provider) => provider.instanceId),
  ]);
  let id = base;
  for (let suffix = 2; taken.has(id); suffix += 1) id = `${base}-${suffix}`;
  // A new generator's id is minted here, from its preset.
  return ProviderInstanceId.make(id);
}

/** The draft's config, or null while it can't be checked; apps/web's TextGeneratorWizard rules. */
function draftConfig(draft: GeneratorDraft, existing: TextGeneratorConfig | undefined) {
  const preset =
    TEXT_GENERATOR_PRESETS.find((candidate) => candidate.id === draft.preset) ??
    TEXT_GENERATOR_PRESETS[0];
  // A saved literal key arrives redacted; sending the marker back keeps it.
  const storedKey = typeof existing?.apiKey === "string" ? existing.apiKey : "";
  const apiKey = draft.apiKey.trim() || storedKey;
  const keyRequired = existing === undefined && preset.id !== "custom";
  if (keyRequired && apiKey === "") return null;
  const decoded = decodeTextGenerator({
    kind: existing?.kind ?? preset.kind,
    ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
    baseUrl: draft.baseUrl.trim(),
    apiKey:
      typeof existing?.apiKey === "object" && draft.apiKey.trim() === "" ? existing.apiKey : apiKey,
    enabled: existing?.enabled ?? true,
  });
  return Option.getOrNull(decoded);
}

/** "instanceId model" pairs a text task can use, from providers and listed generator models. */
function taskOptions(
  environment: AgentsEnvironment | null,
  settings: ServerSettings,
  generatorModels: ReadonlyArray<{
    readonly id: ProviderInstanceId;
    readonly models: ReadonlyArray<{ id: string; name: string }>;
  }>,
  resolve: Messages,
) {
  const providerOptions = (environment?.providers ?? [])
    .filter((provider) => provider.enabled)
    .flatMap((provider) =>
      provider.models.map((model) => ({
        value: `${provider.instanceId} ${model.slug}`,
        label: `${provider.displayName ?? providerDefinition(provider.driver)?.label ?? provider.driver} · ${model.name}`,
      })),
    );
  const generatorOptions = generatorModels.flatMap(({ id, models }) => {
    const config = settings.textGenerators[id];
    return config
      ? models.map((model) => ({
          value: `${id} ${model.id}`,
          label: `${textGeneratorName(config, resolve)} · ${model.name}`,
        }))
      : [];
  });
  return [...providerOptions, ...generatorOptions];
}

const newDraft = (
  fields: Pick<GeneratorDraft, "editingId" | "preset" | "baseUrl" | "label">,
): GeneratorDraft => ({
  ...fields,
  apiKey: "",
  step: 0,
  checking: false,
  checkError: null,
  savedId: fields.editingId,
  modelCount: 0,
});

export const TextGeneratorsModel = Schema.Struct({
  draft: Schema.NullOr(GeneratorDraft),
  removing: Schema.NullOr(ProviderInstanceId),
  showingModels: Schema.NullOr(ProviderInstanceId),
  error: Schema.NullOr(Schema.String),
});
type TextGeneratorsModel = typeof TextGeneratorsModel.Type;

/**
 * The typed key stays a plain string so Back still restores `savedId`; it is cleared here so it
 * never reaches history.state. `checking` would wait on a request that isn't running.
 */
export const restoreTextGenerators = (model: TextGeneratorsModel): TextGeneratorsModel => ({
  ...model,
  draft: model.draft === null ? null : { ...model.draft, apiKey: "", checking: false },
});

export const TextGeneratorsSettings = Html.component({
  name: "TextGeneratorsSettings",
  props: Schema.Struct({ environmentId: Schema.NullOr(EnvironmentId) }),
  model: TextGeneratorsModel,
  message: TextGeneratorsMessage,
  reads: { i18n: I18n },
  queries: {
    settings: {
      query: GetAgentsProviderSettings,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    environment: {
      query: GetAgentsEnvironment,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    models: {
      queryMany: GetTextGeneratorModels,
      args: ({ props, queries }) =>
        Record.keys(settingsOf(queries.settings)?.textGenerators ?? {}).map((id) => ({
          environmentId: props.environmentId,
          id,
        })),
    },
  },
  restore: restoreTextGenerators,
}).make({
  init: () => ({ draft: null, removing: null, showingModels: null, error: null }),
  update: {
    PressedAdd: ($) =>
      $.evolve({
        draft: newDraft({
          editingId: null,
          preset: "openai",
          baseUrl: TEXT_GENERATOR_PRESETS[0].baseUrl,
          label: "",
        }),
      }),
    PressedEdit: ($, { id }) => {
      const config = settingsOf($.queries.settings)?.textGenerators[id];
      if (!config) return $.model;
      const preset =
        TEXT_GENERATOR_PRESETS.find(
          (candidate) => candidate.baseUrl === config.baseUrl && candidate.kind === config.kind,
        )?.id ?? "custom";
      return $.evolve({
        draft: newDraft({
          editingId: id,
          preset,
          baseUrl: config.baseUrl,
          label: config.label ?? "",
        }),
      });
    },
    ChangedPreset: ($, { preset }) => {
      const found = TEXT_GENERATOR_PRESETS.find((candidate) => candidate.id === preset);
      return $.evolve({
        draft: (draft) =>
          draft === null || !found || draft.checking
            ? draft
            : { ...draft, preset, baseUrl: found.baseUrl, checkError: null },
      });
    },
    ChangedDraftField: ($, { field, value }) =>
      $.evolve({
        draft: (draft) =>
          draft === null || draft.checking
            ? draft
            : { ...draft, [field]: value, ...(field === "label" ? {} : { checkError: null }) },
      }),
    ChangedDraftApiKey: ($, { value }) =>
      $.evolve({
        draft: (draft) =>
          draft === null || draft.checking
            ? draft
            : { ...draft, apiKey: Redacted.value(value), checkError: null },
      }),
    ChangedWizardStep: ($, { step }) =>
      $.evolve({
        draft: (draft) =>
          draft === null || step > draft.step || draft.checking ? draft : { ...draft, step },
      }),
    PressedCancelDraft: ($) => $.evolve({ draft: null }),
    PressedConnect: ($) => {
      const draft = $.model.draft;
      const settings = settingsOf($.queries.settings);
      const environment = AsyncResult.isSuccess($.queries.environment)
        ? $.queries.environment.value
        : null;
      if (draft === null || draft.checking || settings === null || environment === null)
        return $.model;
      const existing =
        draft.editingId === null ? undefined : settings.textGenerators[draft.editingId];
      const plain = draftConfig(draft, existing);
      if (plain === null) return $.model;
      const config = Redacted.make(plain);
      const id = draft.savedId ?? nextGeneratorId(draft.preset, settings, environment);
      return $.evolve({ draft: { ...draft, checking: true, checkError: null } }).run(
        CheckTextGenerator.make({ id, config }).pipe(
          Command.match({
            onSuccess: (modelCount) =>
              TextGeneratorsMessage.CompletedCheck({ id, config, modelCount, error: null }),
            onFailure: (error) =>
              TextGeneratorsMessage.CompletedCheck({
                id,
                config,
                modelCount: 0,
                error: SettingsAgentsApi.settingsAgentsErrorText(error),
              }),
          }),
        ),
      );
    },
    CompletedCheck: ($, { id, config, modelCount, error }) => {
      const draft = $.model.draft;
      if (draft === null) return $.model;
      if (error !== null)
        return $.evolve({ draft: { ...draft, checking: false, checkError: error } });
      return $.evolve({
        draft: { ...draft, checking: false, savedId: id, modelCount, step: 1 },
      }).run(saveGenerators({ textGenerators: { [id]: Redacted.value(config) } }));
    },
    ToggledGenerator: ($, { id, enabled }) => {
      const config = settingsOf($.queries.settings)?.textGenerators[id];
      return config
        ? $.run(
            saveGenerators({
              textGenerators: { [id]: { ...config, enabled } },
            }),
          )
        : $.model;
    },
    PressedRemove: ($, { id }) => $.evolve({ removing: id }),
    PressedCancelRemove: ($) => $.evolve({ removing: null }),
    PressedConfirmRemove: ($) =>
      $.model.removing === null
        ? $.model
        : $.evolve({ removing: null }).run(
            saveGenerators({
              textGenerators: { [$.model.removing]: null },
            }),
          ),
    PressedShowModels: ($, { id }) =>
      $.evolve({ showingModels: (current) => (current === id ? null : id) }),
    ChangedTaskModel: ($, { task, value }) => {
      const [instanceId, ...rest] = value.split(" ");
      const selection =
        value === "" || instanceId === undefined
          ? null
          : // The picker's value is a plain "instanceId model" string.
            { instanceId: ProviderInstanceId.make(instanceId), model: rest.join(" ") };
      if (task === "textGenerationModelSelection" && selection === null) return $.model;
      return $.run(saveGenerators({ [task]: selection } as Patch));
    },
    CompletedSave: ($, { error }) => $.evolve({ error }),
    DismissedError: ($) => $.evolve({ error: null }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const settings = settingsOf(h.queries.settings);
    if (settings === null) return h.div;
    const environment = AsyncResult.isSuccess(h.queries.environment)
      ? h.queries.environment.value
      : null;
    const generatorIds = Record.keys(settings.textGenerators);
    const generatorModels = generatorIds.flatMap((id, index) => {
      const result = h.queries.models[index]?.result;
      return result && AsyncResult.isSuccess(result) ? [{ id, models: result.value }] : [];
    });
    const options = taskOptions(environment, settings, generatorModels, m);
    const taskPicker = (task: (typeof TASKS)[number]) => {
      const own = settings[task.key];
      const selection = own ?? settings.textGenerationModelSelection;
      const value = selection ? `${selection.instanceId} ${selection.model}` : "";
      const known = options.some((option) => option.value === value);
      const follows = task.key !== "textGenerationModelSelection" && own === null;
      return {
        follows,
        control: SettingsSelect(h, {
          key: `task:${task.key}`,
          label: m(task.label),
          width: "w-full sm:w-72",
          value: follows ? "" : value,
          options: [
            ...(task.key === "textGenerationModelSelection"
              ? []
              : [{ value: "", label: m(msg("Follow text generation model")) }]),
            ...(known || value === "" ? [] : [{ value, label: value.replace(" ", " · ") }]),
            ...options,
          ],
          onChange: (next) =>
            TextGeneratorsMessage.ChangedTaskModel({ task: task.key, value: next }),
        }),
      };
    };
    return h.div.class("space-y-2").children(
      Settings.Section(h, {
        id: "text-generators",
        title: m(msg("Text generators")),
        headerAction: Button(h, {
          variant: "outline",
          size: "xs",
          onPress: TextGeneratorsMessage.PressedAdd(),
        }).children(Icons.plus(h, 12), m(msg("Add generator"))),
        children: [
          generatorIds.length === 0
            ? Settings.Row(h, {
                title: m(msg("No text generators yet")),
                description: m(
                  msg(
                    "Add a model API to write thread titles, commit messages, and other short text without starting a coding agent.",
                  ),
                ),
              })
            : null,
          ...generatorIds.map((id, index) => {
            const config = settings.textGenerators[id]!;
            const name = textGeneratorName(config, m);
            const result = h.queries.models[index]?.result;
            return h.div.key(id).children(
              Settings.Row(h, {
                title: name,
                description: `${config.enabled ? "" : m(msg("Off · "))}${config.baseUrl}`,
                control:
                  model.removing === id
                    ? [
                        h.span
                          .class("text-xs text-muted-foreground")
                          .children(m(msg`Remove ${{ label: name }}?`)),
                        Button(h, {
                          variant: "ghost-muted",
                          size: "compact",
                          onPress: TextGeneratorsMessage.PressedCancelRemove(),
                        }).children(m(msg("Cancel"))),
                        Button(h, {
                          variant: "destructive-outline",
                          size: "compact",
                          onPress: TextGeneratorsMessage.PressedConfirmRemove(),
                        }).children(m(msg("Remove"))),
                      ]
                    : [
                        Button(h, {
                          variant: "ghost-muted",
                          size: "compact",
                          onPress: TextGeneratorsMessage.PressedShowModels({ id }),
                        }).children(
                          model.showingModels === id
                            ? m(msg("Hide models"))
                            : m(msg("Show models")),
                        ),
                        Button(h, {
                          variant: "ghost-muted",
                          size: "compact",
                          onPress: TextGeneratorsMessage.PressedEdit({ id }),
                        })
                          .attr("aria-label", m(msg`Edit ${{ name }}`))
                          .children(m(msg("Edit"))),
                        Button(h, {
                          variant: "ghost-muted",
                          size: "compact",
                          onPress: TextGeneratorsMessage.PressedRemove({ id }),
                        })
                          .attr("aria-label", m(msg`Remove ${{ label: name }}`))
                          .children(m(msg("Remove"))),
                        Switch(h, {
                          checked: config.enabled,
                          label: m(msg`Enable ${{ name }}`),
                          onToggle: TextGeneratorsMessage.ToggledGenerator({
                            id,
                            enabled: !config.enabled,
                          }),
                        }),
                      ],
                children:
                  model.showingModels === id
                    ? [
                        h.div.class("pb-2").children(
                          result === undefined || AsyncResult.isInitial(result)
                            ? h.p
                                .class("text-xs text-muted-foreground")
                                .children(m(msg("Loading the model list.")))
                            : AsyncResult.isFailure(result)
                              ? h.p
                                  .class("text-xs text-destructive")
                                  .children(m(msg("The model list couldn't load.")))
                              : h.ul.class("max-h-48 overflow-auto text-xs").children(
                                  result.value.map((entry) =>
                                    h.li
                                      .key(entry.id)
                                      .class("flex gap-2 py-0.5")
                                      .children(
                                        h.span.class("text-foreground").children(entry.name),
                                        entry.name !== entry.id
                                          ? h.code
                                              .class("text-2xs text-muted-foreground")
                                              .children(entry.id)
                                          : null,
                                      ),
                                  ),
                                ),
                        ),
                      ]
                    : [],
              }),
            );
          }),
        ],
      }),
      generatorIds.length === 0
        ? null
        : Settings.Section(h, {
            title: m(msg("Text generation models")),
            children: TASKS.map((task) => {
              const picker = taskPicker(task);
              return h.div.key(task.key).children(
                Settings.Row(h, {
                  title: m(task.label),
                  description: picker.follows
                    ? m(msg("Follows the text generation model"))
                    : undefined,
                  control: picker.control,
                }),
              );
            }),
          }),
      model.draft
        ? GeneratorWizard(h, model.draft, settings, m, (task) => taskPicker(task).control)
        : null,
      model.error === null
        ? null
        : AgentsBanner(h, {
            tone: "error",
            text: model.error,
            onDismiss: TextGeneratorsMessage.DismissedError(),
          }),
    );
  },
});

const GeneratorSteps = (h: Html.H<GeneratorMsg>, m: Messages, step: number) =>
  h.ol
    .attr("role", "list")
    .attr("aria-label", m(msg("Setup progress")))
    .class(
      "grid auto-cols-fr grid-flow-col gap-1 rounded-xl bg-background p-1 ring-1 ring-black/5 dark:bg-white/4 dark:ring-white/5",
    )
    .children(
      GENERATOR_STEPS.map((label, index) =>
        h.li
          .key(String(index))
          .class("min-w-0")
          .children(
            h.button
              .attr("type", "button")
              .attr("aria-current", index === step ? "step" : undefined)
              .attr("disabled", index > step ? "" : undefined)
              .class(
                "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent max-sm:justify-center max-sm:px-2",
                index === step
                  ? "bg-card text-foreground shadow-xs ring-1 ring-inset ring-black/5 hover:bg-card dark:shadow-none dark:ring-white/5"
                  : "",
              )
              .on("click", () => TextGeneratorsMessage.ChangedWizardStep({ step: index }))
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "grid size-5 shrink-0 place-items-center rounded-full text-sm font-medium ring-1",
                    index < step
                      ? "bg-primary text-primary-foreground ring-primary"
                      : index === step
                        ? "bg-primary/10 text-primary ring-primary/30"
                        : "bg-card text-muted-foreground ring-black/10 dark:bg-white/5 dark:ring-white/10",
                  )
                  .children(index < step ? LucideIcon(h, Check, { size: 16 }) : String(index + 1)),
                h.span
                  .class(
                    "min-w-0 truncate text-sm font-medium max-sm:hidden",
                    index === step ? "text-foreground" : "text-muted-foreground",
                  )
                  .children(m(label)),
              ),
          ),
      ),
    );

/**
 * apps/web's TextGeneratorWizard: Connect lists the service's models with the unsaved settings and
 * saves the generator; Use it then offers each text task's model picker.
 */
const GeneratorWizard = (
  h: Html.H<GeneratorMsg>,
  draft: GeneratorDraft,
  settings: ServerSettings,
  m: Messages,
  taskControl: (task: (typeof TASKS)[number]) => View.Child<GeneratorMsg>,
) => {
  const existing = draft.editingId === null ? undefined : settings.textGenerators[draft.editingId];
  const preset =
    TEXT_GENERATOR_PRESETS.find((candidate) => candidate.id === draft.preset) ??
    TEXT_GENERATOR_PRESETS[0];
  const config = draftConfig(draft, existing);
  const keyRequired = existing === undefined && preset.id !== "custom";
  const showBaseUrl =
    existing === undefined
      ? preset.id === "custom"
      : !["openai", "anthropic", "openrouter"].includes(textGeneratorBrand(existing));
  const storedKey = typeof existing?.apiKey === "string" ? existing.apiKey : "";
  const name = config ? textGeneratorName(config, m) : m(preset.label);
  return Dialog.Root(h, {
    key: "text-generator-wizard",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => (draft.checking ? undefined : TextGeneratorsMessage.PressedCancelDraft()),
    }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "xl",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              existing
                ? m(msg`Edit ${{ name: textGeneratorName(existing, m) }}`)
                : m(msg("Add a text generator")),
            ),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "Writes thread titles, commit messages, and other short text without starting a coding agent. Your API key is stored on this environment.",
                ),
              ),
            ),
            GeneratorSteps(h, m, draft.step),
          ),
          Dialog.Panel(h).children(
            draft.step === 0
              ? h.form
                  .class("grid gap-4")
                  .on("submit", () => TextGeneratorsMessage.PressedConnect(), {
                    preventDefault: true,
                  })
                  .children(
                    existing === undefined
                      ? h.div.class("grid gap-1.5").children(
                          h.span.class("text-sm font-medium").children(m(msg("Service"))),
                          RadioGroup.Root(h, {
                            key: "text-generator-service",
                            props: {
                              value: preset.id,
                              items: TEXT_GENERATOR_PRESETS.map((candidate) => ({
                                value: candidate.id,
                              })),
                              disabled: draft.checking,
                            },
                            onEmit: ({ value }) =>
                              TextGeneratorsMessage.ChangedPreset({ preset: value }),
                            view: (radioGroup) =>
                              radioGroup
                                .root(h.div.class("grid grid-cols-2 gap-2 sm:grid-cols-4"))
                                .attr("aria-label", m(msg("Service")))
                                .children(
                                  TEXT_GENERATOR_PRESETS.map((candidate) => {
                                    const label =
                                      candidate.id === "custom"
                                        ? m(msg("Custom"))
                                        : candidate.label;
                                    return radioGroup
                                      .radio({
                                        element: h.button
                                          .key(candidate.id)
                                          .class(
                                            "flex flex-col items-center gap-2 rounded-lg border bg-background px-2 py-3 text-sm text-muted-foreground outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-checked:border-primary data-checked:bg-primary/5 data-checked:font-medium data-checked:text-foreground data-checked:ring-1 data-checked:ring-primary data-checked:ring-inset data-checked:hover:bg-primary/5",
                                          ),
                                        value: candidate.id,
                                      })
                                      .children(
                                        candidate.id === "custom"
                                          ? LucideIcon(h, Server, { size: 20 })
                                          : brandIcon(
                                              h,
                                              textGeneratorBrand(candidate),
                                              candidate.label,
                                            ),
                                        label,
                                      );
                                  }),
                                ),
                          }),
                        )
                      : null,
                    showBaseUrl
                      ? DialogField(h, {
                          label: m(msg("Base URL")),
                          value: draft.baseUrl,
                          placeholder: "http://localhost:11434/v1",
                          disabled: draft.checking,
                          autofocus: existing === undefined,
                          onInput: (value) =>
                            TextGeneratorsMessage.ChangedDraftField({ field: "baseUrl", value }),
                        })
                      : null,
                    DialogField(h, {
                      label: keyRequired ? m(msg("API key")) : m(msg("API key (optional)")),
                      value: draft.apiKey,
                      placeholder: storedKey !== "" ? m(msg("Saved. Type to replace.")) : "",
                      type: "password",
                      disabled: draft.checking,
                      autofocus: existing === undefined && preset.id !== "custom",
                      onInput: (value) =>
                        TextGeneratorsMessage.ChangedDraftApiKey({ value: Redacted.make(value) }),
                    }),
                    DialogField(h, {
                      label: m(msg("Name (optional)")),
                      value: draft.label,
                      placeholder: existing
                        ? textGeneratorName(existing, m)
                        : preset.id === "custom"
                          ? m(msg("e.g. My local model"))
                          : m(preset.label),
                      disabled: draft.checking,
                      onInput: (value) =>
                        TextGeneratorsMessage.ChangedDraftField({ field: "label", value }),
                    }),
                    draft.checkError
                      ? h.p
                          .attr("role", "alert")
                          .class("text-sm text-destructive")
                          .children(draft.checkError)
                      : null,
                    h.button.attr("type", "submit").attr("hidden", ""),
                  )
              : h.div.class("grid gap-4").children(
                  h.p
                    .class("text-sm text-muted-foreground")
                    .children(
                      m(
                        msg`${plural({ count: draft.modelCount }, { one: part`${{ name }} is connected and lists ${{ count: draft.modelCount }} model. Switch any of these to it, or keep what they use now.`, other: part`${{ name }} is connected and lists ${{ count: draft.modelCount }} models. Switch any of these to it, or keep what they use now.` })}`,
                      ),
                    ),
                  h.div.class("grid gap-4").children(
                    TASKS.map((task) =>
                      h.div
                        .key(task.key)
                        .class("grid gap-1.5")
                        .children(
                          h.span.class("text-sm font-medium").children(m(task.label)),
                          taskControl(task),
                        ),
                    ),
                  ),
                ),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            draft.step > 0
              ? [
                  Button(h, {
                    variant: "ghost",
                    onPress: TextGeneratorsMessage.ChangedWizardStep({ step: 0 }),
                  })
                    .class("sm:me-auto")
                    .children(m(msg("Back"))),
                  Button(h, { onPress: TextGeneratorsMessage.PressedCancelDraft() }).children(
                    m(msg("Done")),
                  ),
                ]
              : [
                  Button(h, {
                    variant: "outline",
                    disabled: draft.checking,
                    onPress: TextGeneratorsMessage.PressedCancelDraft(),
                  }).children(m(msg("Cancel"))),
                  Button(h, {
                    disabled: config === null || draft.checking,
                    onPress: TextGeneratorsMessage.PressedConnect(),
                  }).children(
                    draft.checking
                      ? m(msg("Connecting"))
                      : existing
                        ? m(msg("Save and continue"))
                        : m(msg("Connect")),
                  ),
                ],
          ),
        ],
      }),
  });
};

const IDLE_COMPACTION_MODES: ReadonlyArray<{
  readonly value: IdleCompactionMode;
  readonly label: string;
}> = [
  { value: "onReturn", label: msg("When you return") },
  { value: "beforeCacheExpires", label: msg("Before the cache expires (beta)") },
  { value: "off", label: asText(msg({ context: "idle thread compaction mode" })`Never`) },
];

const PROVIDER_HEALTH_INTERVAL_STEP_SECONDS = 30;

const AdvancedMessage = UiSchema.TaggedEnum({
  ChangedHealthInterval: { value: Schema.String },
  PressedResetHealthInterval: {},
  ChangedIdleCompaction: { mode: Schema.String },
  PressedResetIdleCompaction: {},
  CompletedSave: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});
const saveAdvanced = saveWith((error) => AdvancedMessage.CompletedSave({ error }));

const secondsOf = (duration: Duration.Duration) => Math.round(Duration.toMillis(duration) / 1000);

function healthIntervalPatch(settings: ServerSettings, seconds: number | undefined): Patch {
  const resolved = resolveServerBackgroundActivitySettings(settings);
  const overrides: Record<string, unknown> = {
    automaticGitFetchInterval: resolved.automaticGitFetchInterval,
    providerHealthRefreshInterval: seconds === undefined ? undefined : Duration.seconds(seconds),
    hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
    hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
    pauseWhenHostLocked: resolved.pauseWhenHostLocked,
    pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
    pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
    pauseWhenOnBattery: resolved.pauseWhenOnBattery,
  };
  for (const key of Object.keys(overrides)) {
    if (overrides[key] === undefined) delete overrides[key];
  }
  return {
    backgroundActivity: {
      schemaVersion: 1,
      profile: "custom",
      baseProfile: getBackgroundActivityBaseProfile(settings.backgroundActivity),
      overrides,
    },
  } as Patch;
}

export const ProviderAdvancedSettings = Html.component({
  name: "ProviderAdvancedSettings",
  props: SettingsSectionProps,
  model: Schema.Struct({ error: Schema.NullOr(Schema.String) }),
  message: AdvancedMessage,
  reads: { i18n: I18n },
  queries: {
    settings: {
      query: GetAgentsProviderSettings,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
}).make({
  init: () => ({ error: null }),
  update: {
    ChangedHealthInterval: ($, { value }) => {
      const settings = settingsOf($.queries.settings);
      const seconds = Math.max(0, Math.round(Number(value)));
      return settings && Number.isFinite(seconds)
        ? $.run(saveAdvanced(healthIntervalPatch(settings, seconds)))
        : $.model;
    },
    PressedResetHealthInterval: ($) => {
      const settings = settingsOf($.queries.settings);
      return settings ? $.run(saveAdvanced(healthIntervalPatch(settings, undefined))) : $.model;
    },
    ChangedIdleCompaction: ($, { mode }) => {
      const picked = IDLE_COMPACTION_MODES.find((entry) => entry.value === mode);
      return picked
        ? $.run(
            saveAdvanced({
              idleCompaction: picked.value,
              compactIdleThreads: picked.value === "beforeCacheExpires",
            } as Patch),
          )
        : $.model;
    },
    PressedResetIdleCompaction: ($) =>
      $.run(saveAdvanced({ idleCompaction: "onReturn", compactIdleThreads: false } as Patch)),
    CompletedSave: ($, { error }) => $.evolve({ error }),
    DismissedError: ($) => $.evolve({ error: null }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const settings = settingsOf(h.queries.settings);
    if (settings === null) return h.div;
    const resolved = resolveServerBackgroundActivitySettings(settings);
    const seconds = secondsOf(resolved.providerHealthRefreshInterval);
    const defaultSeconds = secondsOf(
      getBackgroundActivityPresetSettings(resolved.profile).providerHealthRefreshInterval,
    );
    const idle = globalIdleCompaction(settings);
    return h.div.class("space-y-2").children(
      Settings.Section(h, {
        title: m(msg("Advanced")),
        children: [
          Settings.Row(h, {
            id: "provider-health-check-interval",
            title: h.span.class("inline-flex items-center gap-1.5").children(
              m(msg("Health check interval")),
              h.span
                .attr(
                  "title",
                  m(
                    msg(
                      "This interval is configured here, then the shared Background activity policy decides whether provider probes may run when the timer fires. Custom intervals appear as Advanced in Maintenance settings.",
                    ),
                  ),
                )
                .class("inline-flex text-muted-foreground")
                .children(LucideIcon(h, Info, { size: 14 })),
            ),
            description: m(
              msg(
                "Refresh provider status, versions, and models in the background. Set to 0 to disable.",
              ),
            ),
            reset:
              seconds !== defaultSeconds
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset provider health check interval to default")),
                    onPress: AdvancedMessage.PressedResetHealthInterval(),
                  })
                : undefined,
            control: h.div.class("flex shrink-0 items-center gap-2").children(
              NumberField.Root(h, {
                key: "health-interval",
                props: { value: seconds, min: 0, step: PROVIDER_HEALTH_INTERVAL_STEP_SECONDS },
                onEmit: NumberField.events(h, {
                  onUpdate: () => undefined,
                  onCommit: (value) =>
                    value === null
                      ? undefined
                      : AdvancedMessage.ChangedHealthInterval({ value: String(value) }),
                }),
                view: (numberField) =>
                  numberField.root(h.div.class("w-28")).children(
                    NumberField.Group(h, numberField, {
                      label: m(msg("Provider health check interval in seconds")),
                      size: "sm",
                      resolve: m,
                    }),
                  ),
              }),
              h.span.class("text-xs text-muted-foreground").children(m(msg("seconds"))),
            ),
          }),
          Settings.Row(h, {
            id: "compact-idle-threads",
            title: m(msg("Compact idle threads")),
            badge: InheritanceBadge(h, m, h.props, settings, "idleCompaction"),
            description: m(
              msg(
                "When to compact an idle Claude thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Each Claude provider can override this.",
              ),
            ),
            reset:
              idle !== "onReturn"
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset compact idle threads to default")),
                    onPress: AdvancedMessage.PressedResetIdleCompaction(),
                  })
                : undefined,
            control: SettingsSelect(h, {
              key: "idle-compaction",
              label: m(msg("Compact idle threads")),
              width: "w-full sm:w-56",
              value: idle,
              options: IDLE_COMPACTION_MODES.map((mode) => ({
                value: mode.value,
                label: m(mode.label),
              })),
              onChange: (mode) => AdvancedMessage.ChangedIdleCompaction({ mode }),
            }),
          }),
        ],
      }),
      model.error === null
        ? null
        : AgentsBanner(h, {
            tone: "error",
            text: model.error,
            onDismiss: AdvancedMessage.DismissedError(),
          }),
    );
  },
});

const AcpSessionsMessage = UiSchema.TaggedEnum({
  ChangedProject: { projectId: ProjectId },
  PressedImport: { sessionId: Schema.String, title: Schema.NullOr(Schema.String) },
  PressedDelete: { sessionId: Schema.String },
  PressedCancelDelete: {},
  PressedConfirmDelete: {},
  CompletedAction: { error: Schema.NullOr(Schema.String) },
});

export const AcpSessionsSettings = Html.component({
  name: "AcpSessionsSettings",
  props: Schema.Struct({
    environmentId: Schema.NullOr(EnvironmentId),
    instanceId: ProviderInstanceId,
    projects: Schema.Array(Schema.Struct({ id: ProjectId, title: Schema.String })),
  }),
  model: Schema.Struct({
    projectId: Schema.NullOr(ProjectId),
    deleting: Schema.NullOr(Schema.String),
    pending: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
  }),
  message: AcpSessionsMessage,
  reads: { i18n: I18n },
  queries: {
    sessions: {
      query: GetAcpSessions,
      args: ({ props, model }) => {
        const projectId = model.projectId ?? props.projects[0]?.id;
        return projectId === undefined
          ? undefined
          : { environmentId: props.environmentId, instanceId: props.instanceId, projectId };
      },
    },
  },
}).make({
  init: () => ({ projectId: null, deleting: null, pending: null, error: null }),
  update: {
    ChangedProject: ($, { projectId }) => $.evolve({ projectId }),
    PressedImport: ($, { sessionId, title }) => {
      const projectId = $.model.projectId ?? $.props.projects[0]?.id;
      return projectId === undefined
        ? $.model
        : $.evolve({ pending: sessionId, error: null }).run(
            RunAcpSessionAction.make({
              action: "import",
              instanceId: $.props.instanceId,
              projectId,
              sessionId,
              title,
            }).pipe(agentsResult((error) => AcpSessionsMessage.CompletedAction({ error }))),
          );
    },
    PressedDelete: ($, { sessionId }) => $.evolve({ deleting: sessionId }),
    PressedCancelDelete: ($) => $.evolve({ deleting: null }),
    PressedConfirmDelete: ($) => {
      const projectId = $.model.projectId ?? $.props.projects[0]?.id;
      const sessionId = $.model.deleting;
      return projectId === undefined || sessionId === null
        ? $.model
        : $.evolve({ deleting: null, pending: sessionId }).run(
            RunAcpSessionAction.make({
              action: "delete",
              instanceId: $.props.instanceId,
              projectId,
              sessionId,
              title: null,
            }).pipe(agentsResult((error) => AcpSessionsMessage.CompletedAction({ error }))),
          );
    },
    CompletedAction: ($, { error }) => $.evolve({ pending: null, error }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const projectId = model.projectId ?? h.props.projects[0]?.id ?? null;
    return Settings.Section(h, {
      title: m(msg("Native sessions")),
      headerAction:
        h.props.projects.length > 0
          ? SettingsSelect(h, {
              key: "acp-project",
              label: m(msg("Project")),
              width: "w-44",
              value: projectId ?? "",
              options: h.props.projects.map((project) => ({
                value: project.id,
                label: project.title,
              })),
              onChange: (next) =>
                next === "" ? undefined : AcpSessionsMessage.ChangedProject({ projectId: next }),
            })
          : undefined,
      children:
        projectId === null
          ? [Settings.Note(h).children(m(msg("Add a project before importing sessions.")))]
          : AsyncResult.match(h.queries.sessions, {
              onInitial: () => [
                Settings.SkeletonRows(h, {
                  label: m(msg("Loading sessions…")),
                  controls: ["button", "button"],
                }),
              ],
              onFailure: () => [
                Settings.Note(h).children(m(msg("This agent can't list its sessions."))),
              ],
              onSuccess: ({ value }) => [
                value.sessions.length === 0
                  ? Settings.Note(h).children(m(msg("No sessions in this project.")))
                  : null,
                ...value.sessions.map((session) =>
                  h.div.key(session.sessionId).children(
                    Settings.Row(h, {
                      title: session.title ?? session.sessionId,
                      description: `${session.cwd}${session.updatedAt ? ` · ${formatAccessTimestamp(session.updatedAt)}` : ""}`,
                      badge: session.importedThreadId
                        ? Badge(h, { variant: "success", size: "sm" }).children(m(msg("Imported")))
                        : undefined,
                      control:
                        model.deleting === session.sessionId
                          ? [
                              Button(h, {
                                variant: "ghost-muted",
                                size: "compact",
                                onPress: AcpSessionsMessage.PressedCancelDelete(),
                              }).children(m(msg("Cancel"))),
                              Button(h, {
                                variant: "destructive-outline",
                                size: "compact",
                                onPress: AcpSessionsMessage.PressedConfirmDelete(),
                              }).children(m(msg("Delete session"))),
                            ]
                          : [
                              value.canLoad
                                ? Button(h, {
                                    variant: "outline",
                                    size: "compact",
                                    disabled: model.pending !== null,
                                    onPress: AcpSessionsMessage.PressedImport({
                                      sessionId: session.sessionId,
                                      title: session.title,
                                    }),
                                  }).children(
                                    session.importedThreadId
                                      ? m(msg("Import again"))
                                      : m(msg({ context: "verb" })`Import`),
                                  )
                                : null,
                              value.canDelete
                                ? Button(h, {
                                    variant: "ghost-destructive",
                                    size: "compact",
                                    disabled: model.pending !== null,
                                    onPress: AcpSessionsMessage.PressedDelete({
                                      sessionId: session.sessionId,
                                    }),
                                  })
                                    .attr(
                                      "aria-label",
                                      m(
                                        msg`Delete session ${{ name: session.title ?? session.sessionId }}`,
                                      ),
                                    )
                                    .children(
                                      m(msg({ context: "verb, deletes a session" })`Delete`),
                                    )
                                : null,
                            ],
                    }),
                  ),
                ),
                model.error
                  ? h.p.class("px-3 py-2 text-xs text-destructive sm:px-4").children(model.error)
                  : null,
              ],
            }),
    });
  },
});

/** The Commands these sections run; Providers settings provides them with its own. */
export const AgentsProviderSectionsLayers = [
  SaveServerSettings.layer,
  CheckTextGenerator.layer,
  RunAcpSessionAction.layer,
] as const;
