import { idleCompactionModeLabel } from "@t3tools/client-runtime/contract-labels";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  globalIdleCompaction,
  IdleCompactionMode,
  isManagedSettingPath,
  isSyncedServerSettingKey,
  type ManagedPolicySummary,
  PROJECT_FILE_BACKED_SETTINGS,
  type ProjectFileBackedSettingKey,
  resolveEnvironmentMachineKind,
  type ServerSettings,
  type SyncedServerSettingKey,
  type WorktreeSubmodules,
} from "@t3tools/contracts";
import { getSyncedKeyState, type SyncedKeyState } from "@t3tools/shared/settingsSync";
import { CheckIcon, ChevronRightIcon, LayersIcon } from "lucide-react";
import * as Equal from "effect/Equal";
import { mSource, msg, T, useGT, useMessages, plural, part, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import type { EnvironmentPresentation } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { resolveEnvModeLabel, WORKTREE_SUBMODULES_LABELS } from "../BranchToolbar.logic";
import { PULL_REQUEST_MERGE_METHOD_LABELS } from "../pullRequest/pullRequestDetail.logic";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import type { ProjectOverrideEntry, ScopedSettingsTarget, SettingField } from "./scopedSettings";
import {
  isProjectScopedSettingKey,
  overrideChangesField,
  pickSettingField,
} from "./scopedSettings";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "../../textDirection";

interface InheritanceLayer {
  readonly key: "project" | "environment" | "synced" | "t3.json" | "built-in";
  readonly label: string;
  readonly value: string;
  readonly effective: boolean;
  readonly set: boolean;
}

const WRITING_STYLE_LABELS: Record<string, string> = {
  repo_conventions: msg("Repository conventions"),
  conventional_commits: msg("Conventional Commits"),
  custom: msg("Custom instructions"),
};

const AGENT_FEEDBACK_MODE_LABELS: Record<string, string> = {
  off: msg("Off"),
  "on-request": msg("When I ask"),
  auto: msg("Automatic"),
};

const BACKGROUND_ACTIVITY_PROFILE_LABELS: Record<string, string | Msg> = {
  balanced: msg("Balanced"),
  performance: msg("Performance"),
  "battery-saver": msg("Battery saver"),
  custom: msg({ context: "background activity power profile" })`Advanced`,
};

function formatValue(
  key: keyof ServerSettings,
  value: unknown,
  resolve: MessageResolver = mSource,
): string {
  if (value === null || value === undefined) {
    return key === "pullRequestMergeMethod"
      ? resolve(msg("Last selected"))
      : key === "sidebarAutoSettleAfterDays"
        ? resolve(msg("Never"))
        : key === "defaultModelSelection"
          ? resolve(msg("Automatic"))
          : key === "sourceControlWriterModelSelection"
            ? resolve(msg("Text generation model"))
            : key === "reviewGuideModelSelection"
              ? resolve(msg("Source control writer model"))
              : key === "defaultThreadEnvMode" || key === "worktreeSubmodules"
                ? resolve(msg("Inherit"))
                : resolve(msg("Not set"));
  }
  if (typeof value === "boolean") {
    return value
      ? resolve(msg({ context: "setting value" })`On`)
      : resolve(msg({ context: "setting value" })`Off`);
  }
  if (typeof value === "number") {
    return key === "sidebarAutoSettleAfterDays"
      ? resolve(
          msg`${plural(
            { count: value },
            {
              one: part`${{ count: value }} day`,
              other: part`${{ count: value }} days`,
            },
          )}`,
        )
      : String(value);
  }
  if (typeof value === "string") {
    if (key === "defaultThreadEnvMode" && (value === "local" || value === "worktree")) {
      return resolveEnvModeLabel(value, resolve);
    }
    if (key === "worktreeSubmodules" && value in WORKTREE_SUBMODULES_LABELS) {
      return resolve(WORKTREE_SUBMODULES_LABELS[value as WorktreeSubmodules]);
    }
    if (key === "pullRequestMergeMethod" && value in PULL_REQUEST_MERGE_METHOD_LABELS) {
      return resolve(
        PULL_REQUEST_MERGE_METHOD_LABELS[value as keyof typeof PULL_REQUEST_MERGE_METHOD_LABELS],
      );
    }
    if (key === "idleCompaction" || key === "compactIdleThreads") {
      const mode = IdleCompactionMode.literals.find((candidate) => candidate === value);
      if (mode) return idleCompactionModeLabel(mode, resolve);
    }
    return value === "" ? resolve(msg("Empty")) : value;
  }
  if (Array.isArray(value)) {
    return resolve(
      msg`${plural(
        { count: value.length },
        {
          one: part`${{ count: value.length }} item`,
          other: part`${{ count: value.length }} items`,
        },
      )}`,
    );
  }
  if (typeof value === "object") {
    if (key === "backgroundActivity" && "profile" in value && typeof value.profile === "string") {
      const label = BACKGROUND_ACTIVITY_PROFILE_LABELS[value.profile];
      return label ? resolve(label) : value.profile;
    }
    if ("model" in value && typeof value.model === "string") return value.model;
    if ("mode" in value && typeof value.mode === "string") {
      if (key === "worktreeCleanup") {
        return value.mode === "off"
          ? resolve(msg({ context: "setting value" })`Off`)
          : resolve(msg({ context: "setting value" })`Custom`);
      }
      if (key === "agentFeedback") {
        const label = AGENT_FEEDBACK_MODE_LABELS[value.mode];
        return label ? resolve(label) : value.mode;
      }
      return key === "sourceControlWritingStyle"
        ? (() => {
            const label = WRITING_STYLE_LABELS[value.mode];
            return label ? resolve(label) : value.mode;
          })()
        : value.mode;
    }
  }
  return resolve(msg({ context: "setting value" })`Custom`);
}

function settingValueForLayer(settings: ServerSettings, key: keyof ServerSettings): unknown {
  return key === "idleCompaction" || key === "compactIdleThreads"
    ? globalIdleCompaction(settings)
    : settings[key];
}

export function isEnvironmentSettingCustomized(
  settings: ServerSettings,
  key: keyof ServerSettings,
  field?: SettingField,
): boolean {
  return !Equal.equals(
    pickSettingField(settingValueForLayer(settings, key), field),
    pickSettingField(settingValueForLayer(DEFAULT_SERVER_SETTINGS, key), field),
  );
}

/** Matches resolveProjectSettings order. */
export function environmentSyncState(
  config:
    | {
        readonly environment: { readonly capabilities?: { readonly settingsSync?: boolean } };
        readonly settings: ServerSettings;
        readonly managedPolicy?: ManagedPolicySummary | undefined;
      }
    | null
    | undefined,
  syncedKeys: readonly SyncedServerSettingKey[],
): {
  readonly active: boolean;
  readonly localOverride: boolean;
  readonly keyStates: readonly SyncedKeyState[];
} {
  if (
    config?.environment.capabilities?.settingsSync !== true ||
    !config.settings.syncSettingsEnabled ||
    syncedKeys.length === 0 ||
    syncedKeys.some((key) => isManagedSettingPath(config.managedPolicy, key))
  ) {
    return { active: false, localOverride: false, keyStates: [] };
  }
  const keyStates = syncedKeys.map((key) => getSyncedKeyState(config.settings, key));
  return {
    active: true,
    localOverride: keyStates.some((state) => state.localOverride),
    keyStates,
  };
}

export function settingInheritanceLayers(
  target: ScopedSettingsTarget,
  environmentSettings: ServerSettings,
  key: keyof ServerSettings,
  resolve: MessageResolver = mSource,
  field?: SettingField,
  syncState?: SyncedKeyState,
): readonly InheritanceLayer[] {
  const pick = (value: unknown): unknown => pickSettingField(value, field);
  const environmentValue = pick(settingValueForLayer(environmentSettings, key));
  const defaultValue = pick(settingValueForLayer(DEFAULT_SERVER_SETTINGS, key));
  const keySource = isProjectScopedSettingKey(key) ? target.sources[key] : "environment";
  const source =
    keySource === "project" &&
    !overrideChangesField(
      target.settings[key],
      settingValueForLayer(environmentSettings, key),
      field,
    )
      ? "environment"
      : keySource;
  const fileBacked = isProjectFileBackedSettingKey(key);
  const environmentSet =
    (!fileBacked && syncState?.hasFleetValue === true) ||
    !Equal.equals(environmentValue, defaultValue);
  const syncedKey = syncState !== undefined && isSyncedServerSettingKey(key);
  const localOverride = syncedKey && syncState.localOverride;
  const fileBackedUnset = fileBacked && !environmentSet;
  const layers: InheritanceLayer[] = [];
  if (target.projectId !== null && isProjectScopedSettingKey(key)) {
    layers.push({
      key: "project",
      label: resolve(msg("Project")),
      value:
        source === "project"
          ? formatValue(key, pick(target.settings[key]), resolve)
          : resolve(msg("Inherits")),
      effective: source === "project",
      set: source === "project",
    });
  }
  const syncedLabel = resolve(msg({ context: "setting layer synced across environments" })`Synced`);
  if (localOverride) {
    layers.push(
      {
        key: "environment",
        label: target.label,
        value: fileBackedUnset
          ? resolve(msg("Inherits"))
          : formatValue(key, environmentValue, resolve),
        effective: source === "environment" && !fileBackedUnset,
        set: !fileBackedUnset,
      },
      {
        key: "synced",
        label: syncedLabel,
        value: syncState.hasFleetValue
          ? formatValue(key, pick(syncState.fleetValue), resolve)
          : resolve(msg("Inherits")),
        effective: false,
        set: syncState.hasFleetValue,
      },
    );
  } else {
    layers.push({
      key: syncedKey ? "synced" : "environment",
      label: syncedKey ? syncedLabel : target.label,
      value: environmentSet
        ? formatValue(key, environmentValue, resolve)
        : resolve(msg("Inherits")),
      effective: source === "environment" && environmentSet,
      set: environmentSet,
    });
  }
  if (fileBacked && target.projectId !== null) {
    layers.push({
      key: "t3.json",
      label: "t3.json",
      value:
        source === "t3.json"
          ? formatValue(key, pick(target.settings[key]), resolve)
          : resolve(msg("Inherits")),
      effective: source === "t3.json",
      set: source === "t3.json",
    });
  }
  // File-backed defaults come from the resolver, not the schema's decoded null.
  const builtIn = fileBacked ? pick(PROJECT_FILE_BACKED_SETTINGS[key].builtIn) : defaultValue;
  layers.push({
    key: "built-in",
    label: resolve(msg({ context: "built-in default value" })`Default`),
    value: formatValue(key, builtIn, resolve),
    effective: source === "environment" && (fileBackedUnset || (!environmentSet && !localOverride)),
    set: true,
  });
  return layers;
}

function isProjectFileBackedSettingKey(
  key: keyof ServerSettings,
): key is ProjectFileBackedSettingKey {
  return Object.hasOwn(PROJECT_FILE_BACKED_SETTINGS, key);
}

export type SettingInheritanceState =
  | "default"
  | "environment"
  | "inherited"
  | "overridden"
  | "mixed";

export interface SettingOverridingProject extends ProjectOverrideEntry {
  readonly label: string;
  readonly open: () => void;
}

export function SettingInheritance({
  state,
  summary,
  targets,
  environments,
  keys,
  field,
  overridingProjects = [],
  onClearOverrides,
  onSetLocalOverride,
}: {
  state: SettingInheritanceState;
  summary: string;
  targets: readonly ScopedSettingsTarget[];
  environments: readonly Pick<
    EnvironmentPresentation,
    "environmentId" | "label" | "displayUrl" | "serverConfig"
  >[];
  keys: readonly (keyof ServerSettings)[];
  field?: SettingField | undefined;
  overridingProjects?: readonly SettingOverridingProject[];
  onClearOverrides?: (entries: readonly ProjectOverrideEntry[]) => void;
  onSetLocalOverride?: (
    environmentIds: readonly EnvironmentId[],
    syncedKeys: readonly (keyof ServerSettings)[],
    keepLocal: boolean,
  ) => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const scopeContext = useOptionalSettingsScope();
  const key = keys[0];
  if (!key || targets.length === 0) return null;
  const syncedKeys = keys.filter(isSyncedServerSettingKey);
  const isProjectScope = targets.some((target) => target.projectId !== null);
  const hasMultipleEnvironments = new Set(targets.map((target) => target.environmentId)).size > 1;
  const hasFleet = scopeContext?.hasSyncPeers === true;
  const overrideSummary =
    overridingProjects.length > 0
      ? gt`${{ summary }} · ${plural(
          { count: overridingProjects.length },
          {
            one: part`${{ count: overridingProjects.length }} project override`,
            other: part`${{ count: overridingProjects.length }} project overrides`,
          },
        )}`
      : summary;
  const chains = targets.flatMap((target) => {
    const environment = environments.find(
      (candidate) => candidate.environmentId === target.environmentId,
    );
    if (!environment?.serverConfig) return [];
    const labels = settingsScopeEnvironmentLabels(environment, environments);
    const path = scopeContext?.scope.members.find(
      (member) => member.environmentId === target.environmentId && member.id === target.projectId,
    )?.workspaceRoot;
    const secondary = [labels.secondary, path?.split(/[\\/]/).filter(Boolean).slice(-2).join("/")]
      .filter(Boolean)
      .join(" · ");
    const sync = environmentSyncState(environment.serverConfig, syncedKeys);
    const primarySyncState = syncedKeys[0] === key ? sync.keyStates[0] : undefined;
    const localOverride = sync.localOverride;
    const showSync = sync.active && (hasFleet || localOverride);
    const layers = settingInheritanceLayers(
      target,
      environment.serverConfig.settings,
      key,
      messages,
      field,
      showSync && (primarySyncState?.hasFleetValue || localOverride) ? primarySyncState : undefined,
    );
    const winningLayer = layers.find((layer) => layer.effective);
    return [
      {
        id: `${target.environmentId}:${target.projectId ?? ""}`,
        target,
        label: [labels.primary, secondary].filter(Boolean).join(" · "),
        machineLabel: [labels.primary, labels.secondary].filter(Boolean).join(" · "),
        overrides: environment.serverConfig.settings.projectSettingsOverrides,
        machine: resolveEnvironmentMachineKind(environment.serverConfig),
        supportsSync: showSync,
        localOverride,
        layers,
        winningLayer,
        resolution: {
          winner: winningLayer?.key,
          localOverride,
          layers: layers.map(({ key, value }) => [key, value]),
          settings: keys.map((settingKey) => settingValueForLayer(target.settings, settingKey)),
        },
      },
    ];
  });
  const primary =
    chains.find(
      ({ target }) =>
        target.environmentId === scopeContext?.target?.environmentId &&
        target.projectId === scopeContext?.target?.projectId,
    ) ?? chains[0];
  const machineLabelFor = (environmentId: string) =>
    chains.find((entry) => entry.target.environmentId === environmentId)?.machineLabel ?? "";
  const groups: (typeof chains)[] = [];
  for (const chain of hasMultipleEnvironments && primary
    ? [primary, ...chains.filter((entry) => entry !== primary)]
    : chains) {
    const group =
      hasMultipleEnvironments &&
      groups.find(([first]) => first && Equal.equals(first.resolution, chain.resolution));
    if (group) group.push(chain);
    else groups.push([chain]);
  }
  return (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={gt`${{ overrideSummary }}. Show where this value comes from`}
              />
            }
          />
        }
        label={overrideSummary}
      >
        <LayersIcon
          className={cn(
            "size-3",
            state === "overridden" && "text-primary",
            state === "mixed" && "text-warning",
          )}
        />
      </SharedTooltipTrigger>
      <PopoverPopup align="start" width="md" padding="none">
        <div className="divide-y divide-border/60">
          {groups.map((members) => {
            const first = members[0];
            if (!first) return null;
            const { id, target, machine, layers, winningLayer } = first;
            const chain = (
              <ol role="list" className="text-sm">
                {layers.map((layer) => (
                  <li
                    key={layer.key}
                    className={cn(
                      "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                      layer.effective && "bg-foreground/[0.06]",
                    )}
                  >
                    <span
                      className={cn(
                        "min-w-0 truncate",
                        layer.effective ? "font-medium text-foreground" : "text-muted-foreground",
                      )}
                    >
                      {layer.key === "environment" ? gt`Environment` : layer.label}
                    </span>
                    <span
                      className={cn(
                        "flex items-center gap-1.5 tabular-nums",
                        layer.effective
                          ? "text-foreground"
                          : layer.set
                            ? "text-muted-foreground"
                            : "text-muted-foreground/60",
                      )}
                    >
                      <span dir="ltr" className="max-w-32 truncate">
                        {layer.value}
                      </span>
                      {layer.effective ? (
                        <CheckIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                      ) : (
                        <span aria-hidden className="size-3.5 shrink-0" />
                      )}
                    </span>
                  </li>
                ))}
              </ol>
            );
            return (
              <section key={id} className="px-3 py-2.5">
                {!hasMultipleEnvironments ? (
                  <h4 className="flex items-center gap-1.5 pb-1.5 text-xs font-medium text-muted-foreground">
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={machine}
                      className="size-3.5 shrink-0"
                    />
                    <span dir="auto" className="min-w-0 truncate">
                      {target.label}
                    </span>
                  </h4>
                ) : null}
                {hasMultipleEnvironments && groups.length > 1 ? (
                  <Collapsible>
                    <CollapsibleTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="sm-multiline"
                          className="w-full justify-start text-left"
                        />
                      }
                    >
                      <span className="flex w-full min-w-0 flex-col">
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            dir="ltr"
                            className="min-w-0 flex-1 truncate text-sm text-foreground tabular-nums"
                          >
                            {winningLayer?.value}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {winningLayer?.key === "environment"
                              ? gt`Environment`
                              : winningLayer?.label}
                          </span>
                          <ChevronRightIcon
                            aria-hidden
                            className="size-3 shrink-0 text-muted-foreground [[data-panel-open]_&]:rotate-90"
                          />
                        </span>
                        <span className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
                          {members.map((member) => (
                            <span
                              key={member.id}
                              className="flex min-w-0 max-w-full items-center gap-1"
                            >
                              <EnvironmentMachineIcon
                                aria-hidden
                                kind={member.machine}
                                className="size-3 shrink-0"
                              />
                              <span dir="auto" className="truncate">
                                {member.label}
                              </span>
                            </span>
                          ))}
                        </span>
                      </span>
                    </CollapsibleTrigger>
                    <CollapsiblePanel>
                      <div className="pt-1.5">{chain}</div>
                    </CollapsiblePanel>
                  </Collapsible>
                ) : (
                  <>
                    {chain}
                    {hasMultipleEnvironments ? (
                      <p className="px-2 pt-1.5 text-xs text-muted-foreground">
                        <T>Same on all machines</T>
                      </p>
                    ) : null}
                  </>
                )}
                {!isProjectScope &&
                onSetLocalOverride &&
                syncedKeys.length > 0 &&
                members.every((member) => member.supportsSync) &&
                (first.localOverride || (hasFleet && !hasMultipleEnvironments)) ? (
                  <div className="px-2 pt-2">
                    <Button
                      size="xs-multiline"
                      variant="outline"
                      onClick={() =>
                        onSetLocalOverride(
                          members.map((member) => member.target.environmentId),
                          syncedKeys,
                          !first.localOverride,
                        )
                      }
                    >
                      {first.localOverride ? (
                        <T>Use synced value</T>
                      ) : (
                        <T>Keep different on this machine</T>
                      )}
                    </Button>
                  </div>
                ) : null}
                {(() => {
                  const overriding = overridingProjects.filter((project) =>
                    members.some((member) => member.target.environmentId === project.environmentId),
                  );
                  if (overriding.length === 0) return null;
                  const foldOverrides = hasMultipleEnvironments && overriding.length > 3;
                  const header = (
                    <div className="flex items-center justify-between gap-3 px-2 text-xs text-muted-foreground">
                      {foldOverrides ? (
                        <CollapsibleTrigger render={<InlineButton tone="muted" />}>
                          <ChevronRightIcon
                            aria-hidden
                            className="size-3 [[data-panel-open]_&]:rotate-90"
                          />
                          <T>Overridden by</T>
                        </CollapsibleTrigger>
                      ) : (
                        <span>
                          <T>Overridden by</T>
                        </span>
                      )}
                      {onClearOverrides ? (
                        <InlineButton onClick={() => onClearOverrides(overriding)}>
                          {overriding.length === 1 ? gt`Reset it` : gt`Reset all`}
                        </InlineButton>
                      ) : null}
                    </div>
                  );
                  const projects = (
                    <ul
                      role="list"
                      className={cn("mt-0.5 text-sm", foldOverrides && "max-h-48 overflow-y-auto")}
                    >
                      {overriding.map((project) => (
                        <li
                          key={`${project.environmentId}:${project.projectId}`}
                          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1"
                        >
                          <span className="flex min-w-0 flex-col items-start">
                            <InlineButton
                              className="min-w-0 max-w-full justify-start"
                              onClick={project.open}
                            >
                              <span className="truncate" dir={textDirection(project.label)}>
                                {project.label}
                              </span>
                            </InlineButton>
                            {hasMultipleEnvironments ? (
                              <span
                                dir="auto"
                                className="max-w-full truncate text-xs text-muted-foreground"
                              >
                                {machineLabelFor(project.environmentId)}
                              </span>
                            ) : null}
                          </span>
                          <span
                            dir="ltr"
                            className="max-w-32 truncate text-muted-foreground tabular-nums"
                          >
                            {isProjectScopedSettingKey(key)
                              ? formatValue(
                                  key,
                                  pickSettingField(
                                    members.find(
                                      (member) =>
                                        member.target.environmentId === project.environmentId,
                                    )?.overrides[project.projectId]?.[key],
                                    field,
                                  ),
                                  messages,
                                )
                              : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  );
                  return (
                    <div className="mt-2 border-t border-border/60 pt-2">
                      {foldOverrides ? (
                        <Collapsible>
                          {header}
                          <CollapsiblePanel>{projects}</CollapsiblePanel>
                        </Collapsible>
                      ) : (
                        <>
                          {header}
                          {projects}
                        </>
                      )}
                    </div>
                  );
                })()}
              </section>
            );
          })}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
