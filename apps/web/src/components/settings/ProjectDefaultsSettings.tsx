import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import type { WorktreeSubmodules } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import type { ReactNode } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { shortcutContextForCommand, shortcutLabelForCommand } from "../../keybindings";
import {
  defaultModelSelectionsAreMixed,
  getCustomModelOptionsByInstance,
} from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { firstManagedDenial } from "../../state/managedPolicy";
import { EMPTY_SERVER_PROVIDERS, primaryServerKeybindingsAtom } from "../../state/server";
import { resolveEnvModeLabel, WORKTREE_SUBMODULES_LABELS } from "../BranchToolbar.logic";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { PULL_REQUEST_MERGE_METHOD_LABELS } from "../pullRequest/pullRequestDetail.logic";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { Switch } from "../ui/switch";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import type { ProjectSettingsCategory } from "./ProjectSettingsPanel";
import { ProjectSourceControlAccountRow } from "./SourceControlAccountSettings";
import {
  keybindingSearchAnchorId,
  useSearchableSetting,
  useSettingsSubsection,
} from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingSource,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const SECONDARY_THREAD_COMMAND = "chat.newWithoutProjectSecondary";
const AUTOMATIC_MACHINE = "automatic";

const WORKTREE_SUBMODULES_OPTIONS = ["recursive", "top-level", "none"] as const;
function isWorktreeSubmodules(value: string | null): value is WorktreeSubmodules {
  return value !== null && (WORKTREE_SUBMODULES_OPTIONS as readonly string[]).includes(value);
}

function SecondaryShortcutDescription() {
  const gt = useGT();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut = shortcutLabelForCommand(keybindings, SECONDARY_THREAD_COMMAND, {
    context: shortcutContextForCommand(keybindings, SECONDARY_THREAD_COMMAND),
  });
  return (
    <T>
      Starts a new thread without a project.{" "}
      <Link
        to="/settings/keybindings"
        hash={keybindingSearchAnchorId(SECONDARY_THREAD_COMMAND)}
        aria-label={gt`Change the secondary model shortcut`}
        className="underline underline-offset-2 hover:text-foreground"
      >
        <Var>{shortcut ?? gt`Set a shortcut`}</Var>
      </Link>
    </T>
  );
}

function SecondaryMachineRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { environments } = useEnvironments();
  const environmentId = useClientSettings((settings) => settings.secondaryThreadEnvironmentId);
  if (environments.length < 2) return null;
  const automatic = gt({ context: "secondary machine follows other threads" })`Automatic`;
  const selected = environments.find((entry) => entry.environmentId === environmentId);
  return (
    <SettingsRow
      devicePreference
      {...searchableSetting("secondary-machine")}
      description={gt`Where threads on the secondary model start.`}
      resetAction={
        environmentId !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset secondary machine to default`}
            onClick={() => updateClientSettings({ secondaryThreadEnvironmentId: null })}
          />
        ) : null
      }
      control={
        <Select
          value={selected?.environmentId ?? AUTOMATIC_MACHINE}
          onValueChange={(value) =>
            updateClientSettings({
              secondaryThreadEnvironmentId:
                environments.find((entry) => entry.environmentId === value)?.environmentId ?? null,
            })
          }
        >
          <SelectTrigger size="sm" aria-label={gt`Secondary machine`}>
            <SelectValue>{selected?.label ?? automatic}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={AUTOMATIC_MACHINE}>{automatic}</SelectItem>
            {environments.map((entry) => (
              <SelectItem key={entry.environmentId} value={entry.environmentId}>
                {entry.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function ProjectDefaultsSettings({ category }: { category: ProjectSettingsCategory }) {
  const subsection = useSettingsSubsection();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { scope, target, targets, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const clientSettings = useClientSettings();
  const updateSettings = useUpdateScopedSettings();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const presentation = resolveDefaultModelSettingsPresentation(
    {
      entries,
      providers,
      settings,
      projectId: target?.projectId ?? null,
    },
    m,
  );
  const selection = presentation.selection;
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const activeEntry = entries.find((entry) => entry.instanceId === selection?.instanceId);
  const mixedModel = defaultModelSelectionsAreMixed(
    clientSettings,
    targets.map((candidate) => ({
      projectId: candidate.projectId,
      settings: candidate.settings,
      providers: providersByEnvironment.get(candidate.environmentId) ?? EMPTY_SERVER_PROVIDERS,
    })),
  );
  const automaticModel =
    targets.length > 0 &&
    targets.every((candidate) => candidate.settings.defaultModelSelection === null);
  const mixedFallback = useScopedSettingsMixed(["fallbackModelSelection"]);
  const mixedSecondary = useScopedSettingsMixed(["secondaryModelSelection"]);
  const mixedPermissions = useScopedSettingsMixed(["defaultRuntimeMode"]);
  const PermissionIcon = runtimeModeConfig[settings.defaultRuntimeMode].icon;
  const mixedWorkspace = useScopedSettingsMixed(["defaultThreadEnvMode"]);
  const mixedAutoPull = useScopedSettingsMixed(["defaultAutoPull"]);
  const mixedAgentCredits = useScopedSettingsMixed(["removeAgentCreditsOnMerge"]);
  const mixedMergeMethod = useScopedSettingsMixed(["pullRequestMergeMethod"]);
  const modelSource = useScopedSettingSource(["defaultModelSelection"]);
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  // A repository's account is a setting of its environment, so its checkouts there share one row.
  const accountTargets = targets.flatMap((candidate, index) =>
    candidate.projectId === null ||
    targets.findIndex((other) => other.environmentId === candidate.environmentId) !== index
      ? []
      : [{ ...candidate, projectId: candidate.projectId }],
  );
  const unavailable = connectedEnvironments.length === 0;
  const effective = target
    ? resolveProjectSettings(target.settings, null, null, null).settings
    : null;

  const modelDisabledReason = useScopedModelDisabledReason(
    "defaultModelSelection",
    settings,
    entries,
  );
  const effortDisabledReason = selection
    ? modelDisabledReason(selection.instanceId, selection.model)
    : null;

  const setModel = (value: ModelSelection | null) => {
    const reason = value ? modelDisabledReason(value.instanceId, value.model) : null;
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt`Default model not saved`,
        description: reason,
      });
      return;
    }
    updateSettings({ defaultModelSelection: value });
  };

  const modelRow = (
    <SettingsRow
      serverScoped
      settingKeys={["defaultModelSelection"]}
      mixed={mixedModel}
      id="default-model"
      title={gt`Model`}
      description={
        isProjectScope
          ? gt`Model for new threads in this project.`
          : !unavailable && modelSource !== "project" && automaticModel && !mixedModel && selection
            ? gt`New threads use the current thread’s model or your last pick, then the model shown here. Projects can override this.`
            : gt`Default model for new threads. Projects can override it.`
      }
      status={
        mixedModel
          ? automaticModel
            ? gt`Automatic defaults differ. Select one environment or choose a shared model to edit effort.`
            : gt`Defaults differ. Select one environment or choose a shared model to edit effort.`
          : (presentation.providerNote ?? effortDisabledReason)
      }
      resetAction={
        settings.defaultModelSelection !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset default model to default`}
            onClick={() => setModel(null)}
          />
        ) : null
      }
      control={
        selection ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={representative?.environmentId ?? null}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={modelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              settingLabel={gt`Default model`}
              {...(mixedModel
                ? {
                    triggerLabel: automaticModel
                      ? gt`Automatic (mixed)`
                      : gt({ context: "values differ across targets" })`Mixed`,
                  }
                : {})}
              getModelDisabledReason={modelDisabledReason}
              onOpenProviderSetup={(instanceId) => {
                if (representative)
                  void navigate({
                    to: "/settings/providers",
                    search: { environmentId: representative.environmentId, instanceId },
                  });
              }}
              onInstanceModelChange={(instanceId, model) =>
                setModel(pickModelSelection(mixedModel ? null : selection, instanceId, model))
              }
            />
            {!mixedModel && !presentation.providerNote && !effortDisabledReason && activeEntry ? (
              <TraitsPicker
                provider={activeEntry.driverKind}
                models={activeEntry.models}
                model={selection.model}
                modelOptions={selection.options ?? []}
                closeOnClick={false}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  setModel(createModelSelection(selection.instanceId, selection.model, options))
                }
              />
            ) : null}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">
            {mixedModel
              ? gt({ context: "values differ across targets" })`Mixed`
              : gt`No providers available`}
          </span>
        )
      }
    />
  );
  const workspaceRow = (
    <SettingsRow
      serverScoped
      settingKeys={["defaultThreadEnvMode"]}
      mixed={mixedWorkspace}
      id={searchableSetting("new-threads").id}
      title={gt`Workspace`}
      description={
        isProjectScope
          ? gt`Where new threads in this project start.`
          : gt`Where new threads start. Projects and their t3.json can override it.`
      }
      resetAction={
        !isProjectScope && settings.defaultThreadEnvMode !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset default workspace to default`}
            onClick={() => updateSettings({ defaultThreadEnvMode: null })}
          />
        ) : null
      }
      control={
        <Select
          value={mixedWorkspace ? null : (effective?.defaultThreadEnvMode ?? null)}
          onValueChange={(value) => {
            if (value === "local" || value === "worktree")
              updateSettings({ defaultThreadEnvMode: value });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Default workspace`}>
            <SelectValue>
              {(value: string | null) =>
                value === "local" || value === "worktree"
                  ? resolveEnvModeLabel(value, m)
                  : unavailable
                    ? gt({ context: "setting value cannot be read" })`Unavailable`
                    : gt({ context: "values differ across targets" })`Mixed`
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="local">{resolveEnvModeLabel("local", m)}</SelectItem>
            <SelectItem value="worktree">{resolveEnvModeLabel("worktree", m)}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );

  const optionalModelRow = (row: {
    readonly settingKey: "fallbackModelSelection" | "secondaryModelSelection";
    readonly searchId: "fallback-model" | "secondary-model";
    readonly mixed: boolean;
    readonly description: ReactNode;
    readonly unsetLabel: string;
    readonly resetLabel: string;
    readonly notSavedTitle: string;
  }) => {
    const saved = settings[row.settingKey];
    const shown = saved ?? selection;
    const entry = entries.find((candidate) => candidate.instanceId === shown?.instanceId);
    const searchable = searchableSetting(row.searchId);
    const save = (value: ModelSelection | null) => updateSettings({ [row.settingKey]: value });
    return (
      <SettingsRow
        serverScoped
        settingKeys={[row.settingKey]}
        mixed={row.mixed}
        {...searchable}
        description={row.description}
        resetAction={
          row.mixed || saved !== null ? (
            <SettingResetButton ariaLabel={row.resetLabel} onClick={() => save(null)} />
          ) : null
        }
        control={
          shown ? (
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
              <ProviderModelPicker
                environmentId={representative?.environmentId ?? null}
                activeInstanceId={shown.instanceId}
                model={shown.model}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={getCustomModelOptionsByInstance(
                  settings,
                  providers,
                  shown.instanceId,
                  shown.model,
                  { keepHiddenSelection: saved !== null && !row.mixed },
                )}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                settingLabel={searchable.title}
                {...(row.mixed
                  ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                  : saved === null
                    ? { triggerLabel: row.unsetLabel }
                    : {})}
                getModelDisabledReason={modelDisabledReason}
                onInstanceModelChange={(instanceId, model) => {
                  const reason = modelDisabledReason(instanceId, model);
                  if (reason) {
                    toastManager.add({
                      type: "error",
                      title: row.notSavedTitle,
                      description: reason,
                    });
                    return;
                  }
                  save(pickModelSelection(row.mixed ? null : saved, instanceId, model));
                }}
              />
              {saved !== null && entry && !row.mixed ? (
                <TraitsPicker
                  provider={entry.driverKind}
                  models={entry.models}
                  model={saved.model}
                  modelOptions={saved.options ?? []}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    save(createModelSelection(saved.instanceId, saved.model, options))
                  }
                />
              ) : null}
            </div>
          ) : (
            <span className="text-sm text-muted-foreground">
              <T>No providers available</T>
            </span>
          )
        }
      />
    );
  };
  const fallbackRow = isProjectScope
    ? null
    : optionalModelRow({
        settingKey: "fallbackModelSelection",
        searchId: "fallback-model",
        mixed: mixedFallback,
        description: gt`Used for new threads when the default model's provider is out of usage.`,
        unsetLabel: gt({ context: "no fallback model" })`None`,
        resetLabel: gt`Reset fallback model to default`,
        notSavedTitle: gt`Fallback model not saved`,
      });
  const secondaryRows = isProjectScope ? null : (
    <>
      {optionalModelRow({
        settingKey: "secondaryModelSelection",
        searchId: "secondary-model",
        mixed: mixedSecondary,
        description: <SecondaryShortcutDescription />,
        unsetLabel: gt`Default model`,
        resetLabel: gt`Reset secondary model to default`,
        notSavedTitle: gt`Secondary model not saved`,
      })}
      <SecondaryMachineRow />
    </>
  );

  return (
    <SettingsSection
      {...subsection(
        category === "source-control" ? "source-control-defaults" : "project-defaults",
      )}
    >
      {category === "project" ? (
        <>
          {modelRow}
          {secondaryRows}
          {fallbackRow}
          {workspaceRow}
        </>
      ) : category === "general" ? (
        <>
          {modelRow}
          {secondaryRows}
          {fallbackRow}
          <SettingsRow
            serverScoped
            settingKeys={["defaultRuntimeMode"]}
            mixed={mixedPermissions}
            {...searchableSetting("default-permissions")}
            description={
              isProjectScope
                ? gt`Permissions for new threads in this project.`
                : gt`Default permissions for new threads. Projects can override them.`
            }
            resetAction={
              settings.defaultRuntimeMode !== DEFAULT_SERVER_SETTINGS.defaultRuntimeMode ? (
                <SettingResetButton
                  ariaLabel={gt`Reset default permissions to default`}
                  onClick={() =>
                    updateSettings({
                      defaultRuntimeMode: DEFAULT_SERVER_SETTINGS.defaultRuntimeMode,
                    })
                  }
                />
              ) : null
            }
            control={
              <Select
                value={mixedPermissions ? null : settings.defaultRuntimeMode}
                onValueChange={(value) => {
                  if (value) updateSettings({ defaultRuntimeMode: value });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Default permissions`}>
                  {!mixedPermissions && (
                    <PermissionIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <SelectValue>
                    {mixedPermissions
                      ? gt({ context: "values differ across targets" })`Mixed`
                      : m(runtimeModeConfig[settings.defaultRuntimeMode].label)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {runtimeModeOptions.map((mode) => {
                    const option = runtimeModeConfig[mode];
                    const Icon = option.icon;
                    const managedReason = firstManagedDenial(
                      connectedEnvironments.map(
                        (environment) => environment.serverConfig?.managedPolicy,
                      ),
                      (policy) => managedRuntimeModeDenial(policy, mode, m),
                    );
                    return (
                      <SelectItem
                        key={mode}
                        value={mode}
                        disabled={managedReason !== undefined}
                        className="min-w-64"
                      >
                        <div className="grid gap-0.5">
                          <span className="inline-flex items-center gap-1.5 font-medium">
                            <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                            {m(option.label)}
                          </span>
                          <span className="text-xs leading-4 text-muted-foreground">
                            {managedReason ?? m(option.description)}
                          </span>
                        </div>
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            }
          />
          {workspaceRow}
        </>
      ) : (
        <>
          {isProjectScope
            ? accountTargets.map((candidate) => (
                <ProjectSourceControlAccountRow
                  key={candidate.environmentId}
                  environmentId={candidate.environmentId}
                  projectId={candidate.projectId}
                  environmentLabel={accountTargets.length > 1 ? candidate.label : null}
                />
              ))
            : null}
          <SettingsRow
            serverScoped
            settingKeys={["defaultAutoPull"]}
            mixed={mixedAutoPull}
            id="automatic-pull"
            title={gt`Automatically pull`}
            description={
              isProjectScope
                ? gt`Keeps this project's default branch current when the checkout has no local changes or commits.`
                : gt`Keeps the default branch current when the checkout has no local changes or commits. Projects can override it.`
            }
            resetAction={
              settings.defaultAutoPull ? (
                <SettingResetButton
                  ariaLabel={gt`Reset default automatic pull to default`}
                  tooltip={gt`Reset automatic pull to off`}
                  onClick={() => updateSettings({ defaultAutoPull: false })}
                />
              ) : null
            }
            control={
              <Switch
                aria-label={gt`Default automatic pull`}
                mixed={mixedAutoPull}
                checked={mixedAutoPull ? false : settings.defaultAutoPull}
                onCheckedChange={(enabled) => updateSettings({ defaultAutoPull: enabled })}
              />
            }
          />
          <SettingsRow
            serverScoped
            settingKeys={["removeAgentCreditsOnMerge"]}
            mixed={mixedAgentCredits}
            {...searchableSetting("remove-agent-credits-on-merge")}
            description={gt`Remove recognized agent credit lines from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.`}
            resetAction={
              settings.removeAgentCreditsOnMerge ? (
                <SettingResetButton
                  ariaLabel={gt`Reset agent credit removal to default`}
                  tooltip={gt`Keep agent credits`}
                  onClick={() => updateSettings({ removeAgentCreditsOnMerge: false })}
                />
              ) : null
            }
            control={
              <Switch
                aria-label={gt`Remove agent credits when merging`}
                mixed={mixedAgentCredits}
                checked={mixedAgentCredits ? false : settings.removeAgentCreditsOnMerge}
                onCheckedChange={(enabled) =>
                  updateSettings({ removeAgentCreditsOnMerge: enabled })
                }
              />
            }
          />
          <SettingsRow
            serverScoped
            settingKeys={["pullRequestMergeMethod"]}
            mixed={mixedMergeMethod}
            {...searchableSetting("pull-request-merge-method")}
            description={
              isProjectScope
                ? gt`Pull requests in this project start with this method.`
                : gt`Pull requests start with this method. Last selected reuses whatever you chose most recently on this device.`
            }
            resetAction={
              settings.pullRequestMergeMethod !== null ? (
                <SettingResetButton
                  ariaLabel={gt`Reset default merge method to default`}
                  tooltip={gt`Reset to last selected`}
                  onClick={() => updateSettings({ pullRequestMergeMethod: null })}
                />
              ) : null
            }
            control={
              <Select
                value={mixedMergeMethod ? null : (settings.pullRequestMergeMethod ?? "last")}
                onValueChange={(value) => {
                  if (value === "last") updateSettings({ pullRequestMergeMethod: null });
                  else if (value === "merge" || value === "squash" || value === "rebase")
                    updateSettings({ pullRequestMergeMethod: value });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Default pull request merge method`}>
                  <SelectValue>
                    {(value: string | null) =>
                      value === "merge" || value === "squash" || value === "rebase"
                        ? m(PULL_REQUEST_MERGE_METHOD_LABELS[value])
                        : value === "last"
                          ? gt`Last selected`
                          : gt({ context: "values differ across targets" })`Mixed`
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="last">
                    <T>Last selected</T>
                  </SelectItem>
                  <SelectItem value="merge">{m(PULL_REQUEST_MERGE_METHOD_LABELS.merge)}</SelectItem>
                  <SelectItem value="squash">
                    {m(PULL_REQUEST_MERGE_METHOD_LABELS.squash)}
                  </SelectItem>
                  <SelectItem value="rebase">
                    {m(PULL_REQUEST_MERGE_METHOD_LABELS.rebase)}
                  </SelectItem>
                </SelectPopup>
              </Select>
            }
          />
        </>
      )}
    </SettingsSection>
  );
}

export function WorktreeSubmodulesRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, target, connectedEnvironments } = useSettingsScope();
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedSubmodules = useScopedSettingsMixed(["worktreeSubmodules"]);
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const unavailable = connectedEnvironments.length === 0;
  const effective = target
    ? resolveProjectSettings(target.settings, null, null, null).settings
    : null;

  return (
    <SettingsRow
      serverScoped
      settingKeys={["worktreeSubmodules"]}
      mixed={mixedSubmodules}
      {...searchableSetting("worktree-submodules")}
      description={
        isProjectScope
          ? gt`How new worktrees in this project populate git submodules.`
          : gt`How new worktrees populate git submodules. Projects and their t3.json can override it.`
      }
      resetAction={
        !isProjectScope && settings.worktreeSubmodules !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset worktree submodules to default`}
            onClick={() => updateSettings({ worktreeSubmodules: null })}
          />
        ) : null
      }
      control={
        <Select
          value={mixedSubmodules ? null : (effective?.worktreeSubmodules ?? null)}
          onValueChange={(value) => {
            if (isWorktreeSubmodules(value)) updateSettings({ worktreeSubmodules: value });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Worktree submodules`}>
            <SelectValue>
              {(value: string | null) =>
                isWorktreeSubmodules(value)
                  ? m(WORKTREE_SUBMODULES_LABELS[value])
                  : unavailable
                    ? gt({ context: "setting value cannot be read" })`Unavailable`
                    : gt({ context: "values differ across targets" })`Mixed`
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {WORKTREE_SUBMODULES_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {m(WORKTREE_SUBMODULES_LABELS[option])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
