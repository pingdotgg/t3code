import type { ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  resolveGroupDefaultProject,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { effectiveSnoozed, hasQueuedTurnStart } from "@t3tools/client-runtime/state/thread-settled";
import { repositoryGroupingKeyOf, type ScopedProjectRef } from "@t3tools/contracts/environment";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type SandboxEntry } from "@t3tools/contracts/sandbox";
import {
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import {
  catalogEntryLabels,
  catalogEntrySshHosts,
  collectMatchedSandboxEnvironmentIds,
  extractSandboxNameFromCatalogEntry,
  findMatchingSandboxEnvironmentIds,
  findSandboxEntryForEnvironment,
  formatSandboxDisplayLabel,
  isSandboxAsleepErrorMessage,
  isSandboxCatalogEntry,
  isSandboxDeletedErrorMessage,
  isSandboxOwnedByUser,
  normalizeRepoIdentifier,
  partitionSandboxesByStatus,
  partitionT3Sandboxes,
  resolveSandboxSleepState,
  sandboxLabelsForEntry,
  selectDisconnectedConnectableSandboxes,
  shouldRefreshSandboxStatusOnDisconnect,
  summarizeSandboxUsage,
  type SandboxOwnerIdentity,
  type SandboxSleepState,
  type SandboxUsageSummary,
} from "@t3tools/client-runtime/state/sandbox-logic";
import { displaySandboxName, type SandboxNameScript } from "@t3tools/shared/sandbox/sandboxNames";
import { msg, mSource } from "gt-react";

import type { DraftSandboxTarget } from "../composerDraftStore";
import {
  hasPeerFallbackModels,
  providerNeedsSignInBeforeSend,
  withPeerFallbackModels,
} from "../components/chat/providerSignIn.logic";
import type { MessageResolver } from "../i18n/messages";

export {
  collectMatchedSandboxEnvironmentIds,
  extractSandboxNameFromCatalogEntry,
  findMatchingSandboxEnvironmentIds,
  findSandboxEntryForEnvironment,
  formatSandboxDisplayLabel,
  isSandboxAsleepErrorMessage,
  isSandboxCatalogEntry,
  isSandboxDeletedErrorMessage,
  isSandboxOwnedByUser,
  partitionSandboxesByStatus,
  partitionT3Sandboxes,
  resolveSandboxSleepState,
  selectDisconnectedConnectableSandboxes,
  shouldRefreshSandboxStatusOnDisconnect,
  summarizeSandboxUsage,
  type SandboxOwnerIdentity,
  type SandboxSleepState,
  type SandboxUsageSummary,
};

export const SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY = "t3code:sandbox-environment-ids:v1";
export const SANDBOX_ENVIRONMENT_NAMES_STORAGE_KEY = "t3code:sandbox-environment-names:v1";
export const DELETED_SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY =
  "t3code:deleted-sandbox-environment-ids:v1";
export const LAST_USED_NON_SANDBOX_ENVIRONMENT_STORAGE_KEY =
  "t3code:last-used-non-sandbox-environment:v1";

const EMPTY_SANDBOX_ENVIRONMENT_IDS: ReadonlySet<EnvironmentId> = new Set();

export function displaySandboxLabel(label: string, script: SandboxNameScript): string {
  if (script === "latin") return label;
  return displaySandboxName(formatSandboxDisplayLabel(label) ?? label, script);
}

export function displaySandboxEnvironmentName(
  label: string | null | undefined,
  script: SandboxNameScript,
): string | null {
  const name = formatSandboxDisplayLabel(label);
  return name === null ? null : displaySandboxName(name, script);
}

function safeRepositoryGroupingKey(
  repositoryIdentity: EnvironmentProject["repositoryIdentity"],
): string | null {
  if (!repositoryIdentity) return null;
  return typeof repositoryGroupingKeyOf === "function"
    ? repositoryGroupingKeyOf(repositoryIdentity)
    : null;
}

function safePhysicalProjectKey(project: EnvironmentProject): string | null {
  return typeof derivePhysicalProjectKey === "function" ? derivePhysicalProjectKey(project) : null;
}

function projectRepoIdentifier(project: EnvironmentProject): string | null {
  const remoteUrl =
    project.repositoryIdentity?.origin?.remoteUrl ??
    project.repositoryIdentity?.locator.remoteUrl ??
    project.repositoryIdentity?.webUrl;
  return normalizeRepoIdentifier(remoteUrl);
}

export function findDeletedSandboxEnvironmentIds(input: {
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly liveSandboxes: ReadonlyArray<
    Pick<SandboxEntry, "name" | "sshHost" | "s3EnvironmentId"> & {
      readonly profile?: string | null | undefined;
    }
  >;
  readonly hostEnvironmentId?: EnvironmentId | null;
  readonly persistedSandboxIds?: ReadonlySet<EnvironmentId>;
  readonly persistedSandboxNames?: ReadonlyMap<EnvironmentId, string>;
  readonly activeEnvironmentIds?: ReadonlySet<EnvironmentId>;
}): EnvironmentId[] {
  const liveNames = new Set(input.liveSandboxes.map((sandbox) => sandbox.name));
  const liveSshHosts = new Set(
    input.liveSandboxes.flatMap((sandbox) => (sandbox.sshHost ? [sandbox.sshHost] : [])),
  );
  const liveEnvironmentIds = new Set(
    input.liveSandboxes.flatMap((sandbox) =>
      sandbox.s3EnvironmentId ? [sandbox.s3EnvironmentId as EnvironmentId] : [],
    ),
  );
  const liveLabels = new Set<string>();
  for (const sandbox of input.liveSandboxes) {
    for (const label of sandboxLabelsForEntry(sandbox)) {
      liveLabels.add(label);
    }
  }
  const deleted: EnvironmentId[] = [];
  for (const [environmentId, entry] of input.catalogEntries) {
    if (environmentId === input.hostEnvironmentId) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    if (input.activeEnvironmentIds?.has(environmentId)) continue;
    const extractedName = extractSandboxNameFromCatalogEntry(entry);
    const persistedName = input.persistedSandboxNames?.get(environmentId)?.trim() || null;
    const isPersistedSandbox = input.persistedSandboxIds?.has(environmentId) === true;
    if (extractedName === null && !isPersistedSandbox && persistedName === null) continue;
    const candidateNames = new Set<string>();
    if (persistedName !== null) candidateNames.add(persistedName);
    if (extractedName !== null) candidateNames.add(extractedName);
    if (isPersistedSandbox) {
      const formattedLabel = formatSandboxDisplayLabel(entry.target.label);
      if (formattedLabel !== null) candidateNames.add(formattedLabel);
    }
    const isLive =
      liveEnvironmentIds.has(environmentId) ||
      [...candidateNames].some((name) => liveNames.has(name) || liveSshHosts.has(`sbx-${name}`)) ||
      catalogEntryLabels(entry).some((label) => liveLabels.has(label)) ||
      catalogEntrySshHosts(entry).some((host) => liveSshHosts.has(host));
    if (!isLive) {
      deleted.push(environmentId);
    }
  }
  return deleted;
}

export function collectSandboxEnvironmentIds(input: {
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly persistedSandboxIds: Iterable<EnvironmentId>;
  readonly matchedSandboxEnvironmentIds?: Iterable<EnvironmentId> | undefined;
  readonly localEnvironmentId?: EnvironmentId | null;
}): Set<EnvironmentId> {
  const result = new Set<EnvironmentId>();
  const hasCatalog = input.catalogEntries.size > 0;

  for (const id of input.persistedSandboxIds) {
    if (!hasCatalog || input.catalogEntries.has(id)) {
      result.add(id);
    }
  }

  for (const [environmentId, entry] of input.catalogEntries) {
    if (isSandboxCatalogEntry(entry)) {
      result.add(environmentId);
    }
  }

  if (input.matchedSandboxEnvironmentIds) {
    for (const id of input.matchedSandboxEnvironmentIds) {
      result.add(id);
    }
  }

  if (input.localEnvironmentId) {
    result.delete(input.localEnvironmentId);
  }

  return result;
}

/**
 * Selects the host environment through which sandbox control-plane operations can run: the local
 * or primary environment when present, or a connected non-sandbox environment on hosted web.
 */
export function selectSandboxHostEnvironmentId(input: {
  readonly localEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly connectionPhases: ReadonlyMap<EnvironmentId, string>;
  readonly sandboxEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly excludeEnvironmentId?: EnvironmentId | null;
}): EnvironmentId | null {
  if (
    input.localEnvironmentId !== null &&
    input.localEnvironmentId !== input.excludeEnvironmentId
  ) {
    return input.localEnvironmentId;
  }
  if (
    input.primaryEnvironmentId !== null &&
    input.primaryEnvironmentId !== input.excludeEnvironmentId
  ) {
    return input.primaryEnvironmentId;
  }
  for (const [environmentId, entry] of input.catalogEntries) {
    if (environmentId === input.excludeEnvironmentId) continue;
    if (!entry.enabled) continue;
    if (input.connectionPhases.get(environmentId) !== "connected") continue;
    if (input.sandboxEnvironmentIds.has(environmentId)) continue;
    if (isSandboxCatalogEntry(entry)) continue;
    return environmentId;
  }
  return null;
}

export function resolvePreferredNewThreadProjectRef(input: {
  readonly projectRef: ScopedProjectRef;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly localEnvironmentId: EnvironmentId | null;
  /** The device's chosen environment for new threads; it wins over the local one when it has the project. */
  readonly defaultEnvironmentId?: EnvironmentId | null;
  readonly sandboxEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly lastUsedNonSandboxEnvironmentId?: EnvironmentId | null;
  readonly groupingSettings: ProjectGroupingSettings;
  readonly preserveEnvironment?: boolean | undefined;
}): ScopedProjectRef {
  if (input.preserveEnvironment === true) {
    return input.projectRef;
  }

  const requested = input.projects.find(
    (candidate) =>
      candidate.environmentId === input.projectRef.environmentId &&
      candidate.id === input.projectRef.projectId,
  );
  if (!requested || requested.isScratch) {
    return input.projectRef;
  }

  const sandboxIds = input.sandboxEnvironmentIds ?? EMPTY_SANDBOX_ENVIRONMENT_IDS;
  const isRequestedSandbox = sandboxIds.has(requested.environmentId);
  const nonSandboxProjects = input.projects.filter(
    (candidate) => candidate.archivedAt == null && !sandboxIds.has(candidate.environmentId),
  );
  if (nonSandboxProjects.length === 0) {
    return input.projectRef;
  }

  const pickBestCandidate = (
    candidates: ReadonlyArray<EnvironmentProject>,
  ): EnvironmentProject | null => {
    if (candidates.length === 0) return null;

    for (const preferredId of [input.defaultEnvironmentId ?? null, input.localEnvironmentId]) {
      if (preferredId === null) continue;
      const preferredMatches = candidates.filter(
        (candidate) => candidate.environmentId === preferredId,
      );
      if (preferredMatches[0]) {
        return resolveGroupDefaultProject(
          preferredMatches[0],
          preferredMatches,
          input.groupingSettings,
        );
      }
    }

    const lastUsedRemoteId = input.lastUsedNonSandboxEnvironmentId ?? null;
    if (lastUsedRemoteId !== null && !sandboxIds.has(lastUsedRemoteId)) {
      const lastUsedMatches = candidates.filter(
        (candidate) => candidate.environmentId === lastUsedRemoteId,
      );
      if (lastUsedMatches[0]) {
        return resolveGroupDefaultProject(
          lastUsedMatches[0],
          lastUsedMatches,
          input.groupingSettings,
        );
      }
    }

    if (!isRequestedSandbox) {
      const requestedMatches = candidates.filter(
        (candidate) => candidate.environmentId === requested.environmentId,
      );
      if (requestedMatches.length > 0) {
        return requested;
      }
    }

    return resolveGroupDefaultProject(candidates[0]!, candidates, input.groupingSettings);
  };

  const logicalKey = deriveLogicalProjectKeyFromSettings(requested, input.groupingSettings);
  const logicalMatches = nonSandboxProjects.filter(
    (candidate) =>
      deriveLogicalProjectKeyFromSettings(candidate, input.groupingSettings) === logicalKey,
  );
  const logicalWinner = pickBestCandidate(logicalMatches);
  if (logicalWinner) {
    return scopeProjectRef(logicalWinner.environmentId, logicalWinner.id);
  }

  if (isRequestedSandbox) {
    const requestedRepoKey = safeRepositoryGroupingKey(requested.repositoryIdentity);
    const requestedRepoId = projectRepoIdentifier(requested);
    const physicalKey = input.groupingSettings?.sidebarProjectGroupLinks
      ? safePhysicalProjectKey(requested)
      : null;
    const linkedGroupKey =
      physicalKey !== null ? input.groupingSettings.sidebarProjectGroupLinks?.[physicalKey] : null;

    const fallbackMatches = nonSandboxProjects.filter((candidate) => {
      if (requestedRepoKey !== null) {
        const candidateRepoKey = safeRepositoryGroupingKey(candidate.repositoryIdentity);
        if (candidateRepoKey !== null && candidateRepoKey === requestedRepoKey) {
          return true;
        }
      }
      if (requestedRepoId !== null) {
        const candidateRepoId = projectRepoIdentifier(candidate);
        if (candidateRepoId !== null && candidateRepoId === requestedRepoId) {
          return true;
        }
      }
      if (linkedGroupKey) {
        if (
          deriveLogicalProjectKeyFromSettings(candidate, input.groupingSettings) === linkedGroupKey
        ) {
          return true;
        }
      }
      return false;
    });

    const fallbackWinner = pickBestCandidate(fallbackMatches);
    if (fallbackWinner) {
      return scopeProjectRef(fallbackWinner.environmentId, fallbackWinner.id);
    }
  }

  return input.projectRef;
}

/**
 * Formats an environment or sandbox label for compact UI badges by removing any leading
 * `"sbx "` catalog prefix and returning `null` when blank.
 */
/**
 * Determines whether a deleted sandbox environment can be removed from the connection catalog.
 * Disabled entries, and enabled ones holding no threads this client knows of, are removed. A
 * deleted sandbox never connects, so a shell that never loaded means no threads, not unknown.
 * One still holding cached threads is kept, paused, so its chat history stays readable.
 */
export function shouldForgetDeletedSandboxEnvironment(input: {
  readonly enabled: boolean;
  readonly threadCount: number;
}): boolean {
  return !input.enabled || input.threadCount === 0;
}

/**
 * Determines whether a sidebar draft should display a sandbox indicator badge and which label
 * and sleep state to show for it (sandbox target name/profile, existing sandbox name, or connected environment).
 */
export function resolveDraftSandboxIndicator(input: {
  readonly sandboxTarget?: DraftSandboxTarget | undefined;
  readonly isSandboxEnvironment: boolean;
  readonly environmentLabel: string | null;
  readonly environmentId?: EnvironmentId | undefined;
  readonly sleepStateByEnvironmentId?: ReadonlyMap<EnvironmentId, SandboxSleepState> | undefined;
  readonly sleepStateBySandboxName?: ReadonlyMap<string, SandboxSleepState> | undefined;
}): {
  readonly isSandbox: boolean;
  readonly label: string | null;
  readonly sleepState: SandboxSleepState | null;
} {
  const {
    sandboxTarget,
    isSandboxEnvironment,
    environmentLabel,
    environmentId,
    sleepStateByEnvironmentId,
    sleepStateBySandboxName,
  } = input;
  if (sandboxTarget?.mode === "new") {
    return {
      isSandbox: true,
      label: sandboxTarget.sandboxName?.trim() || sandboxTarget.profile?.trim() || null,
      sleepState: null,
    };
  }
  if (sandboxTarget?.mode === "existing") {
    const rawName = sandboxTarget.sandboxName?.trim() || null;
    const hasExactName = rawName !== null && sleepStateBySandboxName?.has(rawName) === true;
    const label = hasExactName ? rawName : formatSandboxDisplayLabel(rawName);
    const sleepState =
      (hasExactName
        ? sleepStateBySandboxName?.get(rawName)
        : label
          ? sleepStateBySandboxName?.get(label)
          : undefined) ?? null;
    return {
      isSandbox: true,
      label,
      sleepState,
    };
  }
  if (isSandboxEnvironment) {
    const rawLabel = environmentLabel?.trim() || null;
    const hasExactLabel = rawLabel !== null && sleepStateBySandboxName?.has(rawLabel) === true;
    const label = hasExactLabel ? rawLabel : formatSandboxDisplayLabel(rawLabel);
    const sleepState =
      (environmentId ? sleepStateByEnvironmentId?.get(environmentId) : undefined) ??
      (hasExactLabel
        ? sleepStateBySandboxName?.get(rawLabel)
        : label
          ? sleepStateBySandboxName?.get(label)
          : undefined) ??
      null;
    return {
      isSandbox: true,
      label,
      sleepState,
    };
  }
  return { isSandbox: false, label: null, sleepState: null };
}

const ACTIVE_SANDBOX_THREAD_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
const ACTIVE_SANDBOX_RUN_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

export type SandboxAutoSleepThreadLike = Pick<
  EnvironmentThreadShell,
  | "id"
  | "archivedAt"
  | "deletedAt"
  | "settledOverride"
  | "snoozedUntil"
  | "snoozedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingUserInputAt"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "latestUserMessageAt"
  | "latestRun"
  | "runtime"
> & {
  readonly pendingBackgroundTasks?: ReadonlyArray<unknown> | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
};

function isSandboxThreadRunning(thread: SandboxAutoSleepThreadLike, now: string): boolean {
  if (thread.runtime && ACTIVE_SANDBOX_THREAD_STATUSES.has(thread.runtime.status)) {
    return true;
  }
  if (thread.latestRun && ACTIVE_SANDBOX_RUN_STATUSES.has(thread.latestRun.status)) {
    return true;
  }
  if ((thread.pendingBackgroundTasks?.length ?? 0) > 0) {
    return true;
  }
  return hasQueuedTurnStart(thread, { now });
}

/**
 * Returns true when a manually settled thread leaves its sandbox with no other active,
 * unsettled, or running threads so the sandbox can safely be put to sleep.
 */
export function shouldSleepSandboxAfterSettlingThread(input: {
  readonly settledThreadId: ThreadId;
  readonly sandboxThreads: ReadonlyArray<SandboxAutoSleepThreadLike>;
  readonly now: string;
}): boolean {
  const liveThreads = input.sandboxThreads.filter(
    (thread) => thread.archivedAt == null && thread.deletedAt == null,
  );
  const settledThread = liveThreads.find((thread) => thread.id === input.settledThreadId);
  if (settledThread && settledThread.settledOverride !== "settled") {
    return false;
  }
  for (const thread of liveThreads) {
    if (isSandboxThreadRunning(thread, input.now)) {
      return false;
    }
    if (thread.id === input.settledThreadId) continue;
    if (thread.settledOverride === "settled") continue;
    if (effectiveSnoozed(thread, { now: input.now })) continue;
    return false;
  }
  return true;
}

function fallbackAntigravitySlashCommands(
  m: MessageResolver,
): ReadonlyArray<ServerProviderSlashCommand> {
  return [
    { name: "swarm", description: m(msg("Coordinate a team of agents on a shared board")) },
    { name: "plan", description: m(msg("Plan step by step before executing")) },
    { name: "goal", description: m(msg("Run a thorough task until the goal is achieved")) },
    { name: "teamwork", description: m(msg("Work with a team of autonomous agents")) },
    { name: "grill-me", description: m(msg("Align on a plan through an interactive interview")) },
    {
      name: "boost",
      description: m(msg("Deep thinking, strategic planning, and rigorous verification")),
    },
    { name: "learn", description: m(msg("Persist a learned preference or setup")) },
    { name: "browser", description: m(msg("Browse and interact with web applications")) },
    {
      name: "schedule",
      description: m(msg("Run an instruction on a recurring schedule or timer")),
    },
    { name: "compact", description: m(msg("Compact or summarize conversation context")) },
  ];
}

function orderedPeerEnvironmentIds(input: {
  readonly currentEnvironmentId: EnvironmentId | undefined;
  readonly primaryEnvironmentId: EnvironmentId | null | undefined;
  readonly providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>;
}): ReadonlyArray<EnvironmentId> {
  const orderedEnvironmentIds: EnvironmentId[] = [];
  if (input.primaryEnvironmentId && input.primaryEnvironmentId !== input.currentEnvironmentId) {
    orderedEnvironmentIds.push(input.primaryEnvironmentId);
  }
  for (const envId of input.providersByEnvironment.keys()) {
    if (envId !== input.currentEnvironmentId && envId !== input.primaryEnvironmentId) {
      orderedEnvironmentIds.push(envId);
    }
  }
  return orderedEnvironmentIds;
}

function hasUnloadedMachineCatalog(provider: ServerProvider): boolean {
  return (
    provider.catalogDigest !== undefined && provider.loadedCatalogDigest !== provider.catalogDigest
  );
}

function stripSyntheticSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  return commands.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name);
}

function withFallbackSlashCommandDescriptions(
  driver: ServerProvider["driver"],
  commands: ReadonlyArray<ServerProviderSlashCommand>,
  resolve: MessageResolver,
): ReadonlyArray<ServerProviderSlashCommand> {
  if (driver !== "antigravity" || commands.every((command) => command.description !== undefined)) {
    return commands;
  }
  const descriptions = new Map(
    fallbackAntigravitySlashCommands(resolve)
      .filter((command) => command.description !== undefined)
      .map((command) => [command.name, command.description!]),
  );
  return commands.map((command) => {
    if (command.description !== undefined) return command;
    const description = descriptions.get(command.name);
    return description === undefined ? command : { ...command, description };
  });
}

function mergeFallbackSlashCommands(
  existing: ReadonlyArray<ServerProviderSlashCommand>,
  fallback: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  if (existing.length === 0) return fallback;
  const seen = new Set(fallback.map((command) => command.name));
  const preserved = existing.filter((command) => !seen.has(command.name));
  return preserved.length === 0 ? fallback : [...fallback, ...preserved];
}

function collectFallbackSlashCommandsForDriver(input: {
  readonly driver: ServerProvider["driver"];
  readonly currentEnvironmentId: EnvironmentId | undefined;
  readonly primaryEnvironmentId: EnvironmentId | null | undefined;
  readonly providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>;
  readonly resolve: MessageResolver;
}): ReadonlyArray<ServerProviderSlashCommand> {
  for (const envId of orderedPeerEnvironmentIds(input)) {
    const envProviders = input.providersByEnvironment.get(envId);
    if (!envProviders) continue;
    // Workspace snapshots retain full command descriptions, whereas on-demand machine catalogs
    // only carry names (or a `/compact` stub before loading).
    for (const candidate of envProviders) {
      if (candidate.driver !== input.driver) continue;
      for (const snapshot of candidate.workspaceSnapshots ?? []) {
        const snapshotCommands = stripSyntheticSlashCommands(snapshot.slashCommands);
        if (snapshotCommands.length > 0) {
          return snapshotCommands;
        }
      }
    }
    for (const candidate of envProviders) {
      if (candidate.driver !== input.driver || hasUnloadedMachineCatalog(candidate)) continue;
      const machineCommands = stripSyntheticSlashCommands(candidate.slashCommands);
      if (machineCommands.length > 0) {
        return withFallbackSlashCommandDescriptions(input.driver, machineCommands, input.resolve);
      }
    }
  }
  if (input.driver === "antigravity") {
    return fallbackAntigravitySlashCommands(input.resolve);
  }
  return [];
}

/**
 * Fills empty or unloaded slash command catalogs from connected same-driver peers (or Antigravity
 * defaults) so commands like `/swarm` work before login, first session start, or catalog load.
 */
export function enrichProviderSlashCommandsFromPeers<P extends ServerProvider>(
  input: {
    readonly providers: ReadonlyArray<P>;
    readonly cwd: string | null | undefined;
    readonly currentEnvironmentId: EnvironmentId | undefined;
    readonly primaryEnvironmentId: EnvironmentId | null | undefined;
    readonly providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<P> {
  let changed = false;
  const next = input.providers.map((provider) => {
    const matchingSnapshot = input.cwd
      ? provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd)
      : undefined;
    const hasLoadedCommands = matchingSnapshot
      ? stripSyntheticSlashCommands(matchingSnapshot.slashCommands).length > 0
      : !hasUnloadedMachineCatalog(provider) &&
        stripSyntheticSlashCommands(provider.slashCommands).length > 0;
    if (hasLoadedCommands) {
      return provider;
    }
    const fallbackCommands = collectFallbackSlashCommandsForDriver({
      driver: provider.driver,
      currentEnvironmentId: input.currentEnvironmentId,
      primaryEnvironmentId: input.primaryEnvironmentId,
      providersByEnvironment: input.providersByEnvironment,
      resolve,
    });
    if (fallbackCommands.length === 0) {
      return provider;
    }
    changed = true;
    const workspaceSnapshots =
      input.cwd && provider.workspaceSnapshots
        ? provider.workspaceSnapshots.map((snapshot) =>
            snapshot.cwd === input.cwd &&
            stripSyntheticSlashCommands(snapshot.slashCommands).length === 0
              ? {
                  ...snapshot,
                  slashCommands: mergeFallbackSlashCommands(
                    snapshot.slashCommands,
                    fallbackCommands,
                  ),
                }
              : snapshot,
          )
        : provider.workspaceSnapshots;
    return {
      ...provider,
      slashCommands: mergeFallbackSlashCommands(provider.slashCommands, fallbackCommands),
      ...(workspaceSnapshots ? { workspaceSnapshots } : {}),
    };
  });
  return changed ? next : input.providers;
}

function collectFallbackModelsForProvider(input: {
  readonly provider: ServerProvider;
  readonly currentEnvironmentId: EnvironmentId | undefined;
  readonly primaryEnvironmentId: EnvironmentId | null | undefined;
  readonly providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>;
}): ReadonlyArray<ServerProviderModel> {
  let fallback: ReadonlyArray<ServerProviderModel> | null = null;
  for (const envId of orderedPeerEnvironmentIds(input)) {
    const envProviders = input.providersByEnvironment.get(envId);
    if (!envProviders) continue;
    let envFallback: ReadonlyArray<ServerProviderModel> | null = null;
    for (const candidate of envProviders) {
      if (candidate.driver !== input.provider.driver) continue;
      if (candidate.models.length === 0 || hasPeerFallbackModels(candidate)) continue;
      const sameAuthType =
        input.provider.auth.type === undefined ||
        candidate.auth.type === undefined ||
        candidate.auth.type === input.provider.auth.type;
      if (candidate.status === "ready" && sameAuthType) {
        return candidate.models;
      }
      if (envFallback === null && sameAuthType) {
        envFallback = candidate.models;
      } else if (fallback === null) {
        fallback = candidate.models;
      }
    }
    if (envFallback !== null) {
      return envFallback;
    }
  }
  return fallback ?? [];
}

/**
 * Fills empty model catalogs on sign-in-gated providers (such as Antigravity on a fresh
 * sandbox) from connected same-driver peers so any model can be chosen before sign-in.
 */
export function enrichProviderModelsFromPeers<P extends ServerProvider>(input: {
  readonly providers: ReadonlyArray<P>;
  readonly currentEnvironmentId: EnvironmentId | undefined;
  readonly primaryEnvironmentId: EnvironmentId | null | undefined;
  readonly providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>;
}): ReadonlyArray<P> {
  let changed = false;
  const next = input.providers.map((provider) => {
    if (
      provider.models.length > 0 ||
      provider.status === "error" ||
      provider.availability === "unavailable" ||
      !providerNeedsSignInBeforeSend(provider)
    ) {
      return provider;
    }
    const fallbackModels = collectFallbackModelsForProvider({
      provider,
      currentEnvironmentId: input.currentEnvironmentId,
      primaryEnvironmentId: input.primaryEnvironmentId,
      providersByEnvironment: input.providersByEnvironment,
    });
    if (fallbackModels.length === 0) {
      return provider;
    }
    changed = true;
    return {
      ...provider,
      models: withPeerFallbackModels(fallbackModels),
    };
  });
  return changed ? next : input.providers;
}

export type SandboxConnectedChatStatus =
  | "running"
  | "waiting_auth"
  | "active"
  | "draft"
  | "settled";

export interface SandboxConnectedChat {
  readonly kind: "thread" | "draft";
  readonly key: string;
  readonly title: string;
  readonly status: SandboxConnectedChatStatus;
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly draftId?: string;
  readonly branch: string | null;
  readonly updatedAt: string;
}

export type SandboxConnectedChatThreadLike = Pick<
  EnvironmentThreadShell,
  | "id"
  | "environmentId"
  | "title"
  | "branch"
  | "archivedAt"
  | "deletedAt"
  | "settledOverride"
  | "latestRun"
  | "runtime"
  | "updatedAt"
  | "createdAt"
> & {
  readonly lineage?: Pick<EnvironmentThreadShell["lineage"], "relationshipToParent">;
};

export interface SandboxConnectedChatDraftLike {
  readonly draftId: string;
  readonly environmentId: EnvironmentId;
  readonly sandboxTarget?: DraftSandboxTarget;
  readonly branch: string | null;
  readonly createdAt: string;
  readonly promotedTo?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  } | null;
  readonly prompt: string;
  readonly hasUserContent: boolean;
}

export interface SandboxConnectedChatDispatchLike {
  readonly phase: string;
  readonly sandboxName: string | null;
  readonly stageLabel: string;
  readonly queuedPromptPreview: string | null;
  readonly authRequest?:
    | {
        readonly providerName?: string | null | undefined;
      }
    | null
    | undefined;
}

export interface SandboxConnectedChatPendingSignInLike {
  readonly providerName?: string | null | undefined;
  readonly queuedPrompt: boolean;
}

const CONNECTED_CHAT_STATUS_ORDER: Record<SandboxConnectedChatStatus, number> = {
  running: 0,
  waiting_auth: 1,
  active: 2,
  draft: 3,
  settled: 4,
};

function isConnectedChatThreadRunning(
  thread: Pick<SandboxConnectedChatThreadLike, "runtime" | "latestRun">,
): boolean {
  if (thread.runtime && ACTIVE_SANDBOX_THREAD_STATUSES.has(thread.runtime.status)) {
    return true;
  }
  if (thread.latestRun && ACTIVE_SANDBOX_RUN_STATUSES.has(thread.latestRun.status)) {
    return true;
  }
  return false;
}

function summarizeDraftChatTitle(
  draft: SandboxConnectedChatDraftLike,
  dispatch: SandboxConnectedChatDispatchLike | undefined,
  resolve: MessageResolver,
): string {
  const singleLine = draft.prompt.replace(/\s+/g, " ").trim();
  if (singleLine.length > 0) {
    return singleLine.length > 120 ? `${singleLine.slice(0, 119)}…` : singleLine;
  }
  const dispatchPreview = dispatch?.queuedPromptPreview?.trim();
  if (dispatchPreview) {
    return dispatchPreview;
  }
  const dispatchStage = dispatch?.stageLabel.trim();
  if (dispatchStage) {
    return dispatchStage;
  }
  return resolve(msg("Unsent draft"));
}

/** Collects live threads and drafts targeting a sandbox, ordered by activity and recency. */
export function collectConnectedChatsForSandbox(
  input: {
    readonly sandbox: Pick<SandboxEntry, "name" | "sshHost" | "s3EnvironmentId"> & {
      readonly status?: SandboxEntry["status"] | undefined;
    };
    readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
    readonly hostEnvironmentId?: EnvironmentId | null;
    readonly threads: ReadonlyArray<SandboxConnectedChatThreadLike>;
    readonly drafts?: ReadonlyArray<SandboxConnectedChatDraftLike>;
    readonly activeDispatches?: ReadonlyMap<string, SandboxConnectedChatDispatchLike>;
    readonly pendingSignIns?: ReadonlyMap<string, SandboxConnectedChatPendingSignInLike>;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<SandboxConnectedChat> {
  const sandboxAsleep = input.sandbox.status === "asleep";
  const matchedEnvIds = new Set(
    findMatchingSandboxEnvironmentIds({
      sandboxName: input.sandbox.name,
      sshHost: input.sandbox.sshHost ?? null,
      s3EnvironmentId: input.sandbox.s3EnvironmentId ?? null,
      catalogEntries: input.catalogEntries,
      hostEnvironmentId: input.hostEnvironmentId ?? null,
    }),
  );

  const chats: SandboxConnectedChat[] = [];

  for (const thread of input.threads) {
    if (thread.archivedAt != null || thread.deletedAt != null) continue;
    if (thread.lineage?.relationshipToParent === "subagent") continue;
    if (!matchedEnvIds.has(thread.environmentId)) continue;

    const threadKey = `${thread.environmentId}:${thread.id}`;
    const dispatch = input.activeDispatches?.get(threadKey);
    const pendingSignIn = input.pendingSignIns?.get(threadKey);
    const isWaitingAuth =
      dispatch?.phase === "waiting_auth" || pendingSignIn?.queuedPrompt === true;
    const status: SandboxConnectedChatStatus =
      !sandboxAsleep && isConnectedChatThreadRunning(thread)
        ? "running"
        : isWaitingAuth
          ? "waiting_auth"
          : thread.settledOverride === "settled"
            ? "settled"
            : "active";
    chats.push({
      kind: "thread",
      key: threadKey,
      title: thread.title,
      status,
      environmentId: thread.environmentId,
      threadId: thread.id,
      branch: thread.branch,
      updatedAt: thread.updatedAt || thread.createdAt,
    });
  }

  for (const draft of input.drafts ?? []) {
    if (draft.promotedTo != null) continue;
    const dispatch = input.activeDispatches?.get(draft.draftId);
    const pendingSignIn = input.pendingSignIns?.get(draft.draftId);
    const hasActiveDispatch = dispatch !== undefined && dispatch.phase !== "idle";
    const isWaitingAuth =
      dispatch?.phase === "waiting_auth" || pendingSignIn?.queuedPrompt === true;
    const matchesEnv = matchedEnvIds.has(draft.environmentId);
    const matchesTarget =
      draft.sandboxTarget?.mode === "existing" &&
      formatSandboxDisplayLabel(draft.sandboxTarget.sandboxName) === input.sandbox.name;
    const matchesDispatch =
      hasActiveDispatch && formatSandboxDisplayLabel(dispatch.sandboxName) === input.sandbox.name;

    if (!matchesEnv && !matchesTarget && !matchesDispatch) continue;
    if (!draft.hasUserContent && !hasActiveDispatch && !isWaitingAuth && !matchesTarget) continue;

    chats.push({
      kind: "draft",
      key: `draft:${draft.draftId}`,
      title: summarizeDraftChatTitle(draft, hasActiveDispatch ? dispatch : undefined, resolve),
      status: isWaitingAuth ? "waiting_auth" : "draft",
      environmentId: draft.environmentId,
      draftId: draft.draftId,
      branch: draft.branch,
      updatedAt: draft.createdAt,
    });
  }

  return chats.toSorted((left, right) => {
    const rankDiff =
      CONNECTED_CHAT_STATUS_ORDER[left.status] - CONNECTED_CHAT_STATUS_ORDER[right.status];
    if (rankDiff !== 0) return rankDiff;
    return right.updatedAt.localeCompare(left.updatedAt);
  });
}
