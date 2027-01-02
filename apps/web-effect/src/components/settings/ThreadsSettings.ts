import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  DEFAULT_SNOOZE_PRESETS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MAX_SNOOZE_PRESET_MINUTES,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  type ResponseStreamingMode,
} from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import {
  dataSettingsSubscription,
  PendingPatches,
  settledWrite,
  withPendingPatches,
} from "./dataServerSettings.ts";
import { DataModelPicker, type DataModelOptionValue } from "./DataModelPicker.ts";
import {
  ENVIRONMENT_WIDE_NOTE,
  EnvironmentRow,
  projectScopeMembers,
  scopedDataSettings,
  scopedWrite,
} from "./DataProjectScope.ts";
import {
  adoptSnoozeRows,
  clampAmount,
  EMPTY_SNOOZE_ROWS,
  nextSnoozeCandidate,
  reconcileSnoozeRows,
  rememberKind,
  rowUnit,
  sameSnoozeChoices,
  snoozeRowIndex,
  SnoozePresetList,
  SnoozeRows,
  sortSnoozeRows,
  UNIT_MINUTES,
  withWhen,
  writeSnoozeRows,
  type DurationUnit,
} from "./DataSnoozeEditor.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { type FoldTargets, foldsHoldingTarget, openFoldsOnSearchJump } from "./searchFallbacks.ts";
import { Alert, Input, Settings, Switch, Textarea } from "../../ui/index.ts";
import { msg } from "gt-i18n";
import { resolvePastedPath } from "@t3tools/shared/path";
import type { Marked } from "@t3tools/client-runtime/errors";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";

const DraftKey = Schema.Literals([
  "addProjectBaseDirectory",
  "threadTitleInstructions",
  "sidebarAutoSettleAfterDays",
]);
type DraftKey = typeof DraftKey.Type;

const SnoozeUnitSchema = Schema.Literals(["minutes", "hours", "days"]);
const OptionValues = Schema.Array(
  Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
);
const ModelSlot = Schema.Literals(["default", "fallback", "text"]);
type ModelSlot = typeof ModelSlot.Type;

export const ThreadsSettingsModel = Schema.Struct({
  settings: Schema.NullOr(SettingsDataApi.DataServerSettings),
  pendingPatches: PendingPatches,
  error: Schema.NullOr(Schema.String),
  drafts: Schema.Record(Schema.String, Schema.String),
  snooze: SnoozeRows,
  models: Schema.Array(SettingsDataApi.DataModelOption),
  /** The text generation section's Advanced fold. */
  advancedOpen: Schema.Boolean,
  /** When the server last answered, which snooze rows are ordered from. */
  now: Schema.Number,
});
export type ThreadsSettingsModel = typeof ThreadsSettingsModel.Type;

/** Search targets inside the Advanced fold, which opens when a search lands on one. */
const ADVANCED_TARGETS: FoldTargets<"advanced"> = [
  ["advanced", ["thread-title-instructions", "response-streaming"]],
];

/** Saves a server settings patch; the page reports a failure in its banner. */
class UpdateDataSettings extends Command.Service<UpdateDataSettings>()(
  "settings/ThreadsSettings/UpdateDataSettings",
  {
    args: { patch: SettingsDataApi.DataSettingsPatch },
    success: Schema.Struct({ settings: SettingsDataApi.DataServerSettings, now: Schema.Number }),
    error: SettingsDataApi.DataError,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ patch }) =>
        Effect.zipWith(api.updateSettings(patch), Clock.currentTimeMillis, (settings, now) => ({
          settings,
          now,
        }));
    }),
  );
}

export const ThreadsSettingsMessage = UiSchema.TaggedEnum({
  ToggledAdvanced: {},
  JumpedIntoAdvanced: {},
  ReceivedSettings: { settings: SettingsDataApi.DataServerSettings, now: Schema.Number },
  FailedSettings: { message: Schema.String },
  ChangedSetting: { patch: SettingsDataApi.DataSettingsPatch },
  SucceededUpdateDataSettings: { settings: SettingsDataApi.DataServerSettings, now: Schema.Number },
  FailedUpdateDataSettings: { message: Schema.String },
  UpdatedDraft: { key: DraftKey, value: Schema.String },
  CommittedDraft: { key: DraftKey, value: Schema.String },
  DiscardedDraft: { key: DraftKey },
  PickedModel: { slot: ModelSlot, instanceId: ProviderInstanceId, model: Schema.String },
  ChangedModelOptions: { slot: ModelSlot, options: OptionValues },
  SelectedSnoozeWhen: { key: Schema.Number, when: Schema.String },
  ChangedSnoozeTime: { key: Schema.Number, time: Schema.String },
  CommittedSnoozeAmount: { key: Schema.Number, amount: Schema.NullOr(Schema.Number) },
  SelectedSnoozeUnit: { key: Schema.Number, unit: SnoozeUnitSchema },
  PressedAddSnoozePreset: {},
  PressedRemoveSnoozePreset: { key: Schema.Number },
  PressedResetSnoozePresets: {},
  SettledSnoozeRows: {},
  SucceededFetchProviderModels: { models: Schema.Array(SettingsDataApi.DataModelOption) },
  FailedFetchProviderModels: { message: Schema.String },
});
export type ThreadsSettingsMessage = typeof ThreadsSettingsMessage.Type;

const RUNTIME_MODE_CHOICES: ReadonlyArray<{
  readonly value: RuntimeMode;
  readonly label: Marked;
  readonly description: string;
}> = [
  {
    value: "approval-required",
    label: msg({ context: "permission mode, agent asks before acting" })`Supervised`,
    description: msg("Ask before commands and file changes."),
  },
  {
    value: "auto-accept-edits",
    label: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
  },
  {
    value: "auto",
    label: msg({ context: "permission mode, provider approves routine actions" })`Auto`,
    description: msg("Supported providers approve routine actions; others still ask."),
  },
  {
    value: "full-access",
    label: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
  },
];

const STREAMING_CHOICES: ReadonlyArray<{
  readonly value: ResponseStreamingMode;
  readonly label: Marked;
}> = [
  { value: "turn", label: msg("Wait for the full response") },
  { value: "paragraph", label: msg("Show finished paragraphs") },
];

const STREAMING_DESCRIPTIONS: Record<ResponseStreamingMode, string> = {
  turn: msg("Text appears once the agent finishes its turn."),
  paragraph: msg("Each paragraph or code block appears as soon as it is complete."),
};

const AUTO_SETTLE_DEFAULT_DAYS =
  SettingsDataApi.DEFAULT_DATA_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

function draftPatch(key: DraftKey, value: string): SettingsDataApi.DataSettingsPatch | null {
  switch (key) {
    case "addProjectBaseDirectory":
      return { addProjectBaseDirectory: value.trim() };
    case "threadTitleInstructions":
      return { threadTitleInstructions: value.trim() };
    case "sidebarAutoSettleAfterDays": {
      // As apps/web: a value outside the allowed whole days reverts instead of clamping.
      const days = value.trim() === "" ? Number.NaN : Number(value);
      if (
        !Number.isInteger(days) ||
        days < MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS ||
        days > MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS
      )
        return null;
      return { sidebarAutoSettleAfterDays: days };
    }
  }
}

class FetchProviderModels extends Command.Service<FetchProviderModels>()(
  "settingsData/FetchProviderModels",
  { args: {}, success: ThreadsSettingsMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return () =>
        api.providerModels.pipe(
          Effect.match({
            onSuccess: (models) => ThreadsSettingsMessage.SucceededFetchProviderModels({ models }),
            onFailure: (message) => ThreadsSettingsMessage.FailedFetchProviderModels({ message }),
          }),
        );
    }),
  );
}

/** A picked model, keeping the current options while the model stays the same. */
function toSelection(
  value: { readonly instanceId: ProviderInstanceId; readonly model: string } | null,
  current: ModelSelection | null = null,
): ModelSelection | null {
  if (value === null) return null;
  if (current !== null && current.instanceId === value.instanceId && current.model === value.model)
    return current;
  return { instanceId: value.instanceId, model: value.model };
}

function withOptions(
  selection: { readonly instanceId: ProviderInstanceId; readonly model: string },
  options: ReadonlyArray<DataModelOptionValue>,
): ModelSelection {
  return {
    instanceId: selection.instanceId,
    model: selection.model,
    options: options.map((option) => ({ ...option })),
  };
}

function selectionOptions(selection: ModelSelection | null): ReadonlyArray<DataModelOptionValue> {
  const options = selection?.options;
  return Array.isArray(options) ? (options as ReadonlyArray<DataModelOptionValue>) : [];
}

/** Whether the project in scope turned the provider instance off. */
const offInProject = (
  settings: SettingsDataApi.DataServerSettings,
  members: ReadonlyArray<ProjectId>,
  instanceId: ProviderInstanceId,
) =>
  members[0] !== undefined &&
  settings.projectSettingsOverrides[members[0]]?.providerInstances?.[instanceId]?.enabled === false;

/** The text generation picker's models, without providers the project in scope turned off. */
const textModels = (
  model: ThreadsSettingsModel,
  settings: SettingsDataApi.DataServerSettings,
  members: ReadonlyArray<ProjectId>,
) =>
  model.models.filter(
    (entry) => entry.supportsTextGeneration && !offInProject(settings, members, entry.provider),
  );

/** The model a slot shows: the saved one, else the automatic default (as apps/web does). */
function slotSelection(
  model: ThreadsSettingsModel,
  settings: SettingsDataApi.DataServerSettings,
  slot: ModelSlot,
  members: ReadonlyArray<ProjectId>,
): ModelSelection | null {
  const automatic = SettingsDataApi.resolveAutomaticModel(model.models);
  switch (slot) {
    case "default":
      return settings.defaultModelSelection ?? automatic;
    case "fallback":
      return settings.fallbackModelSelection ?? settings.defaultModelSelection ?? automatic;
    case "text": {
      const saved = settings.textGenerationModelSelection;
      return offInProject(settings, members, saved.instanceId)
        ? SettingsDataApi.resolveAutomaticModel(textModels(model, settings, members))
        : saved;
    }
  }
}

const SLOT_KEY = {
  default: "defaultModelSelection",
  fallback: "fallbackModelSelection",
  text: "textGenerationModelSelection",
} as const;

const saveSettings = (patch: SettingsDataApi.DataSettingsPatch) =>
  UpdateDataSettings.make({ patch }).pipe(
    Command.match({
      onSuccess: ({ settings, now }) =>
        ThreadsSettingsMessage.SucceededUpdateDataSettings({ settings, now }),
      onFailure: (error) =>
        ThreadsSettingsMessage.FailedUpdateDataSettings({
          message: SettingsDataApi.dataErrorText(error),
        }),
    }),
  );

const replaceAt = (
  rows: SnoozeRows,
  index: number,
  next: SnoozeRows["presets"][number],
): SnoozeRows["presets"] =>
  rows.presets.map((preset, candidate) => (candidate === index ? next : preset));

const ThreadsSettingsDef = Html.component({
  name: "ThreadsSettings",
  props: SettingsSectionProps,
  model: ThreadsSettingsModel,
  message: ThreadsSettingsMessage,
  reads: { i18n: I18n },
});

const changeSettings = (
  $: { readonly model: ThreadsSettingsModel },
  patch: SettingsDataApi.DataSettingsPatch,
): ThreadsSettingsModel => ({
  ...$.model,
  error: null,
  settings: $.model.settings
    ? SettingsDataApi.applyDataSettingsPatch($.model.settings, patch)
    : null,
  pendingPatches: [...$.model.pendingPatches, patch],
});

/** The model after an edit to the snooze rows; the caller writes `presets`. */
const snoozeModel = (
  $: { readonly model: ThreadsSettingsModel },
  rows: SnoozeRows,
  presets: SnoozeRows["presets"],
): ThreadsSettingsModel => ({
  ...changeSettings($, { snoozePresets: presets }),
  snooze: writeSnoozeRows(rows, { presets }),
});

export const ThreadsSettings = ThreadsSettingsDef.make({
  init: ($) =>
    $.set({
      settings: null,
      pendingPatches: [],
      error: null,
      drafts: {},
      snooze: EMPTY_SNOOZE_ROWS,
      models: [],
      advancedOpen: foldsHoldingTarget($.props.searchTarget, ADVANCED_TARGETS).length > 0,
      now: 0,
    }).run(FetchProviderModels.make({})),
  update: {
    ToggledAdvanced: ($) => $.evolve({ advancedOpen: (open) => !open }),
    JumpedIntoAdvanced: ($) => ($.model.advancedOpen ? $.model : $.evolve({ advancedOpen: true })),
    SucceededFetchProviderModels: ($, { models }) => $.evolve({ models }),
    FailedFetchProviderModels: ($, { message }) =>
      $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
    ReceivedSettings: ($, { settings, now }) =>
      $.evolve({
        settings: withPendingPatches(settings, $.model.pendingPatches),
        snooze: (rows) => reconcileSnoozeRows(rows, settings.snoozePresets, new Date(now)),
        now,
      }),
    FailedSettings: ($, { message }) =>
      $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
    ChangedSetting: ($, { patch }) =>
      Object.keys(patch).length === 0
        ? $.model
        : scopedWrite(
            $.model.settings,
            patch,
            projectScopeMembers($.props),
            (scoped) => $.set(changeSettings($, scoped)).run(saveSettings(scoped)),
            () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
          ),
    SucceededUpdateDataSettings: ($, { settings, now }) =>
      $.evolve({
        ...settledWrite(settings, $.model.pendingPatches),
        snooze: (rows) => reconcileSnoozeRows(rows, settings.snoozePresets, new Date(now)),
        now,
      }),
    FailedUpdateDataSettings: ($, { message }) =>
      $.evolve({
        error: messagesFor($.reads.i18n.locale)(message),
        pendingPatches: (patches) => patches.slice(1),
        snooze: (rows) =>
          $.model.settings
            ? adoptSnoozeRows(rows, $.model.settings.snoozePresets, new Date($.model.now))
            : rows,
      }),
    UpdatedDraft: ($, { key, value }) => $.evolve({ drafts: (d) => ({ ...d, [key]: value }) }),
    DiscardedDraft: ($, { key }) => {
      const { [key]: _discarded, ...drafts } = $.model.drafts;
      return $.evolve({ drafts });
    },
    CommittedDraft: ($, { key, value }) => {
      const { [key]: _committed, ...drafts } = $.model.drafts;
      const patch = draftPatch(key, value);
      if (patch === null) return $.evolve({ drafts });
      return scopedWrite(
        $.model.settings,
        patch,
        projectScopeMembers($.props),
        (scoped) => $.set({ ...changeSettings($, scoped), drafts }).run(saveSettings(scoped)),
        () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
      );
    },
    PickedModel: ($, { slot, instanceId, model }) => {
      const settings =
        $.model.settings && scopedDataSettings($.model.settings, projectScopeMembers($.props));
      if (settings === null) return $.model;
      const saved = settings[SLOT_KEY[slot]];
      const selection = toSelection({ instanceId, model }, saved);
      if (selection === null) return $.model;
      const patch: SettingsDataApi.DataSettingsPatch = { [SLOT_KEY[slot]]: selection };
      return scopedWrite(
        $.model.settings,
        patch,
        projectScopeMembers($.props),
        (scoped) => $.set(changeSettings($, scoped)).run(saveSettings(scoped)),
        () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
      );
    },
    ChangedModelOptions: ($, { slot, options }) => {
      const settings =
        $.model.settings && scopedDataSettings($.model.settings, projectScopeMembers($.props));
      const current =
        settings && slotSelection($.model, settings, slot, projectScopeMembers($.props));
      if (!current) return $.model;
      const patch: SettingsDataApi.DataSettingsPatch = {
        [SLOT_KEY[slot]]: withOptions(current, options),
      };
      return scopedWrite(
        $.model.settings,
        patch,
        projectScopeMembers($.props),
        (scoped) => $.set(changeSettings($, scoped)).run(saveSettings(scoped)),
        () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
      );
    },
    SelectedSnoozeWhen: ($, { key, when }) => {
      const rows = $.model.snooze;
      const index = snoozeRowIndex(rows, key);
      const preset = rows.presets[index];
      if (!preset) return $.model;
      const next = withWhen(rows, key, preset, when);
      if (!next) return $.model;
      const memory = next.kind === preset.kind ? rows.memory : rememberKind(rows, key, preset);
      const presets = replaceAt(rows, index, next);
      return $.set(snoozeModel($, { ...rows, memory }, presets)).run(
        saveSettings({ snoozePresets: presets }),
      );
    },
    ChangedSnoozeTime: ($, { key, time }) => {
      const rows = $.model.snooze;
      const index = snoozeRowIndex(rows, key);
      const preset = rows.presets[index];
      if (!preset || preset.kind !== "at" || preset.time === time) return $.model;
      const presets = replaceAt(rows, index, { ...preset, time });
      return $.set(snoozeModel($, rows, presets)).run(saveSettings({ snoozePresets: presets }));
    },
    CommittedSnoozeAmount: ($, { key, amount }) => {
      const rows = $.model.snooze;
      const index = snoozeRowIndex(rows, key);
      const preset = rows.presets[index];
      if (!preset || preset.kind !== "after" || amount === null) return $.model;
      const unit = rowUnit(rows, key, preset.minutes);
      const minutes = clampAmount(amount, unit) * UNIT_MINUTES[unit];
      if (minutes === preset.minutes) return $.model;
      const presets = replaceAt(rows, index, { ...preset, minutes });
      return $.set(snoozeModel($, rows, presets)).run(saveSettings({ snoozePresets: presets }));
    },
    SelectedSnoozeUnit: ($, { key, unit }) => {
      const rows = $.model.snooze;
      const index = snoozeRowIndex(rows, key);
      const preset = rows.presets[index];
      if (!preset || preset.kind !== "after") return $.model;
      const amount = preset.minutes / UNIT_MINUTES[rowUnit(rows, key, preset.minutes)];
      const units = { ...rows.units, [String(key)]: unit as DurationUnit };
      const presets = replaceAt(rows, index, {
        ...preset,
        minutes: Math.min(amount * UNIT_MINUTES[unit], MAX_SNOOZE_PRESET_MINUTES),
      });
      return $.set(snoozeModel($, { ...rows, units }, presets)).run(
        saveSettings({ snoozePresets: presets }),
      );
    },
    PressedAddSnoozePreset: ($) => {
      const rows = $.model.snooze;
      const presets = [...rows.presets, nextSnoozeCandidate(rows.presets)];
      return $.set(
        snoozeModel(
          $,
          { ...rows, keys: [...rows.keys, rows.nextKey], nextKey: rows.nextKey + 1 },
          presets,
        ),
      ).run(saveSettings({ snoozePresets: presets }));
    },
    PressedRemoveSnoozePreset: ($, { key }) => {
      const rows = $.model.snooze;
      const index = snoozeRowIndex(rows, key);
      if (index === -1) return $.model;
      const presets = rows.presets.filter((_, candidate) => candidate !== index);
      return $.set(
        snoozeModel(
          $,
          { ...rows, keys: rows.keys.filter((candidate) => candidate !== key) },
          presets,
        ),
      ).run(saveSettings({ snoozePresets: presets }));
    },
    SettledSnoozeRows: ($) =>
      $.evolve({ snooze: (rows) => sortSnoozeRows(rows, new Date($.model.now)) }),
    PressedResetSnoozePresets: ($) => {
      const rows = adoptSnoozeRows($.model.snooze, DEFAULT_SNOOZE_PRESETS, new Date($.model.now));
      const presets = rows.presets;
      return $.set(snoozeModel($, rows, presets)).run(saveSettings({ snoozePresets: presets }));
    },
  },
  subscriptions: ({ props }) => [
    openFoldsOnSearchJump(props.searchTarget, ADVANCED_TARGETS, () =>
      ThreadsSettingsMessage.JumpedIntoAdvanced(),
    ),
    dataSettingsSubscription<ThreadsSettingsMessage>(
      (settings, now) => ThreadsSettingsMessage.ReceivedSettings({ settings, now }),
      (message) => ThreadsSettingsMessage.FailedSettings({ message }),
    ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const projectScoped = projectScopeMembers(h.props).length > 0;
    const environmentWide = projectScopeMembers(h.props).length > 0;
    const envRow = (options: Parameters<typeof EnvironmentRow<ThreadsSettingsMessage>>[3]) =>
      EnvironmentRow(h, m, environmentWide, options);
    const settings =
      model.settings && scopedDataSettings(model.settings, projectScopeMembers(h.props));
    const layers = (
      key: Exclude<keyof SettingsDataApi.DataServerSettings, "projectSettingsOverrides">,
      row?: string,
    ) => InheritanceBadge(h, m, h.props, model.settings, key, row);
    if (settings === null) {
      return Settings.Page(h).children(
        model.error ? Alert(h, { variant: "error" }).children(model.error) : null,
        Settings.Section(h, {
          title: m(msg("New projects")),
          children: [
            Settings.SkeletonRows(h, {
              label: m(msg("Loading thread settings")),
              controls: ["select", "switch"],
            }),
          ],
        }),
      );
    }
    const change = (patch: SettingsDataApi.DataSettingsPatch) =>
      ThreadsSettingsMessage.ChangedSetting({ patch });
    const draft = (key: DraftKey, fallback: string) => model.drafts[key] ?? fallback;
    const defaults = SettingsDataApi.DEFAULT_DATA_SETTINGS;
    const automatic = SettingsDataApi.resolveAutomaticModel(model.models);
    const picker = (
      slot: ModelSlot,
      options: {
        readonly label: string;
        readonly triggerLabel?: string | undefined;
        readonly showOptions: boolean;
        readonly models?: ReadonlyArray<SettingsDataApi.DataModelOption>;
        /** A saved choice the list keeps though Settings hid it later. */
        readonly kept?: ModelSelection | null;
        readonly offerSetup?: "agents" | "textGeneration";
      },
    ) => {
      const selection = slotSelection(model, settings, slot, projectScopeMembers(h.props));
      if (selection === null || model.models.length === 0) {
        return h.span
          .class("text-sm text-muted-foreground")
          .children(m(msg("No providers available")));
      }
      return DataModelPicker(h, {
        key: `picker-${slot}`,
        props: {
          label: options.label,
          value: { instanceId: selection.instanceId, model: selection.model },
          ...(options.triggerLabel === undefined ? {} : { triggerLabel: options.triggerLabel }),
          models: SettingsDataApi.visibleDataModels(
            options.models ?? model.models,
            settings.providerModelPreferences,
            options.kept ?? null,
          ),
          optionValues: selectionOptions(selection),
          showOptions: options.showOptions,
          ...(options.offerSetup === undefined ? {} : { offerSetup: options.offerSetup }),
          optionsLabel: m(
            msg`${{ model: options.label }} ${{ option: m(msg({ context: "heading for model options" })`Options`) }}`,
          ),
        },
        onEmit: {
          PickedModel: ({ instanceId, model: picked }) =>
            ThreadsSettingsMessage.PickedModel({ slot, instanceId, model: picked }),
          ChangedOptions: ({ options: values }) =>
            ThreadsSettingsMessage.ChangedModelOptions({ slot, options: values }),
        },
      });
    };
    const snoozeRows = model.snooze;

    return Settings.Page(h).children(
      model.error ? Alert(h, { variant: "error" }).children(model.error) : null,
      Settings.Section(h, {
        title: m(msg("New projects")),
        id: "new-projects",
        children: [
          envRow({
            id: "add-project-starts-in",
            title: m(msg("Projects folder")),
            badge: layers("addProjectBaseDirectory"),
            description: m(
              msg(
                "New projects and clones go in this folder, and Add project opens it. Choose a folder that exists.",
              ),
            ),
            reset:
              settings.addProjectBaseDirectory !== defaults.addProjectBaseDirectory
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset projects folder to default")),
                    onPress: change({ addProjectBaseDirectory: defaults.addProjectBaseDirectory }),
                  })
                : null,
            control: Input(h, {
              size: "sm",
              width: "w-full sm:w-72",
              value: draft("addProjectBaseDirectory", settings.addProjectBaseDirectory),
              // A pasted quoted path (as a terminal copies it) drops its quotes, as in apps/web.
              onUpdate: (value) =>
                ThreadsSettingsMessage.UpdatedDraft({
                  key: "addProjectBaseDirectory",
                  value: resolvePastedPath(
                    draft("addProjectBaseDirectory", settings.addProjectBaseDirectory),
                    value,
                  ),
                }),
            })
              .attr("type", "text")
              .attr("dir", "ltr")
              .attr("aria-label", m(msg("Projects folder")))
              .attr("placeholder", m(msg({ context: "no projects folder is set" })`Default`))
              .attr("spellcheck", "false")
              .on("change", ({ value }) =>
                ThreadsSettingsMessage.CommittedDraft({ key: "addProjectBaseDirectory", value }),
              ),
          }),
          envRow({
            id: "ghq-clone-layout",
            title: m(msg("Clone into host folders")),
            badge: layers("ghqCloneLayout"),
            description: m(
              msg("Clones go to github.com/owner/repo under the folder above, like ghq."),
            ),
            reset:
              settings.ghqCloneLayout !== defaults.ghqCloneLayout
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset clone into host folders to default")),
                    onPress: change({ ghqCloneLayout: defaults.ghqCloneLayout }),
                  })
                : null,
            control: Switch(h, {
              checked: settings.ghqCloneLayout,
              label: m(msg("Clone into host folders")),
              onToggle: change({ ghqCloneLayout: !settings.ghqCloneLayout }),
            }),
          }),
        ],
      }),
      Settings.Section(h, {
        title: m(msg("New threads")),
        id: "project-defaults",
        children: [
          Settings.Row(h, {
            id: "default-model",
            title: m(msg("Model")),
            badge: layers("defaultModelSelection"),
            description: projectScoped
              ? m(msg("Model for new threads in this project."))
              : settings.defaultModelSelection === null && automatic !== null
                ? m(
                    msg(
                      "New threads use the current thread’s model or your last pick, then the model shown here. Projects can override this.",
                    ),
                  )
                : m(msg("Default model for new threads. Projects can override it.")),
            reset:
              settings.defaultModelSelection !== null
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset default model to default")),
                    onPress: change({ defaultModelSelection: null }),
                  })
                : null,
            control: picker("default", {
              label: m(msg("Default model")),
              showOptions: true,
              offerSetup: "agents",
            }),
          }),
          projectScoped
            ? null
            : Settings.Row(h, {
                id: "fallback-model",
                title: m(msg("Fallback model")),
                badge: layers("fallbackModelSelection"),
                description: m(
                  msg("Used for new threads when the default model's provider is out of usage."),
                ),
                reset:
                  settings.fallbackModelSelection !== null
                    ? Settings.ResetButton(h, {
                        label: m(msg("Reset fallback model to default")),
                        onPress: change({ fallbackModelSelection: null }),
                      })
                    : null,
                control: picker("fallback", {
                  label: m(msg("Fallback model")),
                  triggerLabel:
                    settings.fallbackModelSelection === null
                      ? m(msg({ context: "no fallback model" })`None`)
                      : undefined,
                  showOptions: settings.fallbackModelSelection !== null,
                  kept: settings.fallbackModelSelection,
                }),
              }),
          Settings.Row(h, {
            id: "default-permissions",
            title: m(msg("Permissions")),
            badge: layers("defaultRuntimeMode"),
            description: projectScoped
              ? m(msg("Permissions for new threads in this project."))
              : m(msg("Default permissions for new threads. Projects can override them.")),
            reset:
              settings.defaultRuntimeMode !== defaults.defaultRuntimeMode
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset default permissions to default")),
                    onPress: change({ defaultRuntimeMode: defaults.defaultRuntimeMode }),
                  })
                : null,
            control: SettingsSelect(h, {
              key: "select-1",
              width: "w-full sm:w-auto sm:min-w-40",
              label: m(msg("Default permissions")),
              value: settings.defaultRuntimeMode,
              iconSet: "runtime-mode",
              options: RUNTIME_MODE_CHOICES.map((choice) => ({
                ...choice,
                label: m(choice.label),
                description: m(choice.description),
              })),
              onChange: (value) => change({ defaultRuntimeMode: value }),
            }),
          }),
          Settings.Row(h, {
            id: "new-threads",
            title: m(msg("Workspace")),
            badge: layers("defaultThreadEnvMode"),
            description: projectScoped
              ? m(msg("Where new threads in this project start."))
              : m(msg("Where new threads start. Projects and their t3.json can override it.")),
            reset:
              settings.defaultThreadEnvMode !== null
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset default workspace to default")),
                    onPress: change({ defaultThreadEnvMode: null }),
                  })
                : null,
            control: SettingsSelect(h, {
              key: "select-workspace",
              width: "w-full sm:w-auto sm:min-w-40",
              label: m(msg("Default workspace")),
              value: settings.defaultThreadEnvMode ?? "local",
              options: [
                { value: "local", label: m(msg("Current checkout")) },
                { value: "worktree", label: m(msg("New worktree")) },
              ],
              onChange: (value) => change({ defaultThreadEnvMode: value }),
            }),
          }),
        ],
      }),
      projectScoped
        ? null
        : Settings.Section(h, {
            title: m(msg("Snooze")),
            id: "snooze",
            children: [
              Settings.Row(h, {
                id: "snooze-options",
                title: m(msg("Snooze options")),
                badge: layers("snoozePresets"),
                description: m(
                  msg(
                    "Choices in every snooze menu, listed soonest first. Weekdays mean the next one after today.",
                  ),
                ),
                reset:
                  projectScoped || sameSnoozeChoices(snoozeRows.presets)
                    ? null
                    : Settings.ResetButton(h, {
                        label: m(msg("Reset snooze options to default")),
                        onPress: ThreadsSettingsMessage.PressedResetSnoozePresets(),
                      }),
                children: [
                  SnoozePresetList(h, {
                    m,
                    now: new Date(model.now),
                    locale: h.reads.i18n.locale,
                    rows: snoozeRows,
                    handlers: {
                      onWhen: (key, when) =>
                        ThreadsSettingsMessage.SelectedSnoozeWhen({ key, when }),
                      onTime: (key, time) =>
                        ThreadsSettingsMessage.ChangedSnoozeTime({ key, time }),
                      onAmount: (key, amount) =>
                        ThreadsSettingsMessage.CommittedSnoozeAmount({ key, amount }),
                      onUnit: (key, unit) =>
                        ThreadsSettingsMessage.SelectedSnoozeUnit({ key, unit }),
                      onRemove: (key) => ThreadsSettingsMessage.PressedRemoveSnoozePreset({ key }),
                      onAdd: ThreadsSettingsMessage.PressedAddSnoozePreset(),
                      onSettle: ThreadsSettingsMessage.SettledSnoozeRows(),
                    },
                  }),
                ],
              }),
            ],
          }),
      Settings.Section(h, {
        title: m(msg("Usage limits")),
        id: "usage-limits",
        children: [
          envRow({
            id: "auto-resume-limited-threads",
            title: m(msg("Resume after usage limits")),
            badge: layers("autoResumeLimitedThreads"),
            description: m(
              msg(
                "Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.",
              ),
            ),
            control: Switch(h, {
              checked: settings.autoResumeLimitedThreads,
              label: m(msg("Resume after usage limits")),
              onToggle: change({ autoResumeLimitedThreads: !settings.autoResumeLimitedThreads }),
            }),
          }),
          envRow({
            id: "snooze-limited-threads",
            title: m(msg("Snooze until limits reset")),
            badge: layers("snoozeLimitedThreads"),
            description: m(
              msg(
                "Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.",
              ),
            ),
            control: Switch(h, {
              checked: settings.snoozeLimitedThreads,
              label: m(msg("Snooze until limits reset")),
              onToggle: change({ snoozeLimitedThreads: !settings.snoozeLimitedThreads }),
            }),
          }),
        ],
      }),
      Settings.Section(h, {
        title: m(msg("Auto-settle")),
        id: "auto-settle",
        children: [
          Settings.Row(h, {
            id: "auto-settle-merged-threads",
            title: m(msg("Auto-settle merged threads")),
            badge: layers("sidebarAutoSettleOnMerge"),
            description: m(
              msg(
                "Settle a thread when its pull request merges. Closed pull requests still settle automatically.",
              ),
            ),
            reset:
              settings.sidebarAutoSettleOnMerge !== defaults.sidebarAutoSettleOnMerge
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset auto-settle on merge to default")),
                    onPress: change({
                      sidebarAutoSettleOnMerge: defaults.sidebarAutoSettleOnMerge,
                    }),
                  })
                : null,
            control: Switch(h, {
              checked: settings.sidebarAutoSettleOnMerge,
              label: m(msg("Auto-settle merged threads")),
              onToggle: change({ sidebarAutoSettleOnMerge: !settings.sidebarAutoSettleOnMerge }),
            }),
          }),
          Settings.Row(h, {
            id: "auto-settle-inactive-threads",
            title: m(msg("Auto-settle inactive threads")),
            badge: layers("sidebarAutoSettleAfterDays"),
            description: m(
              msg("Sidebar threads with no activity for this long settle automatically."),
            ),
            reset:
              settings.sidebarAutoSettleAfterDays !== defaults.sidebarAutoSettleAfterDays
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset auto-settle to default")),
                    onPress: change({
                      sidebarAutoSettleAfterDays: defaults.sidebarAutoSettleAfterDays,
                    }),
                  })
                : null,
            control: Switch(h, {
              checked: settings.sidebarAutoSettleAfterDays !== null,
              label: m(msg("Auto-settle inactive threads")),
              onToggle: change({
                sidebarAutoSettleAfterDays:
                  settings.sidebarAutoSettleAfterDays === null ? AUTO_SETTLE_DEFAULT_DAYS : null,
              }),
            }),
          }),
          settings.sidebarAutoSettleAfterDays !== null
            ? Settings.Row(h, {
                title: m(msg("Days of inactivity before auto-settle")),
                badge: layers("sidebarAutoSettleAfterDays", ":days"),
                description: m(msg("Any new activity un-settles a thread automatically.")),
                control: Input(h, {
                  value: draft(
                    "sidebarAutoSettleAfterDays",
                    String(settings.sidebarAutoSettleAfterDays),
                  ),
                  onUpdate: (value) =>
                    ThreadsSettingsMessage.UpdatedDraft({
                      key: "sidebarAutoSettleAfterDays",
                      value,
                    }),
                  size: "sm",
                  width: "w-full sm:w-24",
                })
                  .attr("type", "number")
                  .attr("min", String(MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS))
                  .attr("max", String(MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS))
                  .attr("aria-label", m(msg("Days of inactivity before auto-settle")))
                  .on("change", ({ value }) =>
                    ThreadsSettingsMessage.CommittedDraft({
                      key: "sidebarAutoSettleAfterDays",
                      value,
                    }),
                  )
                  // An unhandled Escape closes settings, and the blur that follows would save.
                  .on(
                    "keydown",
                    ({ key, composing }) =>
                      key === "Escape" &&
                      !composing &&
                      model.drafts.sidebarAutoSettleAfterDays !== undefined
                        ? ThreadsSettingsMessage.DiscardedDraft({
                            key: "sidebarAutoSettleAfterDays",
                          })
                        : undefined,
                    // A prevented Escape doesn't reach the settings dialog.
                    { preventDefault: true },
                  ),
              })
            : null,
          settings.sidebarAutoSettleAfterDays !== null
            ? Settings.Row(h, {
                title: m(msg("Keep threads with a PR")),
                badge: layers("sidebarAutoSettleKeepPullRequests"),
                description: m(
                  msg(
                    "Inactivity does not settle threads with a pull request. Merge and close still do.",
                  ),
                ),
                control: Switch(h, {
                  checked: settings.sidebarAutoSettleKeepPullRequests,
                  label: m(msg("Keep threads with a PR")),
                  onToggle: change({
                    sidebarAutoSettleKeepPullRequests: !settings.sidebarAutoSettleKeepPullRequests,
                  }),
                }),
              })
            : null,
        ],
      }),
      Settings.Section(h, {
        title: m(msg("Text generation")),
        id: "text-generation",
        children: [
          Settings.Row(h, {
            id: "text-generation-model",
            title: m(msg("Text generation model")),
            badge: layers("textGenerationModelSelection"),
            description: m(
              msg(
                "For thread titles and other generated text. Source control has its own setting. Text generators from Providers also appear here.",
              ),
            ),
            reset:
              settings.textGenerationModelSelection.instanceId !==
                defaults.textGenerationModelSelection.instanceId ||
              settings.textGenerationModelSelection.model !==
                defaults.textGenerationModelSelection.model
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset text generation model to default")),
                    onPress: change({
                      textGenerationModelSelection: defaults.textGenerationModelSelection,
                    }),
                  })
                : null,
            control: picker("text", {
              label: m(msg("Text generation model")),
              showOptions: true,
              models: textModels(model, settings, projectScopeMembers(h.props)),
              offerSetup: "textGeneration",
            }),
          }),
          envRow({
            id: "prompt-suggestions",
            title: m(msg("Suggest next prompt")),
            badge: layers("promptSuggestionsEnabled"),
            description: m(
              msg(
                "Show a predicted next message in the empty composer after a Claude or Codex turn. Tab uses it. Each is an extra cached request on your plan. Needs Codex 0.165+. Claude threads update on restart.",
              ),
            ),
            reset:
              settings.promptSuggestionsEnabled !== defaults.promptSuggestionsEnabled
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset suggest next prompt to default")),
                    onPress: change({
                      promptSuggestionsEnabled: defaults.promptSuggestionsEnabled,
                    }),
                  })
                : null,
            control: Switch(h, {
              checked: settings.promptSuggestionsEnabled,
              label: m(msg("Suggest next prompt")),
              onToggle: change({ promptSuggestionsEnabled: !settings.promptSuggestionsEnabled }),
            }),
          }),
          // apps/web keeps these behind an Advanced fold.
          Settings.AdvancedFold(h, {
            open: model.advancedOpen,
            onToggle: ThreadsSettingsMessage.ToggledAdvanced(),
            resolve: m,
            children: [
              Settings.Row(h, {
                id: "thread-title-instructions",
                title: m(msg("Thread title instructions")),
                badge: layers("threadTitleInstructions"),
                description: m(
                  msg("Appended to the prompt for new and regenerated thread titles."),
                ),
                reset:
                  settings.threadTitleInstructions !== defaults.threadTitleInstructions
                    ? Settings.ResetButton(h, {
                        label: m(msg("Reset thread title instructions to default")),
                        onPress: change({
                          threadTitleInstructions: defaults.threadTitleInstructions,
                        }),
                      })
                    : null,
                children: [
                  h.div.class("mt-3 max-w-2xl pb-3.5").children(
                    Textarea(h)
                      .attr("aria-label", m(msg("Thread title instructions")))
                      .attr("dir", "auto")
                      .attr(
                        "placeholder",
                        m(msg("Keep titles to a few words. Lead with the main subject.")),
                      )
                      .attr("rows", "4")
                      // apps/web sizes `rows={4}` as a minimum height: 4 lines plus the field's padding.
                      .class("min-h-[calc(4lh+2*(var(--spacing)*1.5-1px))]")
                      .value(draft("threadTitleInstructions", settings.threadTitleInstructions))
                      .on("input", ({ value }) =>
                        ThreadsSettingsMessage.UpdatedDraft({
                          key: "threadTitleInstructions",
                          value,
                        }),
                      )
                      .on("change", ({ value }) =>
                        ThreadsSettingsMessage.CommittedDraft({
                          key: "threadTitleInstructions",
                          value,
                        }),
                      ),
                  ),
                ],
              }),
              Settings.Row(h, {
                id: "response-streaming",
                title: m(msg("Response streaming")),
                badge: layers("responseStreamingMode"),
                description: m(STREAMING_DESCRIPTIONS[settings.responseStreamingMode]),
                reset:
                  settings.responseStreamingMode !== defaults.responseStreamingMode
                    ? Settings.ResetButton(h, {
                        label: m(msg("Reset response streaming to default")),
                        onPress: change({ responseStreamingMode: defaults.responseStreamingMode }),
                      })
                    : null,
                control: SettingsSelect(h, {
                  key: "select-4",
                  width: "w-full sm:w-56",
                  label: m(msg("Response streaming")),
                  value: settings.responseStreamingMode,
                  options: STREAMING_CHOICES.map((choice) => ({
                    ...choice,
                    label: m(choice.label),
                  })),
                  onChange: (value) => change({ responseStreamingMode: value }),
                }),
              }),
            ],
          }),
        ],
      }),
    );
  },
}).pipe(Component.provide(UpdateDataSettings.layer), Component.provide(FetchProviderModels.layer));
