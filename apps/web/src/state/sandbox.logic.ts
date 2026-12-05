import type { ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  resolveGroupDefaultProject,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  repositoryGroupingKeyOf,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";

import { normalizeRepoIdentifier } from "../components/BranchToolbarSandboxSelector.logic";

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
 * Heuristic check for catalog connections created for `sbxctl` sandboxes (`sbx-<name>` SSH target
 * or `sbx <name>` label). Primary local connections are never treated as sandboxes.
 */
export function isSandboxCatalogEntry(entry: ConnectionCatalogEntry): boolean {
  if (entry.target._tag === "PrimaryConnectionTarget") {
    return false;
  }

  const routes = [entry.profile, ...(entry.alternateRoutes?.map((route) => route.profile) ?? [])];
  for (const maybeProfile of routes) {
    if (Option.isNone(maybeProfile)) continue;
    const profile = maybeProfile.value;
    if (
      profile._tag === "SshConnectionProfile" &&
      (profile.target.alias.startsWith("sbx-") || profile.target.hostname.startsWith("sbx-"))
    ) {
      return true;
    }
    if (profile.label.startsWith("sbx ")) {
      return true;
    }
  }

  return entry.target.label.startsWith("sbx ");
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
