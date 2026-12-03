import { Command, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  ClientServerSettingsPatch,
  EnvironmentId,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  idleCompactionPatch,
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
import { Check, EllipsisVertical, Info, RefreshCw, Server } from "lucide";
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
import { EnvironmentRow, projectScopeMembers } from "./DataProjectScope.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import {
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  LucideIcon,
  Menu,
  NumberField,
  Settings,
  Spinner,
  Switch,
  Tooltip,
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

export class SaveServerSettings extends Command.Service<SaveServerSettings>()(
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

/** apps/web's refreshTextGeneratorModels: asks the API again, then rereads the cached list. */
class RefreshTextGeneratorModels extends Command.Service<RefreshTextGeneratorModels>()(
  "settings/AgentsProviderSections/RefreshTextGeneratorModels",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId), id: ProviderInstanceId },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ environmentId, id }) =>
        api
          .listTextGeneratorModels({ id, refresh: true })
          .pipe(Effect.andThen(GetTextGeneratorModels.invalidate({ environmentId, id })));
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
                description: h.span
                  .class("break-all")
                  .children(
                    `${source.enabled ? kindLabel : m(msg`${{ name: kindLabel }} · Disabled`)}${label !== source.url ? ` · ${source.url}` : ""}`,
                  ),
                control: Button(h, {
                  variant: "ghost",
                  size: "xs",
                  onPress: UsageSourcesMessage.PressedRemove({ id }),
                }).children(m(msg("Remove"))),
              }),
            );
          }),
        ],
      }),
      (() => {
        const removing =
          model.removing === null ? undefined : settings?.usageLimitSources[model.removing];
        // Mounted only while asked: a closed dialog's node would take the wrapper's spacing.
        return removing === undefined
          ? null
          : ConfirmDialog.Root(h, {
              key: "remove-usage-source",
              m,
              state:
                removing === undefined
                  ? null
                  : {
                      open: true,
                      question: {
                        title: m(msg`Remove ${{ label: removing.label?.trim() || removing.url }}?`),
                        description: m(
                          msg(
                            "The saved connection and its credentials are removed from this environment.",
                          ),
                        ),
                        confirmLabel: m(msg("Remove")),
                        destructive: true,
                      },
                    },
              onConfirm: UsageSourcesMessage.PressedConfirmRemove(),
              onCancel: UsageSourcesMessage.PressedCancelRemove(),
            });
      })(),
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
      // apps/web stacks a plain Label and Input with gap-1.5, tighter than Field.Item's gap-2.
      field.root(h.div.attr("data-slot", "field").class("grid gap-1.5")).children(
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
  PressedCloseModels: {},
  ChangedModelsQuery: { query: Schema.String },
  PressedRefreshModels: {},
  CompletedRefreshModels: { error: Schema.NullOr(Schema.String) },
  RequestedOpenMenu: { id: ProviderInstanceId },
  RequestedCloseMenu: {},
  PickedMenuItem: { id: ProviderInstanceId, value: Schema.String },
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

// apps/web's AnthropicIcon and OpenRouterIcon (Simple Icons, CC0), which the composer's
// ProviderIcon doesn't draw: it would show Claude's mark and initials instead.
const TEXT_GENERATOR_MARKS: Record<string, string> = {
  anthropic:
    "M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z",
  openrouter:
    "M16.778 1.844v1.919q-.569-.026-1.138-.032-.708-.008-1.415.037c-1.93.126-4.023.728-6.149 2.237-2.911 2.066-2.731 1.95-4.14 2.75-.396.223-1.342.574-2.185.798-.841.225-1.753.333-1.751.333v4.229s.768.108 1.61.333c.842.224 1.789.575 2.185.799 1.41.798 1.228.683 4.14 2.75 2.126 1.509 4.22 2.11 6.148 2.236.88.058 1.716.041 2.555.005v1.918l7.222-4.168-7.222-4.17v2.176c-.86.038-1.611.065-2.278.021-1.364-.09-2.417-.357-3.979-1.465-2.244-1.593-2.866-2.027-3.68-2.508.889-.518 1.449-.906 3.822-2.59 1.56-1.109 2.614-1.377 3.978-1.466.667-.044 1.418-.017 2.278.02v2.176L24 6.014Z",
};

const brandIcon = <M>(h: Html.H<M>, brand: string, displayName: string) => {
  const mark = TEXT_GENERATOR_MARKS[brand];
  return mark === undefined
    ? ProviderIcon(h, { driver: brand, displayName, size: 20 })
    : h
        .el("svg")
        .attrs({ viewBox: "0 0 24 24", width: "20", height: "20", "aria-hidden": "true" })
        .attr("data-provider-icon", brand)
        .attr("class", "shrink-0 fill-current text-black dark:text-white")
        .children(h.el("path").attrs({ d: mark }));
};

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

const editDraft = (id: ProviderInstanceId, config: TextGeneratorConfig) =>
  newDraft({
    editingId: id,
    preset:
      TEXT_GENERATOR_PRESETS.find(
        (candidate) => candidate.baseUrl === config.baseUrl && candidate.kind === config.kind,
      )?.id ?? "custom",
    baseUrl: config.baseUrl,
    label: config.label ?? "",
  });

export const TextGeneratorsModel = Schema.Struct({
  draft: Schema.NullOr(GeneratorDraft),
  removing: Schema.NullOr(ProviderInstanceId),
  /** The generator whose models dialog is open. */
  showingModels: Schema.NullOr(ProviderInstanceId),
  modelsQuery: Schema.String,
  refreshingModels: Schema.Boolean,
  /** The generator whose "More actions" menu is open. */
  menu: Schema.NullOr(ProviderInstanceId),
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
  refreshingModels: false,
  menu: null,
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
  init: () => ({
    draft: null,
    removing: null,
    showingModels: null,
    modelsQuery: "",
    refreshingModels: false,
    menu: null,
    error: null,
  }),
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
      return config ? $.evolve({ draft: editDraft(id, config) }) : $.model;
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
    PressedShowModels: ($, { id }) => $.evolve({ showingModels: id, modelsQuery: "" }),
    PressedCloseModels: ($) => $.evolve({ showingModels: null }),
    ChangedModelsQuery: ($, { query }) => $.evolve({ modelsQuery: query }),
    PressedRefreshModels: ($) => {
      const id = $.model.showingModels;
      return id === null || $.model.refreshingModels
        ? $.model
        : $.evolve({ refreshingModels: true }).run(
            RefreshTextGeneratorModels.make({ environmentId: $.props.environmentId, id }).pipe(
              agentsResult((error) => TextGeneratorsMessage.CompletedRefreshModels({ error })),
            ),
          );
    },
    CompletedRefreshModels: ($, { error }) => {
      const config =
        $.model.showingModels === null
          ? undefined
          : settingsOf($.queries.settings)?.textGenerators[$.model.showingModels];
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({
        refreshingModels: false,
        error:
          error === null
            ? null
            : `${m(msg`Couldn't load ${{ name: config ? textGeneratorName(config, m) : "" }} models`)}: ${error}`,
      });
    },
    RequestedOpenMenu: ($, { id }) => $.evolve({ menu: id }),
    RequestedCloseMenu: ($) => $.evolve({ menu: null }),
    PickedMenuItem: ($, { id, value }) => {
      if (value === "models") return $.evolve({ menu: null, showingModels: id, modelsQuery: "" });
      if (value === "remove") return $.evolve({ menu: null, removing: id });
      const config = settingsOf($.queries.settings)?.textGenerators[id];
      return value === "edit" && config
        ? $.evolve({ menu: null, draft: editDraft(id, config) })
        : $.evolve({ menu: null });
    },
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
          ...generatorIds.map((id) => {
            const config = settings.textGenerators[id]!;
            const name = textGeneratorName(config, m);
            return h.div.key(id).children(
              Settings.Row(h, {
                title: h.span
                  .class("inline-flex items-center gap-2.5")
                  .children(brandIcon(h, textGeneratorBrand(config), name), name),
                // Indented past the icon so it lines up with the name.
                description: h.span
                  .class("block truncate ps-7.5")
                  .children(
                    `${config.enabled ? "" : m(msg("Off · "))}${config.baseUrl.replace(/^https?:\/\//, "")}`,
                  ),
                control: h.div.class("flex items-center gap-2").children(
                  Menu.Root(h, {
                    key: `generator-menu-${id}`,
                    props: {
                      open: model.menu === id,
                      items: [
                        { value: "edit", label: m(msg("Edit")) },
                        {
                          value: "models",
                          label: m(msg("Show models")),
                          disabled: !config.enabled,
                        },
                        { value: "remove", label: m(msg("Remove")) },
                      ],
                      side: "bottom",
                      align: "end",
                    },
                    onEmit: Menu.events(h, {
                      onOpen: () => TextGeneratorsMessage.RequestedOpenMenu({ id }),
                      onClose: () => TextGeneratorsMessage.RequestedCloseMenu(),
                      onPick: (value) => TextGeneratorsMessage.PickedMenuItem({ id, value }),
                    }),
                    view: (menu) =>
                      h.div.class("contents").children(
                        Button(h, {
                          variant: "ghost-muted",
                          size: "icon-sm",
                          element: menu.trigger({ element: h.button }),
                        })
                          .attr("aria-label", m(msg`More actions for ${{ name }}`))
                          .children(LucideIcon(h, EllipsisVertical)),
                        Menu.Popup(h, menu).children(
                          Menu.Item(h, menu, { value: "edit" }).children(m(msg("Edit"))),
                          Menu.Item(h, menu, { value: "models" }).children(m(msg("Show models"))),
                          Menu.Item(h, menu, { value: "remove", variant: "destructive" }).children(
                            m(msg("Remove")),
                          ),
                        ),
                      ),
                  }),
                  Switch(h, {
                    checked: config.enabled,
                    label: m(msg`Enable ${{ name }}`),
                    onToggle: TextGeneratorsMessage.ToggledGenerator({
                      id,
                      enabled: !config.enabled,
                    }),
                  }),
                ),
              }),
            );
          }),
        ],
      }),
      model.draft
        ? GeneratorWizard(h, model.draft, settings, m, (task) => taskPicker(task).control)
        : null,
      (() => {
        const removingConfig =
          model.removing === null ? undefined : settings.textGenerators[model.removing];
        // Mounted only while asked: a closed dialog's node would take the wrapper's spacing.
        return removingConfig === undefined
          ? null
          : ConfirmDialog.Root(h, {
              key: "remove-text-generator",
              m,
              state:
                removingConfig === undefined
                  ? null
                  : {
                      open: true,
                      question: {
                        title: m(msg`Remove ${{ label: textGeneratorName(removingConfig, m) }}?`),
                        description: m(
                          msg`This deletes the API key stored on ${{ environment: environment?.environmentLabel ?? "" }}. Anything set to use this generator falls back to the text generation model.`,
                        ),
                        confirmLabel: m(msg("Remove")),
                        destructive: true,
                      },
                    },
              onConfirm: TextGeneratorsMessage.PressedConfirmRemove(),
              onCancel: TextGeneratorsMessage.PressedCancelRemove(),
            });
      })(),
      (() => {
        const id = model.showingModels;
        const config = id === null ? undefined : settings.textGenerators[id];
        const index = id === null ? -1 : generatorIds.indexOf(id);
        const result = index < 0 ? undefined : h.queries.models[index]?.result;
        return config === undefined
          ? null
          : GeneratorModelsDialog(h, m, textGeneratorName(config, m), result, model);
      })(),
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

/** apps/web's TextGeneratorModelsDialog: a saved generator's models, searchable past eight. */
const GeneratorModelsDialog = (
  h: Html.H<GeneratorMsg>,
  m: Messages,
  name: string,
  result:
    | AsyncResult.AsyncResult<
        ReadonlyArray<{ readonly id: string; readonly name: string }>,
        SettingsAgentsApi.SettingsAgentsError
      >
    | undefined,
  model: TextGeneratorsModel,
) => {
  const models = result !== undefined && AsyncResult.isSuccess(result) ? result.value : null;
  const error =
    result !== undefined && AsyncResult.isFailure(result)
      ? Option.match(AsyncResult.error(result), {
          onNone: () => m(msg("The model list couldn't load.")),
          onSome: SettingsAgentsApi.settingsAgentsErrorText,
        })
      : null;
  const needle = model.modelsQuery.trim().toLowerCase();
  const shown =
    models === null
      ? []
      : needle === ""
        ? models
        : models.filter(
            (entry) =>
              entry.id.toLowerCase().includes(needle) || entry.name.toLowerCase().includes(needle),
          );
  return Dialog.Root(h, {
    key: "text-generator-models",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => TextGeneratorsMessage.PressedCloseModels() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg`${{ name }} models`)),
            Dialog.Description(h, dialog).children(
              models === null
                ? error !== null
                  ? m(msg("The model list couldn't load."))
                  : m(msg("Loading the model list."))
                : m(
                    msg`${plural({ count: models.length }, { one: part`${{ count: models.length }} model available. Pick one in a text generation model picker.`, other: part`${{ count: models.length }} models available. Pick one in a text generation model picker.` })}`,
                  ),
            ),
          ),
          Dialog.Panel(h).children(
            error !== null
              ? h.p.attr("role", "alert").class("text-sm text-destructive").children(error)
              : models === null
                ? Spinner(h, { tone: "muted" })
                : h.div.class("grid gap-2").children(
                    models.length > 8
                      ? Input(h, {
                          element: h.input,
                          value: model.modelsQuery,
                          onUpdate: (query) => TextGeneratorsMessage.ChangedModelsQuery({ query }),
                        })
                          .attr("type", "text")
                          .attr("role", "searchbox")
                          .attr("enterkeyhint", "search")
                          .attr("placeholder", m(msg("Search models")))
                          .attr("aria-label", m(msg("Search models")))
                          .attr("autofocus", "")
                      : null,
                    h.div
                      .class("max-h-80 overflow-y-auto rounded-lg border divide-y divide-border/60")
                      .children(
                        shown.length === 0
                          ? h.p
                              .class("px-3 py-2 text-sm text-muted-foreground")
                              .children(m(msg("No models match.")))
                          : h.ul
                              .attr("aria-label", m(msg("Models")))
                              .children(
                                shown.map((entry) =>
                                  h.li
                                    .key(entry.id)
                                    .children(
                                      h.div
                                        .class("flex items-center gap-2 px-3 py-2 text-sm")
                                        .children(
                                          h.span
                                            .class("grid min-w-0 flex-1")
                                            .children(
                                              h.span.class("truncate").children(entry.name),
                                              entry.name !== entry.id
                                                ? h.span
                                                    .class(
                                                      "truncate font-mono text-xs text-muted-foreground",
                                                    )
                                                    .children(entry.id)
                                                : null,
                                            ),
                                        ),
                                    ),
                                ),
                              ),
                      ),
                  ),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: "outline",
              disabled: model.refreshingModels,
              onPress: TextGeneratorsMessage.PressedRefreshModels(),
            })
              .attr("aria-busy", model.refreshingModels ? "true" : "false")
              .children(
                h.span
                  .class(model.refreshingModels ? "inline-flex animate-spin" : "inline-flex")
                  .children(LucideIcon(h, RefreshCw)),
                m(msg("Refresh")),
              ),
            Button(h, { onPress: TextGeneratorsMessage.PressedCloseModels() }).children(
              m(msg("Done")),
            ),
          ),
        ],
      }),
  });
};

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
                      placeholder:
                        storedKey !== ""
                          ? m(msg("Stored secret, enter a new value to replace"))
                          : m(msg("Not set")),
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
  ChangedHealthInterval: { seconds: Schema.Number },
  PressedResetHealthInterval: {},
  ChangedIdleCompaction: { mode: Schema.String },
  PressedResetIdleCompaction: {},
  CompletedSave: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});
const saveAdvanced = saveWith((error) => AdvancedMessage.CompletedSave({ error }));

const secondsOf = (duration: Duration.Duration) => Math.round(Duration.toMillis(duration) / 1000);

type BackgroundOverrides = NonNullable<Patch["backgroundActivity"]>["overrides"];

/** apps/web's backgroundActivityOverrideSettings: pins the resolved intervals, then applies one. */
function healthIntervalPatch(settings: ServerSettings, seconds: number | undefined): Patch {
  const resolved = resolveServerBackgroundActivitySettings(settings);
  const overrides: BackgroundOverrides = {
    automaticGitFetchInterval: resolved.automaticGitFetchInterval,
    ...(seconds === undefined ? {} : { providerHealthRefreshInterval: Duration.seconds(seconds) }),
    hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
    hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
    pauseWhenHostLocked: resolved.pauseWhenHostLocked,
    pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
    pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
    pauseWhenOnBattery: resolved.pauseWhenOnBattery,
  };
  return {
    backgroundActivity: {
      schemaVersion: 1,
      profile: "custom",
      baseProfile: getBackgroundActivityBaseProfile(settings.backgroundActivity),
      overrides,
    },
  };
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
    ChangedHealthInterval: ($, { seconds }) => {
      const settings = settingsOf($.queries.settings);
      return settings ? $.run(saveAdvanced(healthIntervalPatch(settings, seconds))) : $.model;
    },
    PressedResetHealthInterval: ($) => {
      const settings = settingsOf($.queries.settings);
      return settings ? $.run(saveAdvanced(healthIntervalPatch(settings, undefined))) : $.model;
    },
    ChangedIdleCompaction: ($, { mode }) => {
      const settings = settingsOf($.queries.settings);
      const picked = IDLE_COMPACTION_MODES.find((entry) => entry.value === mode);
      return settings && picked
        ? $.run(saveAdvanced(idleCompactionPatch(settings, picked.value)))
        : $.model;
    },
    PressedResetIdleCompaction: ($) => {
      const settings = settingsOf($.queries.settings);
      return settings
        ? $.run(
            saveAdvanced(
              idleCompactionPatch(settings, globalIdleCompaction(DEFAULT_SERVER_SETTINGS)),
            ),
          )
        : $.model;
    },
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
              Tooltip.Trigger(h, {
                key: "health-interval-policy",
                label: m(
                  msg(
                    "This interval is configured here, then the shared Background activity policy decides whether provider probes may run when the timer fires. Custom intervals appear as Advanced in Maintenance settings.",
                  ),
                ),
                render: (trigger) =>
                  Button(h, {
                    variant: "ghost-muted",
                    size: "icon-micro",
                    element: trigger(h.button),
                  })
                    .attr("aria-label", m(msg("Background policy details")))
                    .children(LucideIcon(h, Info, { size: 14 })),
              }),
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
                      : AdvancedMessage.ChangedHealthInterval({
                          seconds: Math.max(0, Math.round(value)),
                        }),
                }),
                view: (numberField) =>
                  numberField.root(h.div.class("w-32")).children(
                    NumberField.Group(
                      h,
                      {
                        ...numberField,
                        // apps/web names the steppers after the setting, not a bare "Decrease".
                        decrement: (options) =>
                          numberField.decrement({
                            ...options,
                            element: options.element.attr(
                              "aria-label",
                              m(msg("Decrease provider health check interval")),
                            ),
                          }),
                        increment: (options) =>
                          numberField.increment({
                            ...options,
                            element: options.element.attr(
                              "aria-label",
                              m(msg("Increase provider health check interval")),
                            ),
                          }),
                      },
                      {
                        label: m(msg("Provider health check interval in seconds")),
                        size: "sm",
                        resolve: m,
                      },
                    ),
                  ),
              }),
              h.span.class("text-xs text-muted-foreground").children(m(msg("seconds"))),
            ),
          }),
          EnvironmentRow(h, m, projectScopeMembers(h.props).length > 0, {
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
  RefreshTextGeneratorModels.layer,
  RunAcpSessionAction.layer,
] as const;
