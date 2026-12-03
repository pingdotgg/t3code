import { ProjectId } from "@t3tools/contracts";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import type {
  BranchNamingMode,
  WorktreeCleanupRules,
  WorktreeKeepWhen,
  WorktreeSubmodules,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { resolvePastedPath } from "@t3tools/shared/path";

import {
  applyDataSettingsPatch,
  DataServerSettings,
  DataSettingsPatch,
  DEFAULT_DATA_SETTINGS,
} from "../../services/SettingsDataApi.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import { dataSettingsSubscription } from "./dataServerSettings.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import {
  clampRetentionDays,
  DataRetentionControl,
  RETENTION_DRAFT_DAYS,
  RetentionInput,
} from "./DataUi.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { Alert, Input, Settings, Switch, Textarea } from "../../ui/index.ts";
import { msg } from "gt-i18n";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { SettingsSelect } from "./DataSelect.ts";
import {
  ENVIRONMENT_WIDE_NOTE,
  projectScopeMembers,
  scopedDataSettings,
  scopedWrite,
} from "./DataProjectScope.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";

const DraftKey = Schema.Literals([
  "worktreesDirectory",
  "branchNamePrefix",
  "branchNameInstructions",
]);
type DraftKey = typeof DraftKey.Type;

const OverrideKey = Schema.Literals([
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
]);
type OverrideKey = typeof OverrideKey.Type;

const RetentionKey = Schema.Literals(["worktreeAfterDays", "worktreeSettledAfterDays"]);
type RetentionKey = typeof RetentionKey.Type;

export const WorktreesSettingsModel = Schema.Struct({
  settings: Schema.NullOr(DataServerSettings),
  error: Schema.NullOr(Schema.String),
  drafts: Schema.Record(Schema.String, Schema.String),
  retentionDrafts: Schema.Record(Schema.String, Schema.Number),
  openFolds: Schema.Array(Schema.String),
  /** Every environment in scope can store a project's own cleanup rules. */
  projectCleanupSupported: Schema.Boolean,
  /** The server can create worktrees in a chosen folder (apps/web hides the row otherwise). */
  worktreesDirectorySupported: Schema.Boolean,
});
export type WorktreesSettingsModel = typeof WorktreesSettingsModel.Type;

/** Saves a server settings patch; the page reports a failure in its banner. */
class UpdateDataSettings extends Command.Service<UpdateDataSettings>()(
  "settings/WorktreesSettings/UpdateDataSettings",
  {
    args: { patch: SettingsDataApi.DataSettingsPatch },
    success: SettingsDataApi.DataServerSettings,
    error: SettingsDataApi.DataError,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ patch }) => api.updateSettings(patch);
    }),
  );
}

export const WorktreesSettingsMessage = UiSchema.TaggedEnum({
  ReceivedSettings: { settings: DataServerSettings },
  FailedSettings: { message: Schema.String },
  ChangedSetting: { patch: DataSettingsPatch },
  SucceededUpdateDataSettings: { settings: DataServerSettings },
  FailedUpdateDataSettings: { message: Schema.String },
  UpdatedDraft: { key: DraftKey, value: Schema.String },
  CommittedDraft: { key: DraftKey, value: Schema.String },
  ToggledRetention: { key: RetentionKey, enabled: Schema.Boolean },
  UpdatedRetention: { key: RetentionKey, value: Schema.NullOr(Schema.Number) },
  CommittedRetention: { key: RetentionKey, value: Schema.NullOr(Schema.Number) },
  LeftRetention: { key: RetentionKey },
  ToggledAdvanced: { fold: Schema.String },
  ReceivedProjectCleanupSupport: { supported: Schema.Boolean },
  ReceivedWorktreesDirectorySupport: { supported: Schema.Boolean },
  PressedClearOverride: { key: OverrideKey },
});
export type WorktreesSettingsMessage = typeof WorktreesSettingsMessage.Type;

// apps/web's WorktreeSubmodulesRow: no inherit choice; an unset value shows as Recursive.
const SUBMODULE_CHOICES: ReadonlyArray<{
  readonly value: WorktreeSubmodules;
  readonly label: string;
}> = [
  { value: "recursive", label: msg("Recursive") },
  { value: "top-level", label: msg("Top level only") },
  { value: "none", label: msg("Skip") },
];

const BRANCH_MODE_CHOICES: ReadonlyArray<{
  readonly value: BranchNamingMode;
  readonly label: string;
}> = [
  { value: "static", label: msg("Static prefix") },
  { value: "semantic", label: msg("Semantic prefix") },
  { value: "custom", label: msg("Custom instructions") },
];

const KEEP_WHEN_CHOICES: ReadonlyArray<{
  readonly value: WorktreeKeepWhen;
  readonly label: string;
}> = [
  { value: "any-local-files", label: msg("Any local files") },
  { value: "uncommitted-changes", label: msg("Uncommitted changes") },
  { value: "tracked-changes", label: msg("Edited tracked files") },
];

const KEEP_WHEN_DESCRIPTIONS: Record<WorktreeKeepWhen, string> = {
  "any-local-files": msg("Includes ignored files, except node_modules."),
  "tracked-changes": msg("Deletes untracked and ignored files, including .env."),
  "uncommitted-changes": msg(
    "Keeps edits and untracked files. Deletes ignored files, including .env.",
  ),
};

const CLEANUP_MODE_CHOICES: ReadonlyArray<{
  readonly value: "inherit" | "off" | "custom";
  readonly label: string;
}> = [
  { value: "inherit", label: msg("Inherit") },
  { value: "off", label: msg("Off") },
  { value: "custom", label: msg("Custom") },
];

/** A project's cleanup mode as its override stores it; no override inherits the environment's. */
const cleanupMode = (settings: DataServerSettings) => settings.worktreeCleanup?.mode ?? "inherit";

/** The worktree rules a scope shows: the project's custom rules, else the environment's. */
const cleanupRules = (settings: DataServerSettings): WorktreeCleanupRules =>
  settings.worktreeCleanup?.mode === "custom"
    ? settings.worktreeCleanup.rules
    : settings.storageCleanup;

/**
 * A rule change as the scope stores it: the environment's storageCleanup, or for a project its
 * own custom rules, written whole so the other rules keep their values.
 */
function cleanupRulePatch(
  model: WorktreesSettingsModel,
  members: ReadonlyArray<ProjectId>,
  rules: Partial<WorktreeCleanupRules>,
): DataSettingsPatch {
  if (members.length === 0 || model.settings === null) return { storageCleanup: rules };
  const current = cleanupRules(scopedDataSettings(model.settings, members));
  return { worktreeCleanup: { mode: "custom", rules: { ...current, ...rules } } };
}

/** Drops one setting from the picked project's overrides, so it inherits again. */
const clearOverridePatch = (
  settings: DataServerSettings,
  members: ReadonlyArray<ProjectId>,
  key: OverrideKey,
): DataSettingsPatch => ({
  projectSettingsOverrides: Object.fromEntries(
    members.map((projectId) => [
      projectId,
      Struct.omit(settings.projectSettingsOverrides[projectId] ?? {}, [key]),
    ]),
  ),
});

const RETENTION_MINIMUM: Record<RetentionKey, number> = {
  worktreeAfterDays: 1,
  worktreeSettledAfterDays: 0,
};

function draftPatch(key: DraftKey, value: string): DataSettingsPatch | null {
  switch (key) {
    case "worktreesDirectory":
      return { worktreesDirectory: value.trim() };
    case "branchNamePrefix":
      return { branchNamePrefix: value.trim() };
    case "branchNameInstructions":
      return { branchNameInstructions: value.trim() };
  }
}

const saveSettings = (patch: DataSettingsPatch) =>
  UpdateDataSettings.make({ patch }).pipe(
    Command.match({
      onSuccess: (settings) => WorktreesSettingsMessage.SucceededUpdateDataSettings({ settings }),
      onFailure: (error) =>
        WorktreesSettingsMessage.FailedUpdateDataSettings({
          message: SettingsDataApi.dataErrorText(error),
        }),
    }),
  );

const withPatch = (model: WorktreesSettingsModel, patch: DataSettingsPatch) => ({
  ...model,
  error: null,
  settings: model.settings ? applyDataSettingsPatch(model.settings, patch) : null,
});

export const WorktreesSettings = Html.component({
  name: "WorktreesSettings",
  props: SettingsSectionProps,
  model: WorktreesSettingsModel,
  message: WorktreesSettingsMessage,
  reads: { i18n: I18n },
})
  .make({
    init: ($) => ({
      settings: null,
      error: null,
      drafts: {},
      retentionDrafts: {},
      // apps/web opens an Advanced fold when a settings search lands on a row inside it.
      openFolds: [
        ...($.props.searchTarget === "worktree-submodules" ? ["creation"] : []),
        ...($.props.searchTarget === "storage-worktrees" ||
        $.props.searchTarget === "storage-worktree-keep-when"
          ? ["cleanup"]
          : []),
      ],
      projectCleanupSupported: true,
      worktreesDirectorySupported: true,
    }),
    update: {
      ReceivedSettings: ($, { settings }) => $.evolve({ settings }),
      ReceivedProjectCleanupSupport: ($, { supported }) =>
        $.evolve({ projectCleanupSupported: supported }),
      ReceivedWorktreesDirectorySupport: ($, { supported }) =>
        $.evolve({ worktreesDirectorySupported: supported }),
      PressedClearOverride: ($, { key }) => {
        const members = projectScopeMembers($.props);
        if ($.model.settings === null || members.length === 0) return $.model;
        const patch = clearOverridePatch($.model.settings, members, key);
        return $.set(withPatch($.model, patch)).run(saveSettings(patch));
      },
      FailedSettings: ($, { message }) =>
        $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
      ChangedSetting: ($, { patch }) =>
        scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) => $.set(withPatch($.model, scoped)).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        ),
      SucceededUpdateDataSettings: ($, { settings }) => $.evolve({ settings }),
      FailedUpdateDataSettings: ($, { message }) =>
        $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
      ToggledAdvanced: ($, { fold }) =>
        $.evolve({
          openFolds: (open) =>
            open.includes(fold) ? open.filter((entry) => entry !== fold) : [...open, fold],
        }),
      UpdatedDraft: ($, { key, value }) =>
        $.evolve({
          drafts: (d) => ({
            ...d,
            // apps/web's folder box: a full path pasted after the text there replaces it.
            [key]:
              key === "worktreesDirectory"
                ? resolvePastedPath(d[key] ?? $.model.settings?.worktreesDirectory ?? "", value)
                : value,
          }),
        }),
      ToggledRetention: ($, { key, enabled }) => {
        const { [key]: _dropped, ...retentionDrafts } = $.model.retentionDrafts;
        if (enabled) {
          return $.evolve({
            retentionDrafts: { ...retentionDrafts, [key]: RETENTION_DRAFT_DAYS },
          }).run(HtmlCommand.focus(RetentionInput.at(key), () => Component.noop));
        }
        const patch = cleanupRulePatch($.model, projectScopeMembers($.props), { [key]: null });
        return scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) =>
            $.set({ ...withPatch($.model, scoped), retentionDrafts }).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        );
      },
      UpdatedRetention: ($, { key, value }) =>
        value === null
          ? $.model
          : $.evolve({ retentionDrafts: (drafts) => ({ ...drafts, [key]: value }) }),
      LeftRetention: ($, { key }) => {
        const { [key]: _discarded, ...retentionDrafts } = $.model.retentionDrafts;
        return $.evolve({ retentionDrafts });
      },
      CommittedRetention: ($, { key, value }) => {
        const { [key]: _committed, ...retentionDrafts } = $.model.retentionDrafts;
        if (value === null) return $.evolve({ retentionDrafts });
        const patch = cleanupRulePatch($.model, projectScopeMembers($.props), {
          [key]: clampRetentionDays(value, RETENTION_MINIMUM[key]),
        });
        return scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) =>
            $.set({ ...withPatch($.model, scoped), retentionDrafts }).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        );
      },
      CommittedDraft: ($, { key, value }) => {
        const { [key]: _committed, ...drafts } = $.model.drafts;
        const patch = draftPatch(key, value);
        const current =
          $.model.settings === null
            ? null
            : scopedDataSettings($.model.settings, projectScopeMembers($.props))[key];
        // apps/web saves only an edit that changed the value.
        if (patch === null || current === value.trim()) return $.evolve({ drafts });
        return scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) => $.set({ ...withPatch($.model, scoped), drafts }).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        );
      },
    },
    subscriptions: () => [
      dataSettingsSubscription<WorktreesSettingsMessage>(
        (settings) => WorktreesSettingsMessage.ReceivedSettings({ settings }),
        (message) => WorktreesSettingsMessage.FailedSettings({ message }),
      ),
      Subscription.make(
        "project-cleanup-support",
        Stream.unwrap(
          Effect.map(Effect.serviceOption(ServerConfig.ServerConfig), (config) =>
            Option.isNone(config)
              ? Stream.empty
              : config.value.config.pipe(
                  ServerConfig.selectConfig(["environment"], (value) =>
                    WorktreesSettingsMessage.ReceivedProjectCleanupSupport({
                      supported: value.environment.capabilities.projectWorktreeCleanup === true,
                    }),
                  ),
                  Stream.catch(() => Stream.empty),
                ),
          ),
        ),
      ),
      Subscription.make(
        "worktrees-directory-support",
        Stream.unwrap(
          Effect.map(Effect.serviceOption(ServerConfig.ServerConfig), (config) =>
            Option.isNone(config)
              ? Stream.empty
              : config.value.config.pipe(
                  ServerConfig.selectConfig(["environment"], (value) =>
                    WorktreesSettingsMessage.ReceivedWorktreesDirectorySupport({
                      supported: value.environment.capabilities.worktreesDirectory === true,
                    }),
                  ),
                  Stream.catch(() => Stream.empty),
                ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      // apps/web hides environment-only rows for any picked project, even one not on this machine.
      const environmentWide =
        projectScopeMembers(h.props).length > 0 || (h.props.projectScope ?? null) !== null;
      const settings =
        model.settings && scopedDataSettings(model.settings, projectScopeMembers(h.props));
      const layers = (key: Exclude<keyof DataServerSettings, "projectSettingsOverrides">) =>
        InheritanceBadge(h, m, h.props, model.settings, key);
      if (settings === null) {
        return Settings.Page(h).children(
          model.error ? Alert(h, { variant: "error" }).children(model.error) : null,
          Settings.Section(h, {
            title: m(msg({ context: "settings section about creating worktrees" })`Creation`),
            children: [
              Settings.SkeletonRows(h, {
                label: m(msg("Loading worktree settings")),
                controls: ["select", "switch", "select"],
              }),
            ],
          }),
        );
      }
      const change = (patch: DataSettingsPatch) =>
        WorktreesSettingsMessage.ChangedSetting({ patch });
      const scopeMembers = projectScopeMembers(h.props);
      // apps/web's project-scope reset: shown while the project overrides the setting, and it
      // clears that override; otherwise the row's own reset to the environment default.
      const resetFor = (
        key: OverrideKey,
        environmentChanged: boolean,
        label: string,
        onEnvironmentReset: WorktreesSettingsMessage,
      ) =>
        environmentWide
          ? scopeMembers.some((member) =>
              Object.hasOwn(model.settings?.projectSettingsOverrides[member] ?? {}, key),
            )
            ? Settings.ResetButton(h, {
                label,
                resolve: m,
                onPress: WorktreesSettingsMessage.PressedClearOverride({ key }),
              })
            : null
          : environmentChanged
            ? Settings.ResetButton(h, { label, resolve: m, onPress: onEnvironmentReset })
            : null;
      const draft = (key: DraftKey) => model.drafts[key];
      const retention = (key: RetentionKey, label: string) =>
        DataRetentionControl(h, {
          m,
          key,
          label,
          value: cleanupRules(settings)[key],
          draft: model.retentionDrafts[key],
          minimum: RETENTION_MINIMUM[key],
          onToggle: (enabled) => WorktreesSettingsMessage.ToggledRetention({ key, enabled }),
          onUpdate: (value) => WorktreesSettingsMessage.UpdatedRetention({ key, value }),
          onCommit: (value) => WorktreesSettingsMessage.CommittedRetention({ key, value }),
          onLeave: () => WorktreesSettingsMessage.LeftRetention({ key }),
        });
      const draftInput = (key: DraftKey, value: string) => ({
        value: draft(key) ?? value,
        onInput: ({ value }: { readonly value: string }) =>
          WorktreesSettingsMessage.UpdatedDraft({ key, value }),
        onChange: ({ value }: { readonly value: string }) =>
          WorktreesSettingsMessage.CommittedDraft({ key, value }),
      });
      const defaults = DEFAULT_DATA_SETTINGS;
      const cleanup = cleanupRules(settings);
      const members = projectScopeMembers(h.props);
      const mode = cleanupMode(settings);
      const environmentSettings = model.settings;
      const mixedModes =
        environmentSettings !== null &&
        members.some(
          (member) => cleanupMode(scopedDataSettings(environmentSettings, [member])) !== mode,
        );
      const rule = (rules: Partial<WorktreeCleanupRules>) =>
        WorktreesSettingsMessage.ChangedSetting({
          patch: cleanupRulePatch(model, members, rules),
        });
      const showRules = !environmentWide || (!mixedModes && mode === "custom");
      const directory = draftInput("worktreesDirectory", settings.worktreesDirectory);
      const prefix = draftInput("branchNamePrefix", settings.branchNamePrefix);
      const instructions = draftInput("branchNameInstructions", settings.branchNameInstructions);

      return Settings.Page(h).children(
        model.error ? Alert(h, { variant: "error" }).children(model.error) : null,
        Settings.Section(h, {
          title: m(msg({ context: "settings section about creating worktrees" })`Creation`),
          id: "worktree-creation",
          children: [
            environmentWide || !model.worktreesDirectorySupported
              ? null
              : Settings.Row(h, {
                  id: "storage-worktrees-location",
                  title: m(msg("Worktree location")),
                  badge: layers("worktreesDirectory"),
                  description: m(
                    msg(
                      "Folder where new worktrees are created, on any drive, such as D:\\worktrees or ~/worktrees. Existing worktrees stay where they are. Leave empty to use the T3 home folder.",
                    ),
                  ),
                  reset:
                    settings.worktreesDirectory !== ""
                      ? Settings.ResetButton(h, {
                          label: m(msg("Reset worktree location to default")),
                          onPress: change({ worktreesDirectory: "" }),
                        })
                      : null,
                  control: Input(h, {
                    value: directory.value,
                    onUpdate: (value) => directory.onInput({ value }),
                  })
                    .attr("type", "text")
                    .attr("aria-label", m(msg("Worktree location")))
                    .attr("placeholder", m(msg("Default")))
                    .attr("autocapitalize", "none")
                    .attr("spellcheck", "false")
                    .on("change", directory.onChange),
                }),
            Settings.Row(h, {
              id: "start-from-origin",
              title: m(msg("Start from remote")),
              badge: layers("newWorktreesStartFromOrigin"),
              description: m(
                msg(
                  "Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.",
                ),
              ),
              reset: resetFor(
                "newWorktreesStartFromOrigin",
                settings.newWorktreesStartFromOrigin !== defaults.newWorktreesStartFromOrigin,
                m(msg("Reset new worktrees start from remote to default")),
                change({ newWorktreesStartFromOrigin: defaults.newWorktreesStartFromOrigin }),
              ),
              control: Switch(h, {
                checked: settings.newWorktreesStartFromOrigin,
                label: m(msg("Start new worktrees from remote by default")),
                onToggle: change({
                  newWorktreesStartFromOrigin: !settings.newWorktreesStartFromOrigin,
                }),
              }),
            }),
            Settings.AdvancedFold(h, {
              open: model.openFolds.includes("creation"),
              resolve: m,
              onToggle: WorktreesSettingsMessage.ToggledAdvanced({ fold: "creation" }),
              children: [
                Settings.Row(h, {
                  id: "worktree-submodules",
                  title: m(msg("Submodules")),
                  badge: layers("worktreeSubmodules"),
                  description: environmentWide
                    ? m(msg("How new worktrees in this project populate git submodules."))
                    : m(
                        msg(
                          "How new worktrees populate git submodules. Projects and their t3.json can override it.",
                        ),
                      ),
                  reset: resetFor(
                    "worktreeSubmodules",
                    settings.worktreeSubmodules !== null,
                    m(msg("Reset worktree submodules to default")),
                    change({ worktreeSubmodules: null }),
                  ),
                  control: SettingsSelect(h, {
                    key: "select-1",
                    width: "w-full sm:w-auto sm:min-w-40",
                    label: m(msg("Worktree submodules")),
                    value: settings.worktreeSubmodules ?? "recursive",
                    options: SUBMODULE_CHOICES.map((choice) => ({
                      ...choice,
                      label: m(choice.label),
                    })),
                    onChange: (value) => change({ worktreeSubmodules: value }),
                  }),
                }),
              ],
            }),
          ],
        }),
        Settings.Section(h, {
          title: m(msg("Branches")),
          id: "worktree-branches",
          children: [
            Settings.Row(h, {
              id: "worktree-branch-naming",
              title: m(msg("Worktree branch naming")),
              badge: layers("branchNamingMode"),
              description: m(
                msg("Choose how new worktree branches are named from your first message."),
              ),
              status:
                settings.branchNamingMode === "semantic"
                  ? m(
                      msg(
                        "The model chooses a prefix that describes the work, such as feat/add-search, fix/login-timeout, or refactor/auth.",
                      ),
                    )
                  : null,
              reset: resetFor(
                "branchNamingMode",
                settings.branchNamingMode !== defaults.branchNamingMode,
                m(msg("Reset branch naming to default")),
                change({ branchNamingMode: defaults.branchNamingMode }),
              ),
              control: SettingsSelect(h, {
                key: "select-2",
                width: "w-full sm:w-auto sm:min-w-40",
                label: m(msg("Worktree branch naming")),
                value: settings.branchNamingMode,
                options: BRANCH_MODE_CHOICES.map((choice) => ({
                  ...choice,
                  label: m(choice.label),
                })),
                onChange: (value) => change({ branchNamingMode: value }),
              }),
            }),
            settings.branchNamingMode === "static"
              ? Settings.Row(h, {
                  title: m(msg("Branch prefix")),
                  badge: layers("branchNamePrefix"),
                  description: m(
                    msg(
                      "For example, t3 or t3/ produces t3/add-search. Leave empty for no prefix.",
                    ),
                  ),
                  reset: resetFor(
                    "branchNamePrefix",
                    settings.branchNamePrefix !== defaults.branchNamePrefix,
                    m(msg("Reset branch prefix to default")),
                    change({ branchNamePrefix: defaults.branchNamePrefix }),
                  ),
                  control: Input(h, {
                    value: prefix.value,
                    onUpdate: (value) => prefix.onInput({ value }),
                  })
                    .attr("type", "text")
                    .attr("aria-label", m(msg("Branch prefix")))
                    .attr("placeholder", m(msg("No prefix")))
                    .attr("autocapitalize", "none")
                    .attr("spellcheck", "false")
                    .on("change", prefix.onChange),
                })
              : null,
            settings.branchNamingMode === "custom"
              ? Settings.Row(h, {
                  title: m(msg("Branch naming instructions")),
                  badge: layers("branchNameInstructions"),
                  description: m(
                    msg(
                      "Appended to the naming prompt. The model returns the complete branch name; no prefix or suffix is added.",
                    ),
                  ),
                  reset: resetFor(
                    "branchNameInstructions",
                    settings.branchNameInstructions !== "",
                    m(msg("Reset branch naming instructions to default")),
                    change({ branchNameInstructions: "" }),
                  ),
                  children: [
                    Textarea(h, { size: "sm" })
                      .attr("aria-label", m(msg("Branch naming instructions")))
                      .attr("rows", "4")
                      .attr(
                        "placeholder",
                        m(msg("Use julius/ followed by the issue ID and a short description.")),
                      )
                      .class("mt-3 max-w-2xl")
                      .value(instructions.value)
                      .on("input", instructions.onInput)
                      .on("change", instructions.onChange),
                  ],
                })
              : null,
          ],
        }),
        environmentWide && !model.projectCleanupSupported
          ? Settings.Section(h, {
              title: m(msg("Cleanup")),
              id: "storage-worktrees",
              plain: true,
              children: [
                Settings.Note(h).children(
                  m(msg("Update the selected machines to configure project worktree cleanup.")),
                ),
              ],
            })
          : null,
        environmentWide && !model.projectCleanupSupported
          ? null
          : Settings.Section(h, {
              title: m(msg("Cleanup")),
              id: "storage-worktrees",
              children: [
                environmentWide
                  ? Settings.Row(h, {
                      title: m(msg("Automatic worktree cleanup")),
                      badge: layers("worktreeCleanup"),
                      description:
                        mode === "off"
                          ? m(msg("Keep this project's worktrees until you delete them manually."))
                          : mode === "custom"
                            ? m(msg("Use these rules for this project."))
                            : m(msg("Use each machine's worktree cleanup settings.")),
                      reset:
                        mode !== "inherit" || mixedModes
                          ? Settings.ResetButton(h, {
                              label: m(
                                msg`Reset ${{ title: m(msg("Automatic worktree cleanup")) }} to default`,
                              ),
                              onPress: change({ worktreeCleanup: null }),
                            })
                          : null,
                      control: SettingsSelect(h, {
                        key: "cleanup-mode",
                        width: "w-full sm:w-auto sm:min-w-40",
                        label: m(msg("Automatic worktree cleanup")),
                        value: mode,
                        options: CLEANUP_MODE_CHOICES.map((choice) => ({
                          ...choice,
                          label:
                            mixedModes && choice.value === mode ? m(msg("Mixed")) : m(choice.label),
                        })),
                        onChange: (value) =>
                          change({
                            worktreeCleanup:
                              value === "inherit"
                                ? null
                                : value === "off"
                                  ? { mode: "off" }
                                  : { mode: "custom", rules: cleanupRules(settings) },
                          }),
                      }),
                    })
                  : null,
                ...(showRules
                  ? [
                      Settings.Row(h, {
                        title: m(msg("Delete worktrees with deleted threads")),
                        description: m(
                          msg(
                            "Remove unused worktrees when active or archived threads are deleted. Worktrees with local changes are kept.",
                          ),
                        ),
                        control: Switch(h, {
                          checked: cleanup.worktreeOnDelete,
                          label: m(msg("Delete worktrees with deleted threads")),
                          onToggle: rule({ worktreeOnDelete: !cleanup.worktreeOnDelete }),
                        }),
                      }),
                      Settings.Row(h, {
                        title: m(msg("Delete merged worktrees")),
                        description: m(
                          msg(
                            "Remove worktrees whose pull request is merged and whose commits are included in the default branch.",
                          ),
                        ),
                        control: Switch(h, {
                          checked: cleanup.worktreeOnMerge,
                          label: m(msg("Delete merged worktrees")),
                          onToggle: rule({ worktreeOnMerge: !cleanup.worktreeOnMerge }),
                        }),
                      }),
                      Settings.Row(h, {
                        title: m(msg("Delete inactive worktrees")),
                        description: m(
                          msg(
                            "Remove worktrees after their threads have been inactive for this many days. Branches and thread history are kept.",
                          ),
                        ),
                        control: retention(
                          "worktreeAfterDays",
                          m(msg("Delete inactive worktrees")),
                        ),
                      }),
                      Settings.AdvancedFold(h, {
                        open: model.openFolds.includes("cleanup"),
                        resolve: m,
                        onToggle: WorktreesSettingsMessage.ToggledAdvanced({ fold: "cleanup" }),
                        children: [
                          Settings.Row(h, {
                            title: m(msg("Delete settled worktrees")),
                            description: m(
                              msg(
                                "Remove worktrees this many days after their thread settles. Set 0 days to remove them at the next cleanup. Branches and thread history are kept.",
                              ),
                            ),
                            control: retention(
                              "worktreeSettledAfterDays",
                              m(msg("Delete settled worktrees")),
                            ),
                          }),
                          Settings.Row(h, {
                            title: m(msg("Delete unchanged worktrees")),
                            description: m(
                              msg("Remove worktrees with no commits beyond the default branch."),
                            ),
                            control: Switch(h, {
                              checked: cleanup.worktreeUnchanged,
                              label: m(msg("Delete unchanged worktrees")),
                              onToggle: rule({ worktreeUnchanged: !cleanup.worktreeUnchanged }),
                            }),
                          }),
                          Settings.Row(h, {
                            id: "storage-worktree-keep-when",
                            title: m(msg("Keep worktrees with local changes")),
                            description: m(KEEP_WHEN_DESCRIPTIONS[cleanup.worktreeKeepWhen]),
                            control: SettingsSelect(h, {
                              key: "select-3",
                              width: "w-full sm:w-auto sm:min-w-40",
                              label: m(msg("Keep worktrees with local changes")),
                              value: cleanup.worktreeKeepWhen,
                              options: KEEP_WHEN_CHOICES.map((choice) => ({
                                ...choice,
                                label: m(choice.label),
                              })),
                              onChange: (value) => rule({ worktreeKeepWhen: value }),
                            }),
                          }),
                        ],
                      }),
                    ]
                  : []),
              ],
            }),
      );
    },
  })
  .pipe(Component.provide(UpdateDataSettings.layer));
