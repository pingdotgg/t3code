import {
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  SYNCED_SERVER_SETTING_KEYS,
  isManagedSettingPath,
  isNullableProjectSettingsOverride,
  type ServerSettingsPatch,
  type ProjectScopedServerSettingKey,
  type SyncedServerSettingKey,
  type CodexMcpToolApproval,
  type EnvironmentId,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import { getSyncedKeyState, touchedSyncedKeysForPatch } from "@t3tools/shared/settingsSync";
import { msg } from "gt-i18n";
import type { ProjectGroup } from "./projectGrouping.ts";
import type {
  EnvironmentConnectionPhase,
  EnvironmentServerConfig,
} from "../connection/presentation.ts";

interface SettingsEnvironmentState {
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}

export function supportsSharedSettingsSync(environment: SettingsEnvironmentState): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

/** Connecting, or connected with its server config still arriving. */
export function isServerConfigPending(environment: SettingsEnvironmentState): boolean {
  return (
    environment.connection.phase === "connecting" ||
    (environment.connection.phase === "connected" && environment.serverConfig === null)
  );
}

/** Settings should say Loading, not "connect an environment": none is ready, but one is on its way. */
export function isSettingsConfigPending(environments: Iterable<SettingsEnvironmentState>): boolean {
  let pending = false;
  for (const environment of environments) {
    if (supportsSharedSettingsSync(environment)) return false;
    pending ||= isServerConfigPending(environment);
  }
  return pending;
}

/** Like `isSettingsConfigPending`, over the selected environments; a selected project waits only for its own. */
export function isSettingsScopeConfigPending(
  environments: Iterable<readonly [EnvironmentId, SettingsEnvironmentState]>,
  scope: {
    readonly selectedIds: ReadonlySet<EnvironmentId> | null;
    readonly selectedProjectKey: string | null;
    readonly projectGroups: readonly ProjectGroup[];
  },
): boolean {
  const members =
    scope.selectedProjectKey === null
      ? null
      : (scope.projectGroups.find((group) => group.key === scope.selectedProjectKey)?.members ??
        []);
  const inScope: SettingsEnvironmentState[] = [];
  for (const [environmentId, environment] of environments) {
    if (scope.selectedIds !== null && !scope.selectedIds.has(environmentId)) continue;
    if (
      members !== null &&
      !members.some((member) => member.project.environmentId === environmentId)
    ) {
      continue;
    }
    inScope.push(environment);
  }
  return isSettingsConfigPending(inScope);
}

export const T3_TOOLS_TITLE = msg("T3 Code tools");
export const alwaysAllowedCount = (count: number) => msg`${{ count }} always allowed`;

export function projectToolApprovals(
  targets: readonly {
    readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
    readonly projectId: ProjectId | null;
    readonly settings: ServerSettings;
  }[],
  groups: readonly ProjectGroup[],
) {
  return targets.flatMap(({ environment, projectId, settings }) =>
    settings.codexMcpToolApprovals
      .filter((approval) => projectId === null || approval.projectId === projectId)
      .map((approval) => {
        const group = groups.find(({ members }) =>
          members.some(
            ({ project }) =>
              project.environmentId === environment.environmentId &&
              project.id === approval.projectId,
          ),
        );
        const local = group?.members.filter(
          ({ project }) => project.environmentId === environment.environmentId,
        );
        const checkout =
          local && local.length > 1
            ? local.find(({ project }) => project.id === approval.projectId)?.project.workspaceRoot
            : group?.label;
        const provider =
          settings.providerInstances[approval.instanceId]?.displayName ??
          (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
        return {
          approval,
          environmentId: environment.environmentId,
          detail: [checkout ?? approval.projectId, provider, environment.label].join(" · "),
        };
      }),
  );
}

// Only revoke grants the user could see, even if another device saves one during the reset.
export function revokeToolApprovalWrites(
  entries: readonly {
    readonly environmentId: EnvironmentId;
    readonly approval: CodexMcpToolApproval;
  }[],
) {
  const byEnvironment = new Map<EnvironmentId, CodexMcpToolApproval[]>();
  for (const { environmentId, approval } of entries) {
    const approvals = byEnvironment.get(environmentId) ?? [];
    approvals.push(approval);
    byEnvironment.set(environmentId, approvals);
  }
  return Array.from(byEnvironment, ([environmentId, approvals]) => ({
    environmentId,
    patch: { revokeCodexMcpToolApprovals: approvals },
  }));
}

export type SettingsWriteScope = "all" | "selected";

export function settingsWriteScope(
  selectedIds: ReadonlySet<EnvironmentId> | null,
): SettingsWriteScope {
  return selectedIds === null ? "all" : "selected";
}

// Only the explicit All action follows newly connected environments. A full named set stays local.
export function toggleSettingsEnvironment(
  selected: ReadonlySet<EnvironmentId> | null,
  available: readonly { readonly environmentId: EnvironmentId }[],
  toggledId: EnvironmentId,
  known: readonly { readonly environmentId: EnvironmentId }[] = available,
): ReadonlySet<EnvironmentId> | null {
  if (!available.some((entry) => entry.environmentId === toggledId)) return selected;
  const ids = known.map((entry) => entry.environmentId);
  const next = new Set(selected ?? ids);
  if (next.has(toggledId)) next.delete(toggledId);
  else next.add(toggledId);
  return next;
}

// Sync can change before the write arrives. The server applies local intent only while enabled.
export function scopeSettingsPatch(
  patch: ServerSettingsPatch,
  scope: SettingsWriteScope,
  supportsSync: boolean,
): ServerSettingsPatch {
  if (scope === "all" || !supportsSync || patch.settingsSyncLocalOverrides !== undefined)
    return patch;
  const keys = touchedSyncedKeysForPatch(patch);
  return keys.length === 0
    ? patch
    : {
        ...patch,
        settingsSyncLocalOverrides: Object.fromEntries(keys.map((key) => [key, true])),
      };
}

export const SETTINGS_SYNC_TITLE = msg("Sync settings across environments");
export const SETTINGS_SYNC_DESCRIPTION = msg(
  "Share preferences with other connected environments that have sync turned on.",
);
const syncedSettingTitles = {
  responseStreamingMode: msg("Response streaming"),
  continueThreadsAfterServerUpdate: msg("Continue after restart"),
  speechProjectCustomWords: msg("Custom words"),
  defaultAutoPull: msg("Automatically pull"),
  githubStarPromptDismissed: msg("GitHub star prompt"),
  sidebarAutoSettleAfterDays: msg("Days before auto-settle"),
  idleCompaction: msg("Compact idle threads"),
  snoozeLimitedThreads: msg("Snooze until limits reset"),
  autoResumeLimitedThreads: msg("Resume after usage limits"),
  snoozePresets: msg("Snooze options"),
  hiddenThreadTags: msg("Hidden thread tags"),
  hideTaggedThreads: msg("Hide tagged threads"),
  threadGroupsEnabled: msg("Thread groups"),
  promptSuggestionsEnabled: msg("Suggest next prompt"),
  backgroundCompactionEnabled: msg("Background compaction"),
  sidebarAutoSettleKeepPullRequests: msg("Keep threads with a PR"),
  sidebarAutoSettleOnMerge: msg("Auto-settle merged threads"),
  defaultThreadEnvMode: msg("Default workspace"),
  newWorktreesStartFromOrigin: msg("Start from remote"),
  worktreeSubmodules: msg("Worktree submodules"),
  ghqCloneLayout: msg("Clone into host folders"),
  threadTitleInstructions: msg("Thread title instructions"),
  branchNamingMode: msg("Worktree branch naming"),
  branchNamePrefix: msg("Branch prefix"),
  branchNameInstructions: msg("Branch naming instructions"),
  removeAgentCreditsOnMerge: msg("Remove agent credits when merging"),
  reviewGuidesEnabled: msg("Review guides (beta)"),
  reviewGuideInstructions: msg("Review guide instructions"),
  pullRequestMergeMethod: msg("Default merge method"),
} satisfies Record<SyncedServerSettingKey, string>;

function settingsSyncControls(config: EnvironmentServerConfig) {
  if (config.environment.capabilities.settingsSync !== true) return null;
  const { settings, managedPolicy } = config;
  const enabled = settings.syncSettingsEnabled;
  const managed = isManagedSettingPath(managedPolicy, "syncSettingsEnabled");
  return {
    enabled,
    managed,
    managedNote: managed
      ? msg`Managed by ${{ organization: managedPolicy?.organization }}.`
      : undefined,
    entries: enabled
      ? SYNCED_SERVER_SETTING_KEYS.flatMap((key) => {
          if (isManagedSettingPath(managedPolicy, key)) return [];
          if (!getSyncedKeyState(settings, key).localOverride) return [];
          return [
            {
              key,
              title: syncedSettingTitles[key],
              detail: msg("Use synced value"),
              patch: { settingsSyncLocalOverrides: { [key]: false } },
            },
          ];
        })
      : [],
  };
}

export function settingsSyncTargets(
  targets: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverConfig: EnvironmentServerConfig;
  }[],
) {
  return targets.flatMap(({ environmentId, label, serverConfig }) => {
    const sync = settingsSyncControls(serverConfig);
    return sync ? [{ environmentId, label, sync }] : [];
  });
}

interface MobileSettingsDestination {
  readonly environment: {
    readonly environmentId: EnvironmentId;
    readonly serverConfig: EnvironmentServerConfig;
  };
  readonly projectId: ProjectId | null;
}

export function planMobileScopedSettingsPatch(
  targets: readonly MobileSettingsDestination[],
  scope: SettingsWriteScope | "project",
  patch: ServerSettingsPatch,
): ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly patch: ServerSettingsPatch }> {
  if (scope !== "project") {
    return targets.map(({ environment }) => ({
      environmentId: environment.environmentId,
      patch: scopeSettingsPatch(
        patch,
        scope,
        environment.serverConfig.environment.capabilities.settingsSync === true,
      ),
    }));
  }
  const keys = Object.keys(patch);
  if (
    keys.some(
      (key) => !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey),
    )
  ) {
    return [];
  }
  const writes = new Map<EnvironmentId, Record<string, unknown>>();
  for (const target of targets) {
    if (target.projectId === null) continue;
    const current =
      target.environment.serverConfig.settings.projectSettingsOverrides[target.projectId] ?? {};
    const next: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (
        value === null &&
        !isNullableProjectSettingsOverride(key as ProjectScopedServerSettingKey)
      ) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    const overrides = writes.get(target.environment.environmentId) ?? {};
    overrides[target.projectId] = next;
    writes.set(target.environment.environmentId, overrides);
  }
  return [...writes].map(([environmentId, projectSettingsOverrides]) => ({
    environmentId,
    patch: { projectSettingsOverrides } as ServerSettingsPatch,
  }));
}

export function planMobileScopedSettingsClear(
  targets: readonly MobileSettingsDestination[],
  keys: readonly ProjectScopedServerSettingKey[],
): ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly patch: ServerSettingsPatch }> {
  const writes = new Map<EnvironmentId, Record<string, unknown>>();
  for (const target of targets) {
    if (target.projectId === null) continue;
    const overrides = writes.get(target.environment.environmentId) ?? {};
    overrides[target.projectId] = clearProjectSettingsOverrides(
      target.environment.serverConfig.settings,
      target.projectId,
      keys,
    );
    writes.set(target.environment.environmentId, overrides);
  }
  return [...writes].map(([environmentId, projectSettingsOverrides]) => ({
    environmentId,
    patch: { projectSettingsOverrides } as ServerSettingsPatch,
  }));
}
