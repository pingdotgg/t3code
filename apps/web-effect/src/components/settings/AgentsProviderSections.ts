import { textDirection } from "@t3tools/shared/textDirection";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  ClientServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  readsIdleCompactionModes,
  idleCompactionPatch,
  type IdleCompactionMode,
  type ServerSettings,
  TextGeneratorConfig,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { SecretReference } from "@t3tools/contracts/secretReference";
import {
  getBackgroundActivityBaseProfile,
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import { Check, EllipsisVertical, Info, Link, Network, RefreshCw, Server } from "lucide";
import { secretForUrl } from "@t3tools/client-runtime/secret-request";
import {
  usageSourceId,
  usageSourceKeyNote,
  usageSourceKeyProblem,
  usageSourceKindLabel,
  usageSourceName,
  usageSourceUrlProblem,
  usageSourceUrlTaken,
  usageSourceWithUrl,
} from "@t3tools/client-runtime/usage-sources";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import { mSource, msg, plural, part } from "gt-i18n";
import { asText, messagesFor } from "../../i18n/messages.ts";
import type { M as Messages } from "gt-i18n";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { I18n } from "../../i18n/I18n.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { Icons } from "../Icons.ts";
import type { AgentsEnvironment } from "../../domain/settings/AgentsModel.ts";
import { providerDefinition } from "./AgentsProviderLogic.ts";
import { GetAgentsProviderSettings } from "../../queries/settings/GetAgentsProviderSettings.ts";
import { GetTextGeneratorModels } from "../../queries/settings/GetTextGeneratorModels.ts";
import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import {
  nextTextGeneratorId,
  TEXT_GENERATOR_PRESETS,
  textGeneratorBrand,
  textGeneratorDisplayName,
  textGeneratorKeyNote,
  textGeneratorKeyProblem,
} from "@t3tools/client-runtime/text-generators";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { AgentsBanner } from "./AgentsSettingsUi.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { SecretSourceInput } from "./SecretSourceInput.ts";
import { DataModelPicker } from "./DataModelPicker.ts";
import type { DataModelOption } from "../../services/SettingsDataApi.ts";
import { pickModelSelection } from "@t3tools/shared/model";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import { EnvironmentRow, projectScopeMembers } from "./DataProjectScope.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import {
  Button,
  ConfirmDialog,
  Dialog,
  LucideIcon,
  Menu,
  NumberField,
  Settings,
  Spinner,
  Switch,
  Toast,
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
  /** A secret provider's reference picked instead of a typed key. */
  keyReference: Schema.NullOr(SecretReference),
  /** Whether the picked source and committed key can be saved. */
  keyValid: Schema.Boolean,
  /** The saved source being edited, or null for a new one. */
  editing: Schema.NullOr(UsageLimitSourceId),
  /** Save was pressed once, so the fields say what is wrong. */
  attempted: Schema.Boolean,
  saving: Schema.Boolean,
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

/** apps/web's testTextGeneratorModel: has a saved generator's model answer a tiny prompt. */
export class TestTextGeneratorModel extends Command.Service<TestTextGeneratorModel>()(
  "settings/AgentsProviderSections/TestTextGeneratorModel",
  {
    args: { id: ProviderInstanceId, model: Schema.String },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SettingsAgentsApi.SettingsAgentsApi, (api) => api.testTextGeneratorModel),
  );
}

/** Lists a generator's models with unsaved settings, which proves the endpoint and key first. */
export class CheckTextGenerator extends Command.Service<CheckTextGenerator>()(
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

const UsageSourcesMessage = UiSchema.TaggedEnum({
  ToggledAddMenu: { open: Schema.Boolean },
  PressedAddSource: { kind: Schema.Literals(["cliproxy", "http"]) },
  ToggledSourceMenu: { id: Schema.NullOr(UsageLimitSourceId) },
  PressedEdit: { id: UsageLimitSourceId },
  ToggledSource: { id: UsageLimitSourceId, enabled: Schema.Boolean },
  ChangedDraftUrl: { value: Schema.String },
  ChangedDraftLabel: { value: Schema.String },
  ChangedDraftKey: { value: Schema.Redacted(Schema.String) },
  ChangedDraftKeyReference: { secret: Schema.NullOr(SecretReference) },
  ChangedDraftKeyValidity: { valid: Schema.Boolean },
  PressedCancelDraft: {},
  PressedSaveDraft: {},
  CompletedSaveDraft: {
    name: Schema.String,
    added: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  },
  PressedRemove: { id: UsageLimitSourceId },
  PressedCancelRemove: {},
  PressedConfirmRemove: {},
  CompletedRemove: { name: Schema.String, error: Schema.NullOr(Schema.String) },
  CompletedSave: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});
type UsageMsg = typeof UsageSourcesMessage.Type;

/** apps/web's UsageLimitSourceDialog checks: the URL, then the key the URL may leave behind. */
function usageDraftCheck(
  draft: UsageSourceDraft,
  sources: ServerSettings["usageLimitSources"],
  m: Messages,
) {
  const url = draft.url.trim();
  const current =
    draft.editing !== null && Object.hasOwn(sources, draft.editing)
      ? sources[draft.editing]
      : undefined;
  const typed = Redacted.value(draft.key).trim();
  const key = secretForUrl(
    current === undefined ? null : { url: current.url, secret: current.managementKey },
    url,
    draft.keyReference ?? typed,
  );
  const duplicate = usageSourceWithUrl(
    sources,
    { kind: draft.kind, url },
    draft.editing ?? undefined,
  );
  return {
    url,
    key,
    current,
    removed: draft.editing !== null && !draft.saving && current === undefined,
    urlProblem:
      usageSourceUrlProblem(url, m) ?? (duplicate ? usageSourceUrlTaken(duplicate, m) : null),
    keyProblem: !draft.keyValid
      ? m(msg("Enter a valid secret reference."))
      : usageSourceKeyProblem(draft.kind, key, m),
  };
}

const saveUsage = saveWith((error) => UsageSourcesMessage.CompletedSave({ error }));

const newUsageDraft = (
  kind: UsageSourceDraft["kind"],
  saved: { readonly id: UsageLimitSourceId; readonly source: UsageLimitSourceConfig } | null,
): UsageSourceDraft => ({
  kind,
  editing: saved?.id ?? null,
  url: saved?.source.url ?? "",
  label: saved?.source.label ?? "",
  key: Redacted.make(""),
  keyReference: isSecretReference(saved?.source.managementKey) ? saved.source.managementKey : null,
  keyValid: true,
  attempted: false,
  saving: false,
});

const USAGE_KIND_ICONS = { cliproxy: Network, http: Link } as const;

export const UsageSourcesSettings = Html.component({
  name: "UsageSourcesSettings",
  props: Schema.Struct({ environmentId: Schema.NullOr(EnvironmentId) }),
  model: Schema.Struct({
    draft: Schema.NullOr(UsageSourceDraft),
    removing: Schema.NullOr(UsageLimitSourceId),
    addMenuOpen: Schema.Boolean,
    sourceMenu: Schema.NullOr(UsageLimitSourceId),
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
    // The server's latest read of each source, which says when one failed.
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.environmentId === null ? undefined : { environmentId: props.environmentId },
      restore: false,
    },
  },
}).make({
  init: () => ({ draft: null, removing: null, addMenuOpen: false, sourceMenu: null, error: null }),
  update: {
    ToggledAddMenu: ($, { open }) => $.evolve({ addMenuOpen: open }),
    PressedAddSource: ($, { kind }) =>
      $.evolve({ addMenuOpen: false, draft: newUsageDraft(kind, null) }),
    ToggledSourceMenu: ($, { id }) => $.evolve({ sourceMenu: id }),
    PressedEdit: ($, { id }) => {
      const source = settingsOf($.queries.settings)?.usageLimitSources[id];
      return source === undefined
        ? $.evolve({ sourceMenu: null })
        : $.evolve({ sourceMenu: null, draft: newUsageDraft(source.kind, { id, source }) });
    },
    ToggledSource: ($, { id, enabled }) => {
      const source = settingsOf($.queries.settings)?.usageLimitSources[id];
      return source === undefined
        ? $.model
        : $.run(saveUsage({ usageLimitSources: { [id]: { ...source, enabled } } }));
    },
    ChangedDraftUrl: ($, { value }) =>
      $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, url: value }) }),
    ChangedDraftLabel: ($, { value }) =>
      $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, label: value }) }),
    ChangedDraftKey: ($, { value }) =>
      $.evolve({
        draft: (draft) => (draft === null ? null : { ...draft, key: value, keyReference: null }),
      }),
    ChangedDraftKeyReference: ($, { secret }) =>
      $.evolve({
        draft: (draft) =>
          draft === null ? null : { ...draft, keyReference: secret, key: Redacted.make("") },
      }),
    ChangedDraftKeyValidity: ($, { valid }) =>
      $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, keyValid: valid }) }),
    PressedCancelDraft: ($) => $.evolve({ draft: null }),
    PressedSaveDraft: ($) => {
      const draft = $.model.draft;
      const settings = settingsOf($.queries.settings);
      if (draft === null || settings === null || draft.saving) return $.model;
      const sources = settings.usageLimitSources;
      const check = usageDraftCheck(draft, sources, messagesFor($.reads.i18n.locale));
      if (check.removed || check.urlProblem !== null || check.keyProblem !== null) {
        return $.evolve({ draft: { ...draft, attempted: true } });
      }
      const source: UsageLimitSourceConfig = {
        kind: draft.kind,
        ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
        url: check.url,
        managementKey: check.key.value,
        enabled: check.current?.enabled ?? true,
      };
      const id = draft.editing ?? usageSourceId(check.url, sources, draft.kind);
      return $.evolve({ draft: { ...draft, attempted: true, saving: true }, error: null }).run(
        SaveServerSettings.make({ patch: { usageLimitSources: { [id]: source } } }).pipe(
          agentsResult((error) =>
            UsageSourcesMessage.CompletedSaveDraft({
              name: usageSourceName(source),
              added: draft.editing === null,
              error,
            }),
          ),
        ),
      );
    },
    CompletedSaveDraft: ($, { name, added, error }) => {
      if (error !== null) {
        return $.evolve({
          error,
          draft: (draft) => (draft === null ? null : { ...draft, saving: false }),
        });
      }
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({ draft: null }).send(
        Toast.Owner,
        Toast.add({
          id: "usage-source-saved",
          variant: "success",
          title: added ? m(msg`Added ${{ name }}`) : m(msg`Saved ${{ name }}`),
          ...(added ? { description: m(msg("Its limits show in Usage → Limits.")) } : {}),
        }),
      );
    },
    PressedRemove: ($, { id }) => $.evolve({ sourceMenu: null, removing: id }),
    PressedCancelRemove: ($) => $.evolve({ removing: null }),
    PressedConfirmRemove: ($) => {
      const id = $.model.removing;
      const source =
        id === null ? undefined : settingsOf($.queries.settings)?.usageLimitSources[id];
      if (id === null || source === undefined) return $.evolve({ removing: null });
      const name = usageSourceName(source);
      return $.evolve({ removing: null }).run(
        SaveServerSettings.make({ patch: { usageLimitSources: { [id]: null } } }).pipe(
          agentsResult((error) => UsageSourcesMessage.CompletedRemove({ name, error })),
        ),
      );
    },
    CompletedRemove: ($, { name, error }) =>
      error !== null
        ? $.evolve({ error })
        : $.send(
            Toast.Owner,
            Toast.add({
              id: "usage-source-removed",
              variant: "success",
              title: messagesFor($.reads.i18n.locale)(msg`Removed ${{ name }}`),
            }),
          ),
    CompletedSave: ($, { error }) => $.evolve({ error }),
    DismissedError: ($) => $.evolve({ error: null }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const settings = settingsOf(h.queries.settings);
    const environment = AsyncResult.isSuccess(h.queries.environment)
      ? h.queries.environment.value
      : null;
    const environmentLabel = environment?.environmentLabel ?? "";
    const sources = settings?.usageLimitSources ?? {};
    const entries = Record.toEntries(sources);
    const readings = AsyncResult.isSuccess(h.queries.config)
      ? (h.queries.config.value.usageLimitSources ?? [])
      : [];
    const policy = AsyncResult.isSuccess(h.queries.settings)
      ? (h.queries.settings.value.managedPolicy ?? undefined)
      : undefined;
    const kinds = [
      { kind: "cliproxy", description: m(msg("Limits of every account a hub pools")) },
      { kind: "http", description: m(msg("Limits your own endpoint reports as JSON")) },
    ] as const;
    return h.div.class("space-y-2").children(
      Settings.Section(h, {
        id: "usage-providers",
        title: m(msg("Usage sources")),
        description: m(
          msg("Other places to read subscription limits from. They show in Usage → Limits."),
        ),
        headerAction: Menu.Root(h, {
          key: "add-usage-source",
          props: {
            open: model.addMenuOpen,
            items: kinds.map(({ kind }) => ({ value: kind, label: usageSourceKindLabel(kind, m) })),
            side: "bottom",
            align: "end",
          },
          onEmit: Menu.events(h, {
            onOpen: () => UsageSourcesMessage.ToggledAddMenu({ open: true }),
            onClose: () => UsageSourcesMessage.ToggledAddMenu({ open: false }),
            onPick: (value) =>
              UsageSourcesMessage.PressedAddSource({
                kind: value === "http" ? "http" : "cliproxy",
              }),
          }),
          view: (menu) =>
            h.div.class("contents").children(
              Button(h, {
                variant: "outline",
                size: "xs",
                element: menu.trigger({ element: h.button }),
              }).children(Icons.plus(h, 12), m(msg("Add source"))),
              Menu.Popup(h, menu).children(
                kinds.map(({ kind, description }) =>
                  Menu.Item(h, menu, { value: kind }).children(
                    LucideIcon(h, USAGE_KIND_ICONS[kind]),
                    h.span
                      .class("grid py-0.5")
                      .children(
                        h.span.children(usageSourceKindLabel(kind, m)),
                        h.span.class("text-xs text-muted-foreground").children(description),
                      ),
                  ),
                ),
              ),
            ),
        }),
        children: [
          entries.length === 0 ? Settings.Row(h, { title: m(msg("No usage sources yet")) }) : null,
          ...entries.map(([id, source]) => {
            const name = usageSourceName(source);
            return h.div.key(id).children(
              SettingsItemRow(h, m, {
                key: `usage-source-${id}`,
                icon: LucideIcon(h, USAGE_KIND_ICONS[source.kind]),
                name,
                detail: [
                  `${usageSourceKindLabel(source.kind, m)} · `,
                  h.bdi.attr("dir", "ltr").children(source.url),
                ],
                problem: source.enabled
                  ? readings.find((reading) => reading.id === id)?.error
                  : undefined,
                lock:
                  policy !== undefined && isManagedSettingPath(policy, `usageLimitSources.${id}`)
                    ? m(msg`Managed by ${{ organization: policy.organization }}.`)
                    : null,
                enabled: source.enabled,
                menuOpen: model.sourceMenu === id,
                onMenuOpen: (open) =>
                  UsageSourcesMessage.ToggledSourceMenu({ id: open ? id : null }),
                onEdit: UsageSourcesMessage.PressedEdit({ id }),
                onRemove: UsageSourcesMessage.PressedRemove({ id }),
                onToggle: UsageSourcesMessage.ToggledSource({ id, enabled: !source.enabled }),
              }),
            );
          }),
        ],
      }),
      (() => {
        const removing = model.removing === null ? undefined : sources[model.removing];
        // Mounted only while asked: a closed dialog's node would take the wrapper's spacing.
        return removing === undefined
          ? null
          : ConfirmDialog.Root(h, {
              key: "remove-usage-source",
              m,
              state: {
                open: true,
                question: {
                  title: m(msg`Remove ${{ name: usageSourceName(removing) }}?`),
                  description: m(
                    msg`Its limits no longer show in Usage. Any key stored on ${{ environment: environmentLabel }} is deleted.`,
                  ),
                  confirmLabel: m(msg("Remove")),
                  destructive: true,
                },
              },
              onConfirm: UsageSourcesMessage.PressedConfirmRemove(),
              onCancel: UsageSourcesMessage.PressedCancelRemove(),
            });
      })(),
      model.draft === null
        ? null
        : UsageSourceDialog(h, m, model.draft, sources, environmentLabel, environment),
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

interface SettingsItemOptions<M> {
  readonly key: string;
  readonly icon: View.Input<M>;
  readonly name: string;
  readonly detail: View.Input<M>;
  /** Why the server could not read it. */
  readonly problem?: string | undefined;
  /** Why an administrator's policy keeps it as it is. */
  readonly lock?: string | null | undefined;
  readonly enabled: boolean;
  readonly menuOpen: boolean;
  /** Between Edit and Remove, as apps/web's `menuItems`. */
  readonly menuItems?: ReadonlyArray<{
    readonly value: string;
    readonly label: string;
    readonly onPick: M;
  }>;
  readonly onMenuOpen: (open: boolean) => M;
  readonly onEdit: M;
  readonly onRemove: M;
  readonly onToggle: M;
}

/** apps/web's SettingsItemRow: one saved connection, its More actions menu and its switch. */
const SettingsItemRow = <M>(h: Html.H<M>, m: Messages, options: SettingsItemOptions<M>) =>
  h.div
    .attr("data-slot", "settings-row")
    .class("flex items-center gap-3 px-3 py-3 sm:px-4")
    .children(
      h.span
        .class("flex size-5 shrink-0 items-center justify-center text-muted-foreground")
        .children(options.icon),
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.h3
            .attr("dir", textDirection(options.name))
            .class("truncate text-sm font-medium text-foreground")
            .children(options.name),
          h.p.class("truncate text-xs text-muted-foreground").children(options.detail),
          options.problem ? h.p.class("text-xs text-destructive").children(options.problem) : null,
        ),
      SettingsItemControls(h, m, options),
    );

const SettingsItemControls = <M>(h: Html.H<M>, m: Messages, options: SettingsItemOptions<M>) => {
  const controls = h.div.class("flex shrink-0 items-center gap-2").children(
    Menu.Root(h, {
      key: `${options.key}-menu`,
      props: {
        open: options.menuOpen,
        items: [
          { value: "edit", label: m(msg("Edit")) },
          ...(options.menuItems ?? []).map(({ value, label }) => ({ value, label })),
          { value: "remove", label: m(msg("Remove")) },
        ],
        side: "bottom",
        align: "end",
      },
      onEmit: Menu.events(h, {
        onOpen: () => options.onMenuOpen(true),
        onClose: () => options.onMenuOpen(false),
        onPick: (value) =>
          value === "edit"
            ? options.onEdit
            : value === "remove"
              ? options.onRemove
              : options.menuItems?.find((item) => item.value === value)?.onPick,
      }),
      view: (menu) =>
        h.div.class("contents").children(
          Tooltip.Trigger(h, {
            key: `${options.key}-menu-tip`,
            label: m(msg("More actions")),
            render: (trigger) =>
              Button(h, {
                variant: "ghost-muted",
                size: "icon-sm",
                element: menu.trigger({ element: trigger(h.button) }),
              })
                .attr("aria-label", m(msg`More actions for ${{ name: options.name }}`))
                .children(LucideIcon(h, EllipsisVertical)),
          }),
          Menu.Popup(h, menu).children(
            Menu.Item(h, menu, { value: "edit" })
              .key("edit")
              .children(m(msg("Edit"))),
            (options.menuItems ?? []).map((item) =>
              Menu.Item(h, menu, { value: item.value }).key(item.value).children(item.label),
            ),
            Menu.Item(h, menu, { value: "remove", variant: "destructive" })
              .key("remove")
              .children(m(msg("Remove"))),
          ),
        ),
    }),
    Switch(h, {
      checked: options.enabled,
      label: m(msg`Enable ${{ name: options.name }}`),
      onToggle: options.onToggle,
    }),
  );
  return options.lock
    ? Settings.InertControl(h, { control: controls, reason: options.lock, label: options.name })
    : controls;
};

/** apps/web's UsageLimitSourceDialog: adds a source of a kind, or edits a saved one. */
const UsageSourceDialog = (
  h: Html.H<UsageMsg>,
  m: Messages,
  draft: UsageSourceDraft,
  sources: ServerSettings["usageLimitSources"],
  environmentLabel: string,
  environment: AgentsEnvironment | null,
) => {
  const http = draft.kind === "http";
  const check = usageDraftCheck(draft, sources, m);
  const saved = draft.editing === null ? undefined : sources[draft.editing];
  const keyLabel = http ? m(msg("Bearer token (optional)")) : m(msg("Management key"));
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
              saved !== undefined
                ? m(msg`Edit ${{ name: usageSourceName(saved) }}`)
                : http
                  ? m(msg("Add an HTTP quota source"))
                  : m(msg("Add a CLIProxyAPI hub")),
            ),
            Dialog.Description(h, dialog).children(
              http
                ? m(
                    msg`Shows the limits an endpoint reports. ${{ environment: environmentLabel }} reads it and stores the token.`,
                  )
                : m(
                    msg`Shows the limits of every Codex, Claude, and Grok account the hub pools. ${{ environment: environmentLabel }} reads it and stores the key.`,
                  ),
            ),
          ),
          Dialog.Panel(h).children(
            h.form
              .class("grid gap-4")
              .attr("novalidate", "")
              .on("submit", () => UsageSourcesMessage.PressedSaveDraft(), { preventDefault: true })
              .children(
                DialogField(h, {
                  label: http ? m(msg("Endpoint URL")) : m(msg("Hub URL")),
                  value: draft.url,
                  placeholder: http
                    ? "https://example.com/quota.json"
                    : "https://hub.example.ts.net:8318",
                  autofocus: true,
                  disabled: draft.saving,
                  dir: "ltr",
                  problem: draft.attempted ? check.urlProblem : null,
                  onInput: (value) => UsageSourcesMessage.ChangedDraftUrl({ value }),
                }),
                h.div.class("grid gap-1.5").children(
                  SecretField(h, {
                    key: "usage-source-key",
                    label: keyLabel,
                    value: draft.keyReference ?? Redacted.value(draft.key),
                    configured: check.key.stored,
                    disabled: draft.saving,
                    environment,
                    onValue: (value) =>
                      UsageSourcesMessage.ChangedDraftKey({ value: Redacted.make(value) }),
                    onSecret: (secret) => UsageSourcesMessage.ChangedDraftKeyReference({ secret }),
                    onValidity: (valid) => UsageSourcesMessage.ChangedDraftKeyValidity({ valid }),
                  }),
                  draft.attempted && check.keyProblem !== null
                    ? FieldProblem(h, check.keyProblem)
                    : check.key.leftBehind &&
                        draft.keyReference === null &&
                        Redacted.value(draft.key) === ""
                      ? h.p
                          .class("text-xs text-muted-foreground")
                          .children(usageSourceKeyNote(draft.kind, m))
                      : null,
                ),
                DialogField(h, {
                  label: m(msg("Name (optional)")),
                  value: draft.label,
                  placeholder:
                    usageSourceUrlProblem(check.url) === null
                      ? usageSourceName({ url: check.url })
                      : m(msg("If empty, uses the host name")),
                  disabled: draft.saving,
                  dir: "auto",
                  onInput: (value) => UsageSourcesMessage.ChangedDraftLabel({ value }),
                }),
                check.removed
                  ? FieldProblem(h, m(msg("This usage source no longer exists.")))
                  : null,
                h.button.attr("type", "submit").attr("hidden", ""),
              ),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: "ghost",
              onPress: UsageSourcesMessage.PressedCancelDraft(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              disabled: draft.saving || check.removed,
              onPress: UsageSourcesMessage.PressedSaveDraft(),
            })
              .attr("aria-busy", draft.saving ? "true" : "false")
              .children(
                draft.saving ? Spinner(h, { resolve: m }) : null,
                draft.editing === null
                  ? draft.saving
                    ? m(msg("Adding"))
                    : m(msg("Add source"))
                  : draft.saving
                    ? m(msg("Saving"))
                    : m(msg("Save")),
              ),
          ),
        ],
      }),
  });
};

/** apps/web's FieldProblem: what is wrong with the field above it. */
const FieldProblem = <M>(h: Html.H<M>, problem: string) =>
  h.p.attr("role", "alert").class("text-xs text-destructive").children(problem);

/** apps/web's `Label` over a `SecretSourceInput`: a typed key, or a secret provider's reference. */
const SecretField = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly ariaLabel?: string | undefined;
    readonly value: string | SecretReference;
    readonly configured?: boolean | undefined;
    readonly disabled?: boolean | undefined;
    readonly autofocus?: boolean | undefined;
    readonly environment: AgentsEnvironment | null;
    readonly onValue: (value: string) => M;
    readonly onSecret: (secret: SecretReference | null) => M;
    readonly onValidity: (valid: boolean) => M;
  },
) =>
  h.div.class("grid gap-1.5").children(
    h.label
      .attr("for", options.key)
      .class("inline-flex items-center gap-2 text-sm/4 font-medium text-foreground")
      .children(options.label),
    SecretSourceInput(h, {
      key: options.key,
      props: {
        id: options.key,
        label: options.ariaLabel ?? options.label,
        value: options.value,
        sources: options.environment?.secretSources ?? [],
        canCheck: options.environment?.secretSourceCheck ?? false,
        configured: options.configured === true,
        disabled: options.disabled === true,
        // apps/web's dialog fields leave the input at its default size.
        size: "default",
        autofocus: options.autofocus === true,
      },
      onEmit: {
        ChangedValue: ({ value }) => options.onValue(value),
        CommittedValue: ({ value }) => options.onValue(value),
        ChangedSecret: ({ secret }) => options.onSecret(secret),
        ChangedValidity: ({ valid }) => options.onValidity(valid),
      },
    }),
  );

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
    readonly dir?: "auto" | "ltr" | undefined;
    readonly problem?: string | null | undefined;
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
          .attr("dir", options.dir)
          .attr("autocomplete", "off")
          .attr("spellcheck", "false")
          .attr("autofocus", options.autofocus === true ? "" : undefined)
          .attr("aria-invalid", options.problem ? "true" : undefined),
        options.problem ? FieldProblem(h, options.problem) : null,
      ),
  });

const GeneratorDraft = Schema.Struct({
  editingId: Schema.NullOr(ProviderInstanceId),
  preset: Schema.String,
  baseUrl: Schema.String,
  label: Schema.String,
  apiKey: Schema.String,
  /** A secret provider's reference picked instead of a typed key. */
  apiKeyReference: Schema.NullOr(SecretReference),
  keyValid: Schema.Boolean,
  step: Schema.Number,
  checking: Schema.Boolean,
  checkError: Schema.NullOr(Schema.String),
  /** Fixed once saved, so editing the form again after Back updates the same generator. */
  savedId: Schema.NullOr(ProviderInstanceId),
  modelCount: Schema.Number,
  /** Connect was pressed, so the form's problems show. */
  attempted: Schema.Boolean,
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
  ChangedDraftApiKeyReference: { secret: Schema.NullOr(SecretReference) },
  ChangedDraftKeyValidity: { valid: Schema.Boolean },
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
  CompletedRemove: { name: Schema.String, error: Schema.NullOr(Schema.String) },
  PressedShowModels: { id: ProviderInstanceId },
  PressedCloseModels: {},
  ChangedModelsQuery: { query: Schema.String },
  PressedRefreshModels: {},
  CompletedRefreshModels: { error: Schema.NullOr(Schema.String) },
  RequestedOpenMenu: { id: ProviderInstanceId },
  RequestedCloseMenu: {},
  PickedMenuItem: { id: ProviderInstanceId, value: Schema.String },
  PickedTaskModel: { task: Schema.String, instanceId: ProviderInstanceId, model: Schema.String },
  PressedTestTask: { task: Schema.String },
  CompletedTestTask: {
    task: Schema.String,
    key: Schema.String,
    error: Schema.NullOr(Schema.String),
  },
  CompletedSave: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});
type GeneratorMsg = typeof TextGeneratorsMessage.Type;
const saveGenerators = saveWith((error) => TextGeneratorsMessage.CompletedSave({ error }));
const decodeTextGenerator = Schema.decodeUnknownOption(TextGeneratorConfig);

/** Another client or an agent removed the saved generator; saving would add it back. */
const draftRemoved = (draft: GeneratorDraft, settings: ServerSettings) =>
  draft.savedId !== null && !Object.hasOwn(settings.textGenerators, draft.savedId);

/** Older servers reject `{ update }`; they keep the plain upsert they always took. */
const generatorEntry = (
  config: TextGeneratorConfig,
  update: boolean,
  environment: AgentsEnvironment | null,
) => (update && environment?.textGeneratorUpdates === true ? { update: config } : config);

const brandIcon = <M>(h: Html.H<M>, brand: string, displayName: string) =>
  ProviderIcon(h, { driver: brand, displayName, size: 20 });

/** The draft's config and what keeps it from saving; apps/web's TextGeneratorWizard rules. */
function draftForm(draft: GeneratorDraft, settings: ServerSettings, resolve: Messages) {
  const existing = draft.editingId === null ? undefined : settings.textGenerators[draft.editingId];
  const preset =
    TEXT_GENERATOR_PRESETS.find((candidate) => candidate.id === draft.preset) ??
    TEXT_GENERATOR_PRESETS[0]!;
  // The live entry, which also covers one this wizard just added and Back returned to.
  const current =
    draft.savedId !== null && Object.hasOwn(settings.textGenerators, draft.savedId)
      ? settings.textGenerators[draft.savedId]
      : undefined;
  const key = secretForUrl(
    current === undefined ? null : { url: current.baseUrl, secret: current.apiKey },
    draft.baseUrl.trim(),
    draft.apiKeyReference ?? draft.apiKey.trim(),
  );
  const keyRequired = existing === undefined && preset.id !== "custom";
  const config = Option.getOrNull(
    decodeTextGenerator({
      kind: existing?.kind ?? preset.kind,
      ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
      baseUrl: draft.baseUrl.trim(),
      apiKey: key.value,
      enabled: current?.enabled ?? existing?.enabled ?? true,
    }),
  );
  return {
    existing,
    preset,
    key,
    keyRequired,
    config,
    urlProblem: config === null ? resolve(msg("Enter an http:// or https:// address.")) : null,
    keyProblem: !draft.keyValid
      ? resolve(msg("Enter a valid secret reference."))
      : textGeneratorKeyProblem(key, keyRequired, resolve),
  };
}

/** "instanceId model" pairs a text task can use, from providers and listed generator models. */
type TaskKey = (typeof TASKS)[number]["key"];

const taskPatch = (task: TaskKey, selection: ModelSelection): Patch =>
  task === "textGenerationModelSelection"
    ? { textGenerationModelSelection: selection }
    : task === "sourceControlWriterModelSelection"
      ? { sourceControlWriterModelSelection: selection }
      : { speechPostProcessingModelSelection: selection };

/**
 * apps/web's useTextGenerationTargets for the wizard's pickers: providers that write text, then
 * each enabled generator with the models its API lists (and any model a task already uses).
 */
function taskModels(
  environment: AgentsEnvironment | null,
  settings: ServerSettings,
  generatorModels: ReadonlyArray<{
    readonly id: ProviderInstanceId;
    readonly models: ReadonlyArray<{ id: string; name: string }>;
  }>,
  selections: ReadonlyArray<ModelSelection>,
  resolve: Messages,
): ReadonlyArray<DataModelOption> {
  const providers = (environment?.providers ?? [])
    .filter(
      (provider) =>
        provider.enabled &&
        provider.supportsTextGeneration !== false &&
        !Object.hasOwn(settings.textGenerators, provider.instanceId),
    )
    .flatMap((provider) =>
      provider.models.map((model): DataModelOption => ({
        provider: provider.instanceId,
        providerLabel:
          provider.displayName ?? providerDefinition(provider.driver)?.label ?? provider.driver,
        model: model.slug,
        modelLabel: model.name,
        supportsTextGeneration: true,
        descriptors: [],
        driver: provider.driver,
        providerHealthy: provider.status === "ready",
        isCustom: model.isCustom,
      })),
    );
  const generators = Record.toEntries(settings.textGenerators)
    .filter(([, config]) => config.enabled)
    .flatMap(([id, config]) => {
      const listed = generatorModels.find((entry) => entry.id === id)?.models ?? [];
      const selected = selections
        .filter((selection) => selection.instanceId === id)
        .map((selection) => selection.model)
        .filter((model) => !listed.some((entry) => entry.id === model));
      const label = textGeneratorDisplayName(config, resolve);
      return [...listed, ...selected.map((model) => ({ id: model, name: model }))].map(
        (model): DataModelOption => ({
          provider: id,
          providerLabel: label,
          model: model.id,
          modelLabel: model.name,
          supportsTextGeneration: true,
          descriptors: [],
          driver: textGeneratorBrand(config),
          providerHealthy: true,
        }),
      );
    });
  return [...providers, ...generators];
}

const newDraft = (
  fields: Pick<GeneratorDraft, "editingId" | "preset" | "baseUrl" | "label">,
  apiKeyReference: SecretReference | null = null,
): GeneratorDraft => ({
  ...fields,
  apiKey: "",
  apiKeyReference,
  keyValid: true,
  step: 0,
  checking: false,
  checkError: null,
  savedId: fields.editingId,
  modelCount: 0,
  attempted: false,
});

const editDraft = (id: ProviderInstanceId, config: TextGeneratorConfig) =>
  newDraft(
    {
      editingId: id,
      preset:
        TEXT_GENERATOR_PRESETS.find(
          (candidate) => candidate.baseUrl === config.baseUrl && candidate.kind === config.kind,
        )?.id ?? "custom",
      baseUrl: config.baseUrl,
      label: config.label ?? "",
    },
    isSecretReference(config.apiKey) ? config.apiKey : null,
  );

export const TextGeneratorsModel = Schema.Struct({
  draft: Schema.NullOr(GeneratorDraft),
  removing: Schema.NullOr(ProviderInstanceId),
  /** The generator whose models dialog is open. */
  showingModels: Schema.NullOr(ProviderInstanceId),
  modelsQuery: Schema.String,
  refreshingModels: Schema.Boolean,
  /** The generator whose "More actions" menu is open. */
  menu: Schema.NullOr(ProviderInstanceId),
  /** Tasks whose model is answering a test prompt. */
  testing: Schema.Array(Schema.String),
  /** Each task's last test, keyed by the "instance:model" it tried. */
  testResults: Schema.Record(
    Schema.String,
    Schema.Struct({ key: Schema.String, error: Schema.NullOr(Schema.String) }),
  ),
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
  testing: [],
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
    testing: [],
    testResults: {},
    error: null,
  }),
  update: {
    PressedAdd: ($) =>
      $.evolve({
        draft: newDraft({
          editingId: null,
          preset: "openai",
          baseUrl: TEXT_GENERATOR_PRESETS[0]?.baseUrl ?? "",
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
            : { ...draft, preset, baseUrl: found.baseUrl, checkError: null, attempted: false },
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
    ChangedDraftApiKeyReference: ($, { secret }) =>
      $.evolve({
        draft: (draft) =>
          draft === null || draft.checking
            ? draft
            : { ...draft, apiKeyReference: secret, apiKey: "", checkError: null },
      }),
    ChangedDraftKeyValidity: ($, { valid }) =>
      $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, keyValid: valid }) }),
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
      if (
        draft === null ||
        draft.checking ||
        settings === null ||
        environment === null ||
        draftRemoved(draft, settings)
      )
        return $.model;
      const form = draftForm(draft, settings, messagesFor($.reads.i18n.locale));
      if (form.config === null || form.keyProblem !== null)
        return $.evolve({ draft: { ...draft, attempted: true } });
      const config = Redacted.make(form.config);
      const id =
        draft.savedId ?? nextTextGeneratorId(draft.preset, settings, environment.providers);
      return $.evolve({
        draft: { ...draft, attempted: true, checking: true, checkError: null },
      }).run(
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
      // A removal can land during the check.
      const settings = settingsOf($.queries.settings);
      if (settings === null || draftRemoved(draft, settings))
        return $.evolve({ draft: { ...draft, checking: false } });
      const environment = AsyncResult.isSuccess($.queries.environment)
        ? $.queries.environment.value
        : null;
      const entry = generatorEntry(Redacted.value(config), draft.savedId !== null, environment);
      // Pickers leave out a generator that is off, so there is nothing to switch to it.
      if (!Redacted.value(config).enabled) {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ draft: null })
          .run(saveGenerators({ textGenerators: { [id]: entry } }))
          .send(
            Toast.Owner,
            Toast.add({
              id: "text-generator-saved",
              variant: "success",
              title: m(msg`Saved ${{ name: textGeneratorDisplayName(Redacted.value(config), m) }}`),
            }),
          );
      }
      return $.evolve({
        draft: { ...draft, checking: false, savedId: id, modelCount, step: 1 },
      }).run(saveGenerators({ textGenerators: { [id]: entry } }));
    },
    ToggledGenerator: ($, { id, enabled }) => {
      const config = settingsOf($.queries.settings)?.textGenerators[id];
      const environment = AsyncResult.isSuccess($.queries.environment)
        ? $.queries.environment.value
        : null;
      return config
        ? $.run(
            saveGenerators({
              textGenerators: { [id]: generatorEntry({ ...config, enabled }, true, environment) },
            }),
          )
        : $.model;
    },
    PressedRemove: ($, { id }) => $.evolve({ removing: id }),
    PressedCancelRemove: ($) => $.evolve({ removing: null }),
    PressedConfirmRemove: ($) => {
      const id = $.model.removing;
      const config = id === null ? undefined : settingsOf($.queries.settings)?.textGenerators[id];
      if (id === null || config === undefined) return $.evolve({ removing: null });
      const name = textGeneratorDisplayName(config, messagesFor($.reads.i18n.locale));
      return $.evolve({ removing: null }).run(
        SaveServerSettings.make({ patch: { textGenerators: { [id]: null } } }).pipe(
          agentsResult((error) => TextGeneratorsMessage.CompletedRemove({ name, error })),
        ),
      );
    },
    CompletedRemove: ($, { name, error }) =>
      error !== null
        ? $.evolve({ error })
        : $.send(
            Toast.Owner,
            Toast.add({
              id: "text-generator-removed",
              variant: "success",
              title: messagesFor($.reads.i18n.locale)(msg`Removed ${{ name }}`),
            }),
          ),
    PressedShowModels: ($, { id }) => $.evolve({ menu: null, showingModels: id, modelsQuery: "" }),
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
            : `${m(msg`Couldn't load ${{ name: config ? textGeneratorDisplayName(config, m) : "" }} models`)}: ${error}`,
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
    PickedTaskModel: ($, { task, instanceId, model }) => {
      const settings = settingsOf($.queries.settings);
      const key = TASKS.find((entry) => entry.key === task)?.key;
      return settings && key
        ? $.run(
            saveGenerators(
              taskPatch(
                key,
                pickModelSelection(
                  settings[key] ?? settings.textGenerationModelSelection,
                  instanceId,
                  model,
                ),
              ),
            ),
          )
        : $.model;
    },
    PressedTestTask: ($, { task }) => {
      const settings = settingsOf($.queries.settings);
      const key = TASKS.find((entry) => entry.key === task)?.key;
      if (!settings || !key || $.model.testing.includes(task)) return $.model;
      const selection = settings[key] ?? settings.textGenerationModelSelection;
      // Only a text generator's model can be tried cheaply; agents start a whole session.
      if (!Object.hasOwn(settings.textGenerators, selection.instanceId)) return $.model;
      const testKey = `${selection.instanceId}:${selection.model}`;
      return $.evolve({ testing: (testing) => [...testing, task] }).run(
        TestTextGeneratorModel.make({ id: selection.instanceId, model: selection.model }).pipe(
          Command.match({
            onSuccess: () =>
              TextGeneratorsMessage.CompletedTestTask({ task, key: testKey, error: null }),
            onFailure: (error) =>
              TextGeneratorsMessage.CompletedTestTask({
                task,
                key: testKey,
                error:
                  thrownErrorMessage("cause" in error ? error.cause : error) ??
                  mSource(msg("The environment request failed.")),
              }),
          }),
        ),
      );
    },
    CompletedTestTask: ($, { task, key, error }) =>
      $.evolve({
        testing: (testing) => testing.filter((entry) => entry !== task),
        testResults: (results) => ({ ...results, [task]: { key, error } }),
      }),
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
    const policy = AsyncResult.isSuccess(h.queries.settings)
      ? (h.queries.settings.value.managedPolicy ?? undefined)
      : undefined;
    const generatorModels = generatorIds.flatMap((id, index) => {
      const result = h.queries.models[index]?.result;
      return result && AsyncResult.isSuccess(result) ? [{ id, models: result.value }] : [];
    });
    const selections = TASKS.map(
      (task) => settings[task.key] ?? settings.textGenerationModelSelection,
    );
    const models = taskModels(environment, settings, generatorModels, selections, m);
    // apps/web's TextGenerationTaskPicker: label and status, model picker, Test.
    const taskRow = (task: (typeof TASKS)[number]) => {
      const own = settings[task.key];
      const selection = own ?? settings.textGenerationModelSelection;
      const testable = Object.hasOwn(settings.textGenerators, selection.instanceId);
      const testKey = `${selection.instanceId}:${selection.model}`;
      const result = model.testResults[task.key];
      const shown = result?.key === testKey ? result : null;
      const testing = model.testing.includes(task.key);
      return [
        h.div
          .key(`${task.key}:label`)
          .class("grid min-w-0 gap-0.5 pe-2")
          .children(
            h.span.class("text-sm").children(m(task.label)),
            shown?.error
              ? h.span.attr("role", "alert").class("text-xs text-destructive").children(shown.error)
              : shown
                ? h.span
                    .attr("role", "status")
                    .class("text-xs text-muted-foreground")
                    .children(m(msg`${{ model: selection.model }} answered. It works.`))
                : own === null
                  ? h.span
                      .class("text-xs text-muted-foreground")
                      .children(m(msg("Follows the text generation model")))
                  : null,
          ),
        h.div
          .key(`${task.key}:picker`)
          .class("justify-self-end")
          .children(
            DataModelPicker(h, {
              key: `task:${task.key}`,
              props: {
                label: m(task.label),
                value: { instanceId: selection.instanceId, model: selection.model },
                models,
                optionValues: [],
                showOptions: false,
                optionsLabel: m(task.label),
              },
              onEmit: {
                PickedModel: ({ instanceId, model: picked }) =>
                  TextGeneratorsMessage.PickedTaskModel({
                    task: task.key,
                    instanceId,
                    model: picked,
                  }),
                ChangedOptions: () => undefined,
              },
            }),
          ),
        h.div
          .key(`${task.key}:test`)
          .class("justify-self-end")
          .children(
            testable
              ? Button(h, {
                  variant: "outline",
                  size: "xs",
                  disabled: testing,
                  onPress: TextGeneratorsMessage.PressedTestTask({ task: task.key }),
                })
                  .attr("aria-busy", testing ? "true" : "false")
                  .children(
                    // Keeps the label's width while testing, so the row never reflows.
                    h.span
                      .class("relative")
                      .children(
                        h.span.class(testing ? "invisible" : "").children(m(msg("Test"))),
                        testing
                          ? h.span
                              .class("absolute inset-0 flex items-center justify-center")
                              .children(Spinner(h))
                          : null,
                      ),
                  )
              : null,
          ),
      ];
    };
    return h.div.class("space-y-2").children(
      Settings.Section(h, {
        id: "text-generators",
        title: m(msg("Text generators")),
        description: m(
          msg(
            "Model APIs that write thread titles, commit messages, and other short text without starting a coding agent.",
          ),
        ),
        headerAction: Button(h, {
          variant: "outline",
          size: "xs",
          onPress: TextGeneratorsMessage.PressedAdd(),
        }).children(Icons.plus(h, 12), m(msg("Add generator"))),
        children: [
          generatorIds.length === 0
            ? Settings.Row(h, { title: m(msg("No text generators yet")) })
            : null,
          ...generatorIds.map((id) => {
            const config = settings.textGenerators[id]!;
            const name = textGeneratorDisplayName(config, m);
            return h.div.key(id).children(
              SettingsItemRow(h, m, {
                key: `generator-${id}`,
                icon: brandIcon(h, textGeneratorBrand(config), name),
                name,
                detail: h.bdi
                  .attr("dir", "ltr")
                  .children(config.baseUrl.replace(/^https?:\/\//, "")),
                lock:
                  policy !== undefined && isManagedSettingPath(policy, `textGenerators.${id}`)
                    ? m(msg`Managed by ${{ organization: policy.organization }}.`)
                    : null,
                enabled: config.enabled,
                menuOpen: model.menu === id,
                menuItems: config.enabled
                  ? [
                      {
                        value: "models",
                        label: m(msg("Show models")),
                        onPick: TextGeneratorsMessage.PressedShowModels({ id }),
                      },
                    ]
                  : [],
                onMenuOpen: (open) =>
                  open
                    ? TextGeneratorsMessage.RequestedOpenMenu({ id })
                    : TextGeneratorsMessage.RequestedCloseMenu(),
                onEdit: TextGeneratorsMessage.PickedMenuItem({ id, value: "edit" }),
                onRemove: TextGeneratorsMessage.PickedMenuItem({ id, value: "remove" }),
                onToggle: TextGeneratorsMessage.ToggledGenerator({ id, enabled: !config.enabled }),
              }),
            );
          }),
        ],
      }),
      model.draft ? GeneratorWizard(h, model.draft, settings, environment, m, taskRow) : null,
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
                        title: m(
                          msg`Remove ${{ name: textGeneratorDisplayName(removingConfig, m) }}?`,
                        ),
                        description: m(
                          msg`Anything set to use it falls back to the text generation model. Any key stored on ${{ environment: environment?.environmentLabel ?? "" }} is deleted.`,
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
          : GeneratorModelsDialog(h, m, textGeneratorDisplayName(config, m), result, model);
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
                  ? "bg-card text-foreground shadow-xs ring-1 ring-inset ring-black/5 hover:bg-card dark:shadow-none dark:ring-white/5 forced-colors:bg-[Highlight]! forced-colors:text-[HighlightText]! forced-colors:forced-color-adjust-none forced-colors:[&_*]:text-[HighlightText]! forced-colors:[&_*]:bg-transparent!"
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
  environment: AgentsEnvironment | null,
  m: Messages,
  taskRow: (task: (typeof TASKS)[number]) => ReadonlyArray<View.Input<GeneratorMsg>>,
) => {
  const { existing, preset, key, keyRequired, config, urlProblem, keyProblem } = draftForm(
    draft,
    settings,
    m,
  );
  const showBaseUrl =
    existing === undefined
      ? preset.id === "custom"
      : !["openai", "anthropic", "openrouter"].includes(textGeneratorBrand(existing));
  const name = config ? textGeneratorDisplayName(config, m) : m(preset.label);
  const removed = draftRemoved(draft, settings);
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
                ? m(msg`Edit ${{ name: textGeneratorDisplayName(existing, m) }}`)
                : m(msg("Add a text generator")),
            ),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "Writes thread titles, commit messages, and other short text without starting a coding agent. Your API key is stored on this environment.",
                ),
              ),
            ),
            existing?.enabled === false ? null : GeneratorSteps(h, m, draft.step),
          ),
          Dialog.Panel(h, { variant: "wizard" }).children(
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
                                            "flex flex-col items-center gap-2 rounded-lg border bg-background px-2 py-3 text-sm text-muted-foreground outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-checked:border-primary data-checked:bg-primary/5 data-checked:font-medium data-checked:text-foreground data-checked:ring-1 data-checked:ring-primary data-checked:ring-inset data-checked:hover:bg-primary/5 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:data-checked:outline-2 forced-colors:data-checked:outline-solid forced-colors:data-checked:-outline-offset-2 forced-colors:data-checked:focus-visible:outline-4 forced-colors:data-checked:focus-visible:outline-double forced-colors:data-checked:focus-visible:-outline-offset-4",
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
                          dir: "ltr",
                          problem: draft.attempted ? urlProblem : null,
                          onInput: (value) =>
                            TextGeneratorsMessage.ChangedDraftField({ field: "baseUrl", value }),
                        })
                      : null,
                    SecretField(h, {
                      key: "text-generator-key",
                      label: keyRequired ? m(msg("API key")) : m(msg("API key (optional)")),
                      ariaLabel: m(msg("API key")),
                      value: draft.apiKeyReference ?? draft.apiKey,
                      configured: key.stored,
                      disabled: draft.checking,
                      autofocus: existing === undefined && preset.id !== "custom",
                      environment,
                      onValue: (value) =>
                        TextGeneratorsMessage.ChangedDraftApiKey({ value: Redacted.make(value) }),
                      onSecret: (secret) =>
                        TextGeneratorsMessage.ChangedDraftApiKeyReference({ secret }),
                      onValidity: (valid) =>
                        TextGeneratorsMessage.ChangedDraftKeyValidity({ valid }),
                    }),
                    draft.attempted && keyProblem !== null
                      ? FieldProblem(h, keyProblem)
                      : key.leftBehind && draft.apiKey === "" && draft.apiKeyReference === null
                        ? h.p
                            .class("-mt-2.5 text-xs text-muted-foreground")
                            .children(textGeneratorKeyNote(m))
                        : null,
                    DialogField(h, {
                      label: m(msg("Name (optional)")),
                      value: draft.label,
                      placeholder: existing
                        ? textGeneratorDisplayName(existing, m)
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
                    removed
                      ? h.p
                          .attr("role", "alert")
                          .class("text-sm text-destructive")
                          .children(m(msg("This text generator no longer exists.")))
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
                  // One grid for all rows, so pickers and Test buttons line up in columns.
                  h.div
                    .class("grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-4")
                    .children(...TASKS.flatMap(taskRow)),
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
                    variant: "ghost",
                    disabled: draft.checking,
                    onPress: TextGeneratorsMessage.PressedCancelDraft(),
                  }).children(m(msg("Cancel"))),
                  Button(h, {
                    disabled: draft.checking || removed,
                    onPress: TextGeneratorsMessage.PressedConnect(),
                  })
                    .attr("aria-busy", draft.checking ? "true" : "false")
                    .children(
                      draft.checking
                        ? m(msg("Connecting"))
                        : existing === undefined
                          ? m(msg("Connect"))
                          : existing.enabled
                            ? m(msg("Save and continue"))
                            : m(msg("Save")),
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
  ToggledAutoUpdate: { enabled: Schema.Boolean },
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
    ToggledAutoUpdate: ($, { enabled }) =>
      settingsOf($.queries.settings) === null
        ? $.model
        : $.run(saveAdvanced({ autoUpdateProviders: enabled })),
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
    const canManageProviders =
      AsyncResult.isSuccess(h.queries.settings) && h.queries.settings.value.canManageProviders;
    return h.div.class("space-y-2").children(
      Settings.Section(h, {
        title: m(msg("Advanced")),
        children: [
          Settings.Row(h, {
            id: "provider-auto-update",
            title: m(msg("Automatically update provider CLIs")),
            description: m(
              msg(
                "Install newer provider CLIs when no agent is working. Needs provider update checks; pinned or manually installed CLIs are left alone.",
              ),
            ),
            control: Switch(h, {
              checked: settings.autoUpdateProviders,
              disabled: !canManageProviders,
              label: m(msg("Automatically update provider CLIs")),
              onCheckedChange: (enabled) => AdvancedMessage.ToggledAutoUpdate({ enabled }),
            }),
          }),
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
                    NumberField.Group(h, numberField, {
                      label: m(msg("Provider health check interval in seconds")),
                      decreaseLabel: m(msg("Decrease provider health check interval")),
                      increaseLabel: m(msg("Increase provider health check interval")),
                      size: "sm",
                      resolve: m,
                    }),
                  ),
              }),
              h.span
                .class("text-xs text-muted-foreground")
                .children(
                  m(msg`${plural({ count: seconds }, { one: "second", other: "seconds" })}`),
                ),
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
                // A server from before modes has only the on/off switch, so it can't store "Never".
                disabled: mode.value === "off" && !readsIdleCompactionModes(settings),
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

/** The Commands these sections run; Providers settings provides them with its own. */
export const AgentsProviderSectionsLayers = [
  SaveServerSettings.layer,
  CheckTextGenerator.layer,
  RefreshTextGeneratorModels.layer,
  TestTextGeneratorModel.layer,
] as const;
