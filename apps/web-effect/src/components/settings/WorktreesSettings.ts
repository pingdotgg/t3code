import { isManagedSettingPath, ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import type {
  BranchNamingMode,
  WorktreeCleanupRules,
  WorktreeKeepWhen,
} from "@t3tools/contracts/settings";
import type { WorktreeSubmodules } from "@t3tools/contracts/environment";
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
import * as Environments from "../../services/Environments.ts";
import {
  dataSettingsSubscription,
  PendingPatches,
  settledWrite,
  withPendingPatches,
} from "./dataServerSettings.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import {
  clampRetentionDays,
  DataRetentionControl,
  RETENTION_DRAFT_DAYS,
  RetentionInput,
} from "./DataUi.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { type FoldTargets, foldsHoldingTarget, openFoldsOnSearchJump } from "./searchFallbacks.ts";
import { LoadSettingsWriteGrant } from "./SettingsWriteGrant.ts";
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
  pendingPatches: PendingPatches,
  error: Schema.NullOr(Schema.String),
  drafts: Schema.Record(Schema.String, Schema.String),
  retentionDrafts: Schema.Record(Schema.String, Schema.NullOr(Schema.Number)),
  retentionResets: Schema.Number,
  openFolds: Schema.Array(Schema.String),
  /** Every environment in scope can store a project's own cleanup rules. */
  projectCleanupSupported: Schema.Boolean,
  /** The server can create worktrees in a chosen folder (apps/web hides the row otherwise). */
  worktreesDirectorySupported: Schema.Boolean,
  /** The server honors fast worktree checkout; older Windows and Linux servers do not. */
  fastWorktreeCheckoutSupported: Schema.Boolean,
  /** The server cleans up storage, runs settled-worktree cleanup, and runs cleanup on demand. */
  storageCleanupSupported: Schema.Boolean,
  settledCleanupSupported: Schema.Boolean,
  cleanupRunSupported: Schema.Boolean,
  /** The administrator's policy, whose locked paths make rows inert. */
  managedPolicy: Schema.NullOr(ManagedPolicySummary),
  /** This connection holds the settings-write scope; true until the host answers. */
  canWrite: Schema.Boolean,
  /** An environment of "All environments" is offline, so a write here won't reach it. */
  someOffline: Schema.Boolean,
  /** The environment's settings could not be read; rows show defaults, inert. */
  settingsUnreachable: Schema.Boolean,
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
  EscapedRetention: { key: RetentionKey },
  ToggledAdvanced: { fold: Schema.String },
  JumpedIntoFold: { fold: Schema.String },
  ReceivedProjectCleanupSupport: { supported: Schema.Boolean },
  ReceivedWorktreesDirectorySupport: { supported: Schema.Boolean },
  ReceivedFastWorktreeCheckoutSupport: { supported: Schema.Boolean },
  ReceivedManagedPolicy: { policy: Schema.NullOr(ManagedPolicySummary) },
  ReceivedWriteGrant: { canWrite: Schema.Boolean },
  ReceivedSomeOffline: { offline: Schema.Boolean },
  ReceivedCleanupSupport: {
    storage: Schema.Boolean,
    settled: Schema.Boolean,
    run: Schema.Boolean,
  },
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
  pendingPatches: [...model.pendingPatches, patch],
});

// apps/web opens an Advanced fold when a settings search lands on a row inside it.
const FOLD_TARGETS: FoldTargets<string> = [
  ["creation", ["worktree-submodules", "worktree-fast-checkout"]],
  ["cleanup", ["storage-worktrees", "storage-worktree-keep-when"]],
];

export const WorktreesSettings = Html.component({
  name: "WorktreesSettings",
  props: SettingsSectionProps,
  model: WorktreesSettingsModel,
  message: WorktreesSettingsMessage,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({
        settings: null,
        pendingPatches: [],
        error: null,
        drafts: {},
        retentionDrafts: {},
        retentionResets: 0,
        // apps/web opens an Advanced fold when a settings search lands on a row inside it.
        openFolds: foldsHoldingTarget($.props.searchTarget, FOLD_TARGETS),
        projectCleanupSupported: true,
        worktreesDirectorySupported: true,
        fastWorktreeCheckoutSupported: false,
        storageCleanupSupported: true,
        settledCleanupSupported: true,
        cleanupRunSupported: true,
        managedPolicy: null,
        canWrite: true,
        someOffline: false,
        settingsUnreachable: false,
      }).run(
        LoadSettingsWriteGrant.make({
          environmentId: $.props.environmentId ?? $.props.serverSummary?.environmentId ?? null,
        }).pipe(
          Command.map((canWrite) => WorktreesSettingsMessage.ReceivedWriteGrant({ canWrite })),
        ),
      ),
    update: {
      ReceivedSettings: ($, { settings }) =>
        $.evolve({
          settings: withPendingPatches(settings, $.model.pendingPatches),
          settingsUnreachable: false,
        }),
      ReceivedProjectCleanupSupport: ($, { supported }) =>
        $.evolve({ projectCleanupSupported: supported }),
      ReceivedWorktreesDirectorySupport: ($, { supported }) =>
        $.evolve({ worktreesDirectorySupported: supported }),
      ReceivedFastWorktreeCheckoutSupport: ($, { supported }) =>
        $.evolve({ fastWorktreeCheckoutSupported: supported }),
      ReceivedManagedPolicy: ($, { policy }) => $.evolve({ managedPolicy: policy }),
      ReceivedWriteGrant: ($, { canWrite }) => $.evolve({ canWrite }),
      ReceivedSomeOffline: ($, { offline }) => $.evolve({ someOffline: offline }),
      ReceivedCleanupSupport: ($, { storage, settled, run }) =>
        $.evolve({
          storageCleanupSupported: storage,
          settledCleanupSupported: settled,
          cleanupRunSupported: run,
        }),
      PressedClearOverride: ($, { key }) => {
        const members = projectScopeMembers($.props);
        if ($.model.settings === null || members.length === 0) return $.model;
        const patch = clearOverridePatch($.model.settings, members, key);
        return $.set(withPatch($.model, patch)).run(saveSettings(patch));
      },
      // apps/web keeps the rows while the environment's settings can't be read, inert.
      FailedSettings: ($, { message }) =>
        $.model.settings === null
          ? $.evolve({ settingsUnreachable: true })
          : $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
      ChangedSetting: ($, { patch }) =>
        scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) => $.set(withPatch($.model, scoped)).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        ),
      SucceededUpdateDataSettings: ($, { settings }) =>
        $.evolve(settledWrite(settings, $.model.pendingPatches)),
      FailedUpdateDataSettings: ($, { message }) =>
        $.evolve({
          error: messagesFor($.reads.i18n.locale)(message),
          pendingPatches: (patches) => patches.slice(1),
        }),
      ToggledAdvanced: ($, { fold }) =>
        $.evolve({
          openFolds: (open) =>
            open.includes(fold) ? open.filter((entry) => entry !== fold) : [...open, fold],
        }),
      JumpedIntoFold: ($, { fold }) =>
        $.model.openFolds.includes(fold)
          ? $.model
          : $.evolve({ openFolds: (open) => [...open, fold] }),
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
        $.evolve({ retentionDrafts: (drafts) => ({ ...drafts, [key]: value }) }),
      LeftRetention: ($, { key }) => {
        const { [key]: _discarded, ...retentionDrafts } = $.model.retentionDrafts;
        return $.evolve({ retentionDrafts });
      },
      EscapedRetention: ($, { key }) => {
        const { [key]: _discarded, ...retentionDrafts } = $.model.retentionDrafts;
        return $.evolve({ retentionDrafts, retentionResets: (resets) => resets + 1 })
          .run(HtmlCommand.focus(RetentionInput.at(key), () => Component.noop))
          .run(HtmlCommand.select(RetentionInput.at(key), () => Component.noop));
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
        const members = projectScopeMembers($.props);
        const settingsNow = $.model.settings;
        const mixed =
          settingsNow !== null &&
          members.some((member) => scopedDataSettings(settingsNow, [member])[key] !== current);
        // apps/web saves only an edit that changed the value, or one that unifies mixed values.
        if (patch === null || (current === value.trim() && !mixed)) return $.evolve({ drafts });
        return scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) => $.set({ ...withPatch($.model, scoped), drafts }).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        );
      },
    },
    subscriptions: ({ props }) => [
      openFoldsOnSearchJump(props.searchTarget, FOLD_TARGETS, (fold) =>
        WorktreesSettingsMessage.JumpedIntoFold({ fold }),
      ),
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
      Subscription.make(
        "fast-worktree-checkout-support",
        Stream.unwrap(
          Effect.map(Effect.serviceOption(ServerConfig.ServerConfig), (config) =>
            Option.isNone(config)
              ? Stream.empty
              : config.value.config.pipe(
                  ServerConfig.selectConfig(["environment"], (value) =>
                    WorktreesSettingsMessage.ReceivedFastWorktreeCheckoutSupport({
                      supported: value.environment.capabilities.fastWorktreeCheckout === true,
                    }),
                  ),
                  Stream.catch(() => Stream.empty),
                ),
          ),
        ),
      ),
      Subscription.make(
        "offline-environments",
        Stream.unwrap(
          Effect.map(Effect.serviceOption(Environments.Environments), (environments) =>
            Option.isNone(environments)
              ? Stream.empty
              : environments.value.entries.pipe(
                  Stream.map((entries) => entries.some((entry) => entry.phase !== "connected")),
                  Stream.changes,
                  Stream.map((offline) =>
                    WorktreesSettingsMessage.ReceivedSomeOffline({ offline }),
                  ),
                ),
          ),
        ),
      ),
      Subscription.make(
        "managed-policy",
        Stream.unwrap(
          Effect.map(Effect.serviceOption(ServerConfig.ServerConfig), (config) =>
            Option.isNone(config)
              ? Stream.empty
              : config.value.config.pipe(
                  ServerConfig.selectConfig(["managedPolicy"], (value) =>
                    WorktreesSettingsMessage.ReceivedManagedPolicy({
                      policy: value.managedPolicy ?? null,
                    }),
                  ),
                  Stream.catch(() => Stream.empty),
                ),
          ),
        ),
      ),
      Subscription.make(
        "cleanup-support",
        Stream.unwrap(
          Effect.map(Effect.serviceOption(ServerConfig.ServerConfig), (config) =>
            Option.isNone(config)
              ? Stream.empty
              : config.value.config.pipe(
                  ServerConfig.selectConfig(["environment"], (value) =>
                    WorktreesSettingsMessage.ReceivedCleanupSupport({
                      storage: value.environment.capabilities.storageCleanup === true,
                      settled: value.environment.capabilities.settledWorktreeCleanup === true,
                      run: value.environment.capabilities.storageCleanupRun === true,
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
        model.settings === null
          ? model.settingsUnreachable
            ? DEFAULT_DATA_SETTINGS
            : null
          : scopedDataSettings(model.settings, projectScopeMembers(h.props));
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
      // apps/web's lockable paths: a project's own rules lock as worktreeCleanup.
      const cleanupPath = (rule: keyof WorktreeCleanupRules) =>
        environmentWide ? "worktreeCleanup" : `storageCleanup.${rule}`;
      const lockReason = (path: string): string | null => {
        if (model.settings === null) {
          return m(msg("Reconnect the selected environment to change this setting."));
        }
        const policy = model.managedPolicy;
        if (policy !== null && isManagedSettingPath(policy, path)) {
          return m(msg`Managed by ${{ organization: policy.organization }}.`);
        }
        if (model.canWrite) return null;
        const environments = h.props.serverSummary?.environmentLabel;
        return environments === undefined
          ? m(
              msg(
                "This connection lacks permission to change settings on the selected environment.",
              ),
            )
          : m(msg`This connection lacks permission to change settings on ${{ environments }}.`);
      };
      // apps/web's inert control: shown, unusable, and its focusable wrapper names why.
      const guarded = <C extends View.Children<WorktreesSettingsMessage> = []>(
        path: string,
        options: Parameters<typeof Settings.Row<WorktreesSettingsMessage, C>>[1],
      ) => {
        const reason = lockReason(path);
        return Settings.Row(
          h,
          reason === null
            ? options
            : {
                ...options,
                reset: null,
                control: Settings.InertControl(h, {
                  control: options.control,
                  reason,
                  label: options.title,
                }),
              },
        );
      };
      const scopeMembers = projectScopeMembers(h.props);
      // apps/web's project-scope reset: shown while the project overrides the setting, and it
      // clears that override; otherwise the row's own reset to the environment default.
      const resetFor = (
        key: OverrideKey,
        environmentChanged: boolean,
        label: string,
        onEnvironmentReset: WorktreesSettingsMessage,
        title: string,
      ) =>
        environmentWide
          ? scopeMembers.some((member) =>
              Object.hasOwn(model.settings?.projectSettingsOverrides[member] ?? {}, key),
            )
            ? Settings.ResetButton(h, {
                label: m(msg`Reset ${{ title }} to default`),
                tooltip: m(msg("Reset to inherited value")),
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
          resets: model.retentionResets,
          minimum: RETENTION_MINIMUM[key],
          onToggle: (enabled) => WorktreesSettingsMessage.ToggledRetention({ key, enabled }),
          onUpdate: (value) => WorktreesSettingsMessage.UpdatedRetention({ key, value }),
          onCommit: (value) => WorktreesSettingsMessage.CommittedRetention({ key, value }),
          onLeave: () => WorktreesSettingsMessage.LeftRetention({ key }),
          onEscape: () => WorktreesSettingsMessage.EscapedRetention({ key }),
        });
      const draftInput = (key: DraftKey, value: string) => ({
        value: draft(key) ?? value,
        onInput: ({ value }: { readonly value: string }) =>
          WorktreesSettingsMessage.UpdatedDraft({ key, value }),
        // apps/web saves these on blur only, never on Enter.
        onLeave: () =>
          draft(key) === undefined
            ? undefined
            : WorktreesSettingsMessage.CommittedDraft({ key, value: draft(key) ?? value }),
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
      // apps/web's mixed values: the picked project's checkouts here disagree.
      const mixedKey = (key: keyof DataServerSettings) =>
        environmentSettings !== null &&
        members.length > 1 &&
        members.some(
          (member) =>
            JSON.stringify(scopedDataSettings(environmentSettings, [member])[key]) !==
            JSON.stringify(settings[key]),
        );
      const mixedOrigin = mixedKey("newWorktreesStartFromOrigin");
      const mixedSubmodules = mixedKey("worktreeSubmodules");
      const mixedBranchMode = mixedKey("branchNamingMode");
      const mixedPrefix = mixedKey("branchNamePrefix");
      const mixedInstructions = mixedKey("branchNameInstructions");
      const mixedLabel = m(msg({ context: "values differ across targets" })`Mixed`);
      const directory = draftInput("worktreesDirectory", settings.worktreesDirectory);
      const prefix = draftInput("branchNamePrefix", mixedPrefix ? "" : settings.branchNamePrefix);
      const instructions = draftInput(
        "branchNameInstructions",
        mixedInstructions ? "" : settings.branchNameInstructions,
      );

      return Settings.Page(h).children(
        model.error ? Alert(h, { variant: "error" }).children(model.error) : null,
        Settings.Section(h, {
          title: m(msg({ context: "settings section about creating worktrees" })`Creation`),
          id: "worktree-creation",
          children: [
            environmentWide || !model.worktreesDirectorySupported
              ? null
              : guarded("worktreesDirectory", {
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
                    .attr("dir", "ltr")
                    .attr("aria-label", m(msg("Worktree location")))
                    .attr("placeholder", m(msg("Default")))
                    .attr("autocapitalize", "none")
                    .attr("spellcheck", "false")
                    .on("focusout", directory.onLeave),
                }),
            guarded("newWorktreesStartFromOrigin", {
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
                m(msg("Start from remote")),
              ),
              control: Switch(h, {
                checked: !mixedOrigin && settings.newWorktreesStartFromOrigin,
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
                guarded("worktreeSubmodules", {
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
                    m(msg("Submodules")),
                  ),
                  control: SettingsSelect(h, {
                    key: "select-1",
                    width: "w-full sm:w-auto sm:min-w-40",
                    label: m(msg("Worktree submodules")),
                    value: mixedSubmodules ? null : (settings.worktreeSubmodules ?? "recursive"),
                    placeholder: mixedLabel,
                    options: SUBMODULE_CHOICES.map((choice) => ({
                      ...choice,
                      label: m(choice.label),
                    })),
                    onChange: (value) => change({ worktreeSubmodules: value }),
                  }),
                }),
                // apps/web shows it only outside a project, where the server honors it.
                environmentWide || !model.fastWorktreeCheckoutSupported
                  ? null
                  : guarded("fastWorktreeCheckout", {
                      id: "worktree-fast-checkout",
                      title: m(msg("Fast worktree checkout")),
                      badge: layers("fastWorktreeCheckout"),
                      description: m(
                        msg(
                          "On Windows and Linux, prepares a new thread’s worktree while you type. If you don’t send, it’s deleted after five minutes. On a Mac, clones new worktrees from a cached checkout, which is deleted when you turn this off.",
                        ),
                      ),
                      control: Switch(h, {
                        checked: settings.fastWorktreeCheckout,
                        label: m(msg("Fast worktree checkout")),
                        onToggle: change({ fastWorktreeCheckout: !settings.fastWorktreeCheckout }),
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
            guarded("branchNamingMode", {
              id: "worktree-branch-naming",
              title: m(msg("Worktree branch naming")),
              badge: layers("branchNamingMode"),
              description: m(
                msg("Choose how new worktree branches are named from your first message."),
              ),
              status:
                !mixedBranchMode && settings.branchNamingMode === "semantic"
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
                m(msg("Worktree branch naming")),
              ),
              control: SettingsSelect(h, {
                key: "select-2",
                width: "w-full sm:w-auto sm:min-w-40",
                label: m(msg("Worktree branch naming")),
                value: mixedBranchMode ? null : settings.branchNamingMode,
                placeholder: mixedLabel,
                options: BRANCH_MODE_CHOICES.map((choice) => ({
                  ...choice,
                  label: m(choice.label),
                })),
                onChange: (value) => change({ branchNamingMode: value }),
              }),
            }),
            !mixedBranchMode && settings.branchNamingMode === "static"
              ? guarded("branchNamePrefix", {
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
                    m(msg("Branch prefix")),
                  ),
                  control: Input(h, {
                    value: prefix.value,
                    onUpdate: (value) => prefix.onInput({ value }),
                  })
                    .attr("type", "text")
                    .attr("dir", "ltr")
                    .attr("aria-label", m(msg("Branch prefix")))
                    .attr("placeholder", mixedPrefix ? mixedLabel : m(msg("No prefix")))
                    .attr("autocapitalize", "none")
                    .attr("spellcheck", "false")
                    .on("focusout", prefix.onLeave),
                })
              : null,
            !mixedBranchMode && settings.branchNamingMode === "custom"
              ? guarded("branchNameInstructions", {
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
                    m(msg("Branch naming instructions")),
                  ),
                  children: [
                    Textarea(h, { size: "sm" })
                      .attr("aria-label", m(msg("Branch naming instructions")))
                      .attr("dir", "auto")
                      .attr("rows", "4")
                      .attr(
                        "placeholder",
                        mixedInstructions
                          ? m(msg("Mixed. Enter instructions to apply to all selected targets."))
                          : m(msg("Use julius/ followed by the issue ID and a short description.")),
                      )
                      .class("mt-3 max-w-2xl")
                      .value(instructions.value)
                      .on("input", instructions.onInput)
                      .on("focusout", instructions.onLeave),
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
          : !model.storageCleanupSupported
            ? Settings.Section(h, {
                title: m(msg("Cleanup")),
                id: "storage-worktrees",
                plain: true,
                children: [
                  Settings.Note(h).children(
                    m(
                      msg(
                        "Update the selected environments to use storage cleanup, or choose a machine that supports it.",
                      ),
                    ),
                  ),
                ],
              })
            : Settings.Section(h, {
                title: m(msg("Cleanup")),
                id: "storage-worktrees",
                children: [
                  environmentWide
                    ? guarded("worktreeCleanup", {
                        title: m(msg("Automatic worktree cleanup")),
                        badge: layers("worktreeCleanup"),
                        description:
                          mode === "off"
                            ? m(
                                msg(
                                  "Keep this project's worktrees until you delete them manually.",
                                ),
                              )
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
                          value: mixedModes ? null : mode,
                          placeholder: m(msg({ context: "values differ across targets" })`Mixed`),
                          options: CLEANUP_MODE_CHOICES.map((choice) => ({
                            ...choice,
                            label: m(choice.label),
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
                        guarded(cleanupPath("worktreeOnDelete"), {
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
                        guarded(cleanupPath("worktreeOnMerge"), {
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
                        guarded(cleanupPath("worktreeAfterDays"), {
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
                            !model.settledCleanupSupported
                              ? null
                              : guarded(cleanupPath("worktreeSettledAfterDays"), {
                                  title: m(msg("Delete settled worktrees")),
                                  status:
                                    h.props.environmentId === null && model.someOffline
                                      ? m(msg("Offline machines will not get this setting"))
                                      : null,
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
                            guarded(cleanupPath("worktreeUnchanged"), {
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
                            !model.cleanupRunSupported
                              ? null
                              : guarded(cleanupPath("worktreeKeepWhen"), {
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
  .pipe(
    Component.provide(UpdateDataSettings.layer),
    Component.provide(LoadSettingsWriteGrant.layer),
  );
