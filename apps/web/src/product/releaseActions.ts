import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

export type ComposerReleaseKind = "merge" | "deploy";

export type ReleaseTrigger = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  kind: ComposerReleaseKind,
) => Promise<void>;

export interface ThreadDeployStatus {
  readonly projectId: string | null;
  readonly projectTitle: string;
  readonly branch?: string | null;
  readonly headSha?: string | null;
  readonly undeployedCommits: number;
  readonly hasDeployScript: boolean;
  readonly isSelfApp: boolean;
  readonly autoDeploy: boolean;
  readonly autoRestartApp: boolean;
  readonly deploying: boolean;
}

export interface TrackedThreadDeployStatus {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly status: ThreadDeployStatus;
}

let activeReleaseTrigger: ReleaseTrigger | null = null;
const listeners = new Set<() => void>();

const threadDeployStatuses = new Map<string, TrackedThreadDeployStatus>();
let allThreadDeployStatusesSnapshot: ReadonlyArray<TrackedThreadDeployStatus> = [];
const deployStatusListeners = new Set<() => void>();

function deployStatusKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

function isSameThreadDeployStatus(a: ThreadDeployStatus, b: ThreadDeployStatus): boolean {
  return (
    a.projectId === b.projectId &&
    a.projectTitle === b.projectTitle &&
    (a.branch ?? null) === (b.branch ?? null) &&
    (a.headSha ?? null) === (b.headSha ?? null) &&
    a.undeployedCommits === b.undeployedCommits &&
    a.hasDeployScript === b.hasDeployScript &&
    a.isSelfApp === b.isSelfApp &&
    a.autoDeploy === b.autoDeploy &&
    a.autoRestartApp === b.autoRestartApp &&
    a.deploying === b.deploying
  );
}

function notifyDeployStatusListeners(): void {
  allThreadDeployStatusesSnapshot = Array.from(threadDeployStatuses.values());
  for (const listener of deployStatusListeners) listener();
}

export function registerReleaseTrigger(trigger: ReleaseTrigger): () => void {
  activeReleaseTrigger = trigger;
  for (const listener of listeners) listener();
  return () => {
    if (activeReleaseTrigger === trigger) {
      activeReleaseTrigger = null;
      for (const listener of listeners) listener();
    }
  };
}

export function subscribeReleaseTrigger(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readReleaseTrigger(): ReleaseTrigger | null {
  return activeReleaseTrigger;
}

export function setThreadDeployStatus(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  status: ThreadDeployStatus | null,
): void {
  const key = deployStatusKey(environmentId, threadId);
  const current = threadDeployStatuses.get(key);
  if (status === null) {
    if (current === undefined) return;
    threadDeployStatuses.delete(key);
    notifyDeployStatusListeners();
    return;
  }
  if (current !== undefined && isSameThreadDeployStatus(current.status, status)) return;
  threadDeployStatuses.set(key, { environmentId, threadId, status });
  notifyDeployStatusListeners();
}

export function readThreadDeployStatus(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadDeployStatus | null {
  return threadDeployStatuses.get(deployStatusKey(environmentId, threadId))?.status ?? null;
}

export function readAllThreadDeployStatuses(): ReadonlyArray<TrackedThreadDeployStatus> {
  return allThreadDeployStatusesSnapshot;
}

export function subscribeThreadDeployStatus(listener: () => void): () => void {
  deployStatusListeners.add(listener);
  return () => {
    deployStatusListeners.delete(listener);
  };
}

export function updateProjectDeployStatus(
  environmentId: EnvironmentId,
  projectId: string,
  updater: (current: ThreadDeployStatus) => ThreadDeployStatus,
): void {
  const keyPrefix = `${environmentId}:`;
  let changed = false;
  for (const [key, entry] of threadDeployStatuses) {
    if (!key.startsWith(keyPrefix) || entry.status.projectId !== projectId) continue;
    const next = updater(entry.status);
    if (isSameThreadDeployStatus(entry.status, next)) continue;
    threadDeployStatuses.set(key, { ...entry, status: next });
    changed = true;
  }
  if (changed) notifyDeployStatusListeners();
}
