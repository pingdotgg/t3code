import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";

import { filterProjectScopes } from "../threads/new-task-project-selection";
import type { HomeProjectScope } from "./homeThreadList";

export type ProjectPinState =
  | { readonly kind: "ready" }
  | { readonly kind: "offline"; readonly missingEnvironmentLabel: string | null }
  | { readonly kind: "unsupported" };

export type ThreadProjectFilterListItem =
  | {
      readonly kind: "all";
      readonly key: "all";
      readonly selected: boolean;
    }
  | {
      readonly kind: "header";
      readonly key: "header:pinned" | "header:other";
      readonly section: "pinned" | "other";
    }
  | {
      readonly kind: "project";
      readonly key: string;
      readonly scope: HomeProjectScope;
      readonly pinned: boolean;
      readonly selected: boolean;
      readonly isFirst: boolean;
      readonly isLast: boolean;
    };

function mapProjectItems(
  scopes: ReadonlyArray<HomeProjectScope>,
  selectedProjectKey: string | null,
  isPinned: (scope: HomeProjectScope) => boolean,
): ThreadProjectFilterListItem[] {
  return scopes.map((scope, index) => ({
    kind: "project" as const,
    key: scope.key,
    scope,
    pinned: isPinned(scope),
    selected: scope.key === selectedProjectKey,
    isFirst: index === 0,
    isLast: index === scopes.length - 1,
  }));
}

/**
 * Builds the flat list rows for the searchable project filter sheet.
 * `scopes` should be non-archived, non-scratch scopes in activity order so optimistic
 * pin toggles place each row in its final position without jumping on server confirmation.
 */
export function buildThreadProjectFilterItems(input: {
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly query: string;
  readonly selectedProjectKey: string | null;
  readonly pendingPinnedByKey?: ReadonlyMap<string, boolean> | undefined;
}): ThreadProjectFilterListItem[] {
  const isPinned = (scope: HomeProjectScope) =>
    input.pendingPinnedByKey?.get(scope.key) ?? scope.pinned;

  if (input.query.trim().length > 0) {
    const matched = filterProjectScopes(input.scopes, input.query);
    const ordered = [...matched.filter(isPinned), ...matched.filter((scope) => !isPinned(scope))];
    return mapProjectItems(ordered, input.selectedProjectKey, isPinned);
  }

  const items: ThreadProjectFilterListItem[] = [
    {
      kind: "all",
      key: "all",
      selected: input.selectedProjectKey === null,
    },
  ];
  const pinnedScopes = input.scopes.filter(isPinned);
  const otherScopes = input.scopes.filter((scope) => !isPinned(scope));

  if (pinnedScopes.length > 0) {
    items.push({ kind: "header", key: "header:pinned", section: "pinned" });
    items.push(...mapProjectItems(pinnedScopes, input.selectedProjectKey, isPinned));
    if (otherScopes.length > 0) {
      items.push({ kind: "header", key: "header:other", section: "other" });
      items.push(...mapProjectItems(otherScopes, input.selectedProjectKey, isPinned));
    }
    return items;
  }

  if (otherScopes.length > 0) {
    items.push(...mapProjectItems(otherScopes, input.selectedProjectKey, isPinned));
  }
  return items;
}

/**
 * Determines whether every checkout of a logical project group can be pinned right now.
 * Older servers without `projectOrganization` and read-only connections hide the toggle;
 * offline machines keep it visible so tapping explains which machine to reconnect.
 */
export function resolveProjectPinState(input: {
  readonly members: ReadonlyArray<Pick<EnvironmentProject, "environmentId">>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly operableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly environmentLabelsById: ReadonlyMap<EnvironmentId, string>;
}): ProjectPinState {
  if (input.members.length === 0) return { kind: "unsupported" };
  const environmentIds = [...new Set(input.members.map((member) => member.environmentId))];

  for (const environmentId of environmentIds) {
    const config = input.serverConfigs.get(environmentId);
    if (config !== undefined && config.environment.capabilities.projectOrganization !== true) {
      return { kind: "unsupported" };
    }
    if (
      input.connectedEnvironmentIds.has(environmentId) &&
      !input.operableEnvironmentIds.has(environmentId)
    ) {
      return { kind: "unsupported" };
    }
  }

  for (const environmentId of environmentIds) {
    if (
      !input.connectedEnvironmentIds.has(environmentId) ||
      !input.serverConfigs.has(environmentId)
    ) {
      return {
        kind: "offline",
        missingEnvironmentLabel: input.environmentLabelsById.get(environmentId) ?? null,
      };
    }
  }

  return { kind: "ready" };
}
