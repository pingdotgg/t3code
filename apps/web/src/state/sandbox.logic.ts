import type {
  ConnectionCatalogEntry,
  EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { resolveProviderSlashCommandsForCwd } from "@t3tools/client-runtime/providerSkills";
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
import {
  repositoryGroupingKeyOf,
  type EnvironmentId,
  type SandboxEntry,
  type ScopedProjectRef,
  type ServerProvider,
  type ServerProviderSlashCommand,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { msg } from "gt-react";

import type { DraftSandboxTarget } from "../composerDraftStore";
import { normalizeRepoIdentifier } from "../components/BranchToolbarSandboxSelector.logic";
import { m } from "../i18n/messages";

export const SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY = "t3code:sandbox-environment-ids:v1";
export const LAST_USED_NON_SANDBOX_ENVIRONMENT_STORAGE_KEY =
  "t3code:last-used-non-sandbox-environment:v1";

const EMPTY_SANDBOX_ENVIRONMENT_IDS: ReadonlySet<EnvironmentId> = new Set();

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

/**
 * Extracts the `sbxctl` sandbox name from a catalog entry when it represents a sandbox
 * (`sbx-<name>` SSH target or `sbx <name>` label). Primary connections and regular remote
 * hosts return `null`.
 */
export function extractSandboxNameFromCatalogEntry(entry: ConnectionCatalogEntry): string | null {
  if (entry.target._tag === "PrimaryConnectionTarget") {
    return null;
  }

  const routes = [entry.profile, ...(entry.alternateRoutes?.map((route) => route.profile) ?? [])];
  for (const maybeProfile of routes) {
    if (Option.isNone(maybeProfile)) continue;
    const profile = maybeProfile.value;
    if (profile._tag === "SshConnectionProfile") {
      if (profile.target.alias.startsWith("sbx-") && profile.target.alias.length > 4) {
        return profile.target.alias.slice(4);
      }
      if (profile.target.hostname.startsWith("sbx-") && profile.target.hostname.length > 4) {
        return profile.target.hostname.slice(4);
      }
    }
    if (profile.label.startsWith("sbx ")) {
      const trimmed = profile.label.slice(4).trim();
      if (trimmed.length > 0) return trimmed;
    }
  }

  if (entry.target.label.startsWith("sbx ")) {
    const trimmed = entry.target.label.slice(4).trim();
    if (trimmed.length > 0) return trimmed;
  }

  return null;
}

/**
 * Heuristic check for catalog connections created for `sbxctl` sandboxes (`sbx-<name>` SSH target
 * or `sbx <name>` label). Primary local connections are never treated as sandboxes.
 */
export function isSandboxCatalogEntry(entry: ConnectionCatalogEntry): boolean {
  return extractSandboxNameFromCatalogEntry(entry) !== null;
}

function entryHasSshTarget(entry: ConnectionCatalogEntry, sshHost: string): boolean {
  const routes = [entry.profile, ...(entry.alternateRoutes?.map((route) => route.profile) ?? [])];
  for (const maybeProfile of routes) {
    if (Option.isNone(maybeProfile)) continue;
    const profile = maybeProfile.value;
    if (
      profile._tag === "SshConnectionProfile" &&
      (profile.target.alias === sshHost || profile.target.hostname === sshHost)
    ) {
      return true;
    }
  }
  return false;
}

export function findMatchingSandboxEnvironmentIds(input: {
  readonly sandboxName: string;
  readonly sshHost?: string | null;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly hostEnvironmentId?: EnvironmentId | null;
}): EnvironmentId[] {
  const expectedSshHost = input.sshHost?.trim() || `sbx-${input.sandboxName}`;
  const matched: EnvironmentId[] = [];
  for (const [environmentId, entry] of input.catalogEntries) {
    if (environmentId === input.hostEnvironmentId) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    const extractedName = extractSandboxNameFromCatalogEntry(entry);
    if (extractedName === input.sandboxName || entryHasSshTarget(entry, expectedSshHost)) {
      matched.push(environmentId);
    }
  }
  return matched;
}

export function findDeletedSandboxEnvironmentIds(input: {
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly liveSandboxes: ReadonlyArray<Pick<SandboxEntry, "name" | "sshHost">>;
  readonly hostEnvironmentId?: EnvironmentId | null;
}): EnvironmentId[] {
  const liveNames = new Set(input.liveSandboxes.map((sandbox) => sandbox.name));
  const liveSshHosts = new Set(
    input.liveSandboxes.flatMap((sandbox) => (sandbox.sshHost ? [sandbox.sshHost] : [])),
  );
  const deleted: EnvironmentId[] = [];
  for (const [environmentId, entry] of input.catalogEntries) {
    if (environmentId === input.hostEnvironmentId) continue;
    const sandboxName = extractSandboxNameFromCatalogEntry(entry);
    if (!sandboxName) continue;
    if (!liveNames.has(sandboxName) && !liveSshHosts.has(`sbx-${sandboxName}`)) {
      deleted.push(environmentId);
    }
  }
  return deleted;
}

/**
 * Selects sandboxes that can be connected (`hasSshPlugin` or `hasT3Plugin`) and do not yet
 * have a matching connection entry in the client's catalog, preserving input order.
 */
export function selectDisconnectedConnectableSandboxes<
  T extends Pick<SandboxEntry, "name" | "sshHost" | "hasSshPlugin" | "hasT3Plugin">,
>(input: {
  readonly sandboxes: ReadonlyArray<T>;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly hostEnvironmentId?: EnvironmentId | null;
}): T[] {
  return input.sandboxes.filter(
    (sandbox) =>
      (sandbox.hasSshPlugin || sandbox.hasT3Plugin) &&
      findMatchingSandboxEnvironmentIds({
        sandboxName: sandbox.name,
        sshHost: sandbox.sshHost ?? null,
        catalogEntries: input.catalogEntries,
        hostEnvironmentId: input.hostEnvironmentId ?? null,
      }).length === 0,
  );
}

export function collectSandboxEnvironmentIds(input: {
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly persistedSandboxIds: Iterable<EnvironmentId>;
  readonly matchedSandboxEnvironmentIds?: Iterable<EnvironmentId>;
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

const SANDBOX_IMAGE_CMD_RE = /^(RUN|ENV|WORKDIR|ARG|SHELL|USER)\s+\S/;

export function parseSandboxImageCommandsText(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function validateSandboxImageCommands(
  lines: readonly string[],
): { readonly lineIndex: number; readonly line: string } | null {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line.length === 0) continue;
    if (!SANDBOX_IMAGE_CMD_RE.test(line)) {
      return { lineIndex: index, line };
    }
  }
  return null;
}

export function resolvePreferredNewThreadProjectRef(input: {
  readonly projectRef: ScopedProjectRef;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly localEnvironmentId: EnvironmentId | null;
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

    if (input.localEnvironmentId !== null) {
      const localMatches = candidates.filter(
        (candidate) => candidate.environmentId === input.localEnvironmentId,
      );
      if (localMatches[0]) {
        return resolveGroupDefaultProject(localMatches[0], localMatches, input.groupingSettings);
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
export function formatSandboxDisplayLabel(label: string | null | undefined): string | null {
  const trimmed = label?.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/^sbx\s+/i, "").trim();
  return stripped.length > 0 ? stripped : trimmed;
}

export type SandboxSleepState = "awake" | "asleep" | "waking" | "deleted";

const SANDBOX_ASLEEP_ERROR_PATTERNS = [
  /\bis asleep\b/i,
  /\bno-wake\b/i,
  /\bsandbox\b.*\basleep\b/i,
  /\bsbx up\b/i,
] as const;

const SANDBOX_DELETED_ERROR_PATTERNS = [
  /\bno sandbox named\b/i,
  /\bsandbox\b.*\b(not found|does not exist|deleted|removed)\b/i,
  /\bcould not resolve hostname sbx-/i,
] as const;

/**
 * Recognizes connection errors emitted by `sbxctl` (`SBX_SSH_NO_WAKE=1` or asleep sandboxes)
 * so the UI can treat an unreachable sandbox as asleep immediately, before `sbx status` refreshes.
 */
export function isSandboxAsleepErrorMessage(error: string | null | undefined): boolean {
  if (!error) return false;
  return SANDBOX_ASLEEP_ERROR_PATTERNS.some((pattern) => pattern.test(error));
}

/**
 * Recognizes connection errors emitted when a sandbox has been deleted (`sbx rm`) so the UI can
 * mark it deleted immediately before cached `sbx status` refreshes.
 */
export function isSandboxDeletedErrorMessage(error: string | null | undefined): boolean {
  if (!error) return false;
  return SANDBOX_DELETED_ERROR_PATTERNS.some((pattern) => pattern.test(error));
}

/**
 * Resolves the UI sleep state for an existing sandbox from local waking overrides, live
 * connection state, cached `sbx status` output, and no-wake SSH error hints.
 */
export function resolveSandboxSleepState(input: {
  readonly sandboxStatus?: SandboxEntry["status"] | "waking" | null | undefined;
  readonly connectionPhase?: EnvironmentConnectionPresentation["phase"] | null | undefined;
  readonly connectionError?: string | null | undefined;
  readonly isWaking?: boolean | undefined;
  readonly isDeleted?: boolean | undefined;
}): SandboxSleepState | null {
  if (input.isWaking) {
    return "waking";
  }
  if (input.connectionPhase === "connected") {
    return "awake";
  }
  if (isSandboxDeletedErrorMessage(input.connectionError)) {
    return "deleted";
  }
  if (input.sandboxStatus === "asleep") {
    return "asleep";
  }
  if (input.sandboxStatus === "waking") {
    return "waking";
  }
  if (isSandboxAsleepErrorMessage(input.connectionError)) {
    return "asleep";
  }
  if (input.sandboxStatus === "awake") {
    return "awake";
  }
  if (input.isDeleted && input.connectionPhase !== "connecting") {
    return "deleted";
  }
  return null;
}

/**
 * Determines whether a deleted sandbox environment can be removed from the connection catalog.
 * Disabled entries and hydrated environments with zero threads are cleaned up automatically;
 * enabled environments that still hold cached threads (or have not hydrated yet) are kept so
 * chat history stays readable with a deleted indicator.
 */
export function shouldForgetDeletedSandboxEnvironment(input: {
  readonly enabled: boolean;
  readonly shellLoaded: boolean;
  readonly threadCount: number;
}): boolean {
  if (!input.enabled) return true;
  if (!input.shellLoaded) return false;
  return input.threadCount === 0;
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
    const label = formatSandboxDisplayLabel(sandboxTarget.sandboxName);
    const sleepState = (label ? sleepStateBySandboxName?.get(label) : undefined) ?? null;
    return {
      isSandbox: true,
      label,
      sleepState,
    };
  }
  if (isSandboxEnvironment) {
    const label = formatSandboxDisplayLabel(environmentLabel);
    const sleepState =
      (environmentId ? sleepStateByEnvironmentId?.get(environmentId) : undefined) ??
      (label ? sleepStateBySandboxName?.get(label) : undefined) ??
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

function fallbackAntigravitySlashCommands(): ReadonlyArray<ServerProviderSlashCommand> {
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

function collectFallbackSlashCommandsForDriver(input: {
  readonly driver: ServerProvider["driver"];
  readonly currentEnvironmentId: EnvironmentId | undefined;
  readonly primaryEnvironmentId: EnvironmentId | null | undefined;
  readonly providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>;
}): ReadonlyArray<ServerProviderSlashCommand> {
  const orderedEnvironmentIds: EnvironmentId[] = [];
  if (input.primaryEnvironmentId && input.primaryEnvironmentId !== input.currentEnvironmentId) {
    orderedEnvironmentIds.push(input.primaryEnvironmentId);
  }
  for (const envId of input.providersByEnvironment.keys()) {
    if (envId !== input.currentEnvironmentId && envId !== input.primaryEnvironmentId) {
      orderedEnvironmentIds.push(envId);
    }
  }
  for (const envId of orderedEnvironmentIds) {
    const envProviders = input.providersByEnvironment.get(envId);
    if (!envProviders) continue;
    for (const candidate of envProviders) {
      if (candidate.driver !== input.driver) continue;
      if (candidate.slashCommands.length > 0) {
        return candidate.slashCommands;
      }
      const snapshotWithCommands = candidate.workspaceSnapshots?.find(
        (snapshot) => snapshot.slashCommands.length > 0,
      );
      if (snapshotWithCommands) {
        return snapshotWithCommands.slashCommands;
      }
    }
  }
  if (input.driver === "antigravity") {
    return fallbackAntigravitySlashCommands();
  }
  return [];
}

/**
 * Fills empty slash command catalogs from connected same-driver peers (or Antigravity defaults)
 * so commands like `/swarm` work before login or first session start.
 */
export function enrichProviderSlashCommandsFromPeers<P extends ServerProvider>(input: {
  readonly providers: ReadonlyArray<P>;
  readonly cwd: string | null | undefined;
  readonly currentEnvironmentId: EnvironmentId | undefined;
  readonly primaryEnvironmentId: EnvironmentId | null | undefined;
  readonly providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>;
}): ReadonlyArray<P> {
  let changed = false;
  const next = input.providers.map((provider) => {
    const existingCommands = resolveProviderSlashCommandsForCwd(provider, input.cwd);
    if (existingCommands.length > 0) {
      return provider;
    }
    const fallbackCommands = collectFallbackSlashCommandsForDriver({
      driver: provider.driver,
      currentEnvironmentId: input.currentEnvironmentId,
      primaryEnvironmentId: input.primaryEnvironmentId,
      providersByEnvironment: input.providersByEnvironment,
    });
    if (fallbackCommands.length === 0) {
      return provider;
    }
    changed = true;
    const workspaceSnapshots =
      input.cwd && provider.workspaceSnapshots
        ? provider.workspaceSnapshots.map((snapshot) =>
            snapshot.cwd === input.cwd && snapshot.slashCommands.length === 0
              ? { ...snapshot, slashCommands: fallbackCommands }
              : snapshot,
          )
        : provider.workspaceSnapshots;
    return {
      ...provider,
      slashCommands: fallbackCommands,
      ...(workspaceSnapshots ? { workspaceSnapshots } : {}),
    };
  });
  return changed ? next : input.providers;
}

export type SandboxConnectedChatStatus = "running" | "active" | "draft" | "settled";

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
}

const CONNECTED_CHAT_STATUS_ORDER: Record<SandboxConnectedChatStatus, number> = {
  running: 0,
  active: 1,
  draft: 2,
  settled: 3,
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
  return m(msg("Unsent draft"));
}

/** Collects live threads and drafts targeting a sandbox, ordered by activity and recency. */
export function collectConnectedChatsForSandbox(input: {
  readonly sandbox: Pick<SandboxEntry, "name" | "sshHost">;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly hostEnvironmentId?: EnvironmentId | null;
  readonly threads: ReadonlyArray<SandboxConnectedChatThreadLike>;
  readonly drafts?: ReadonlyArray<SandboxConnectedChatDraftLike>;
  readonly activeDispatches?: ReadonlyMap<string, SandboxConnectedChatDispatchLike>;
}): ReadonlyArray<SandboxConnectedChat> {
  const matchedEnvIds = new Set(
    findMatchingSandboxEnvironmentIds({
      sandboxName: input.sandbox.name,
      sshHost: input.sandbox.sshHost ?? null,
      catalogEntries: input.catalogEntries,
      hostEnvironmentId: input.hostEnvironmentId ?? null,
    }),
  );

  const chats: SandboxConnectedChat[] = [];

  for (const thread of input.threads) {
    if (thread.archivedAt != null || thread.deletedAt != null) continue;
    if (thread.lineage?.relationshipToParent === "subagent") continue;
    if (!matchedEnvIds.has(thread.environmentId)) continue;

    const status: SandboxConnectedChatStatus = isConnectedChatThreadRunning(thread)
      ? "running"
      : thread.settledOverride === "settled"
        ? "settled"
        : "active";
    chats.push({
      kind: "thread",
      key: `${thread.environmentId}:${thread.id}`,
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
    const hasActiveDispatch = dispatch !== undefined && dispatch.phase !== "idle";
    const matchesEnv = matchedEnvIds.has(draft.environmentId);
    const matchesTarget =
      draft.sandboxTarget?.mode === "existing" &&
      formatSandboxDisplayLabel(draft.sandboxTarget.sandboxName) === input.sandbox.name;
    const matchesDispatch =
      hasActiveDispatch && formatSandboxDisplayLabel(dispatch.sandboxName) === input.sandbox.name;

    if (!matchesEnv && !matchesTarget && !matchesDispatch) continue;
    if (!draft.hasUserContent && !hasActiveDispatch && !matchesTarget) continue;

    chats.push({
      kind: "draft",
      key: `draft:${draft.draftId}`,
      title: summarizeDraftChatTitle(draft, hasActiveDispatch ? dispatch : undefined),
      status: "draft",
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
