import { type EnvironmentId, T3_PROJECT_FILE_NAME, type T3ProjectFile } from "@t3tools/contracts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { createContext, type ReactNode, useContext } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { getProjectFileQueryAtom, optimisticFileAtom } from "../files/projectFilesQueryState";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";
import {
  applyPendingScopedWrites,
  pendingScopedWritesAtom,
  resolveScopedSettingsTargets,
  selectScopedSettingsEnvironments,
} from "./scopedSettings";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
import { selectSingleEnvironmentScope } from "./settingsScopeAxis";

type ProjectFileMember = readonly [
  environmentId: EnvironmentId,
  workspaceRoot: string,
  physicalProjectKey: string,
];

const memberProjectFilesAtom = Atom.family((membersKey: string) => {
  const members = JSON.parse(membersKey) as ReadonlyArray<ProjectFileMember>;
  return Atom.make((get) => {
    const files = new Map<string, T3ProjectFile | null>();
    for (const [environmentId, workspaceRoot, physicalProjectKey] of members) {
      const result = get(
        getProjectFileQueryAtom(environmentId, workspaceRoot, T3_PROJECT_FILE_NAME),
      );
      if (result.waiting) continue;
      const data =
        get(optimisticFileAtom(environmentId, workspaceRoot, T3_PROJECT_FILE_NAME))?.data ??
        AsyncResult.getOrElse(result, () => null);
      files.set(
        physicalProjectKey,
        data === null || data.exists === false || data.truncated
          ? null
          : parseT3ProjectFile(data.contents),
      );
    }
    return files;
  }).pipe(Atom.withLabel(`web-settings-member-project-files:${membersKey}`));
});

function useMemberProjectFiles(scope: ReturnType<typeof resolveSettingsScope>) {
  const members = scope.kind === "project" || scope.kind === "checkout" ? scope.members : [];
  return useAtomValue(
    memberProjectFilesAtom(
      JSON.stringify(
        members.map((member): ProjectFileMember => [
          member.environmentId,
          member.workspaceRoot,
          member.physicalProjectKey,
        ]),
      ),
    ),
  );
}

function useResolvedSettingsScope(rawSearch: SettingsScopeSearch, singleEnvironment: boolean) {
  const groups = useSettingsProjectGroups();
  const catalogEntries = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const { environments: orderedEnvironments } = useEnvironments();
  const environmentById = new Map(
    orderedEnvironments.map((environment) => [environment.environmentId, environment]),
  );
  // Keep implicit target resolution in catalog order so pinning only changes picker order.
  const catalogOrderedEnvironments = [...catalogEntries.keys()]
    .map((id) => environmentById.get(id))
    .filter((environment): environment is EnvironmentPresentation => environment !== undefined);
  const availableEnvironments =
    catalogOrderedEnvironments.length === orderedEnvironments.length
      ? catalogOrderedEnvironments
      : orderedEnvironments;
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const m = useMessages();
  const search = singleEnvironment
    ? selectSingleEnvironmentScope(
        rawSearch,
        resolveSettingsScope(rawSearch, groups, availableEnvironments, m),
        availableEnvironments,
        localEnvironmentId,
      )
    : rawSearch;
  const scope = resolveSettingsScope(search, groups, availableEnvironments, m);
  const projectFiles = useMemberProjectFiles(scope);
  const pendingWrites = useAtomValue(pendingScopedWritesAtom);
  const selected = selectScopedSettingsEnvironments(
    scope,
    availableEnvironments,
    localEnvironmentId,
  );
  const targets = resolveScopedSettingsTargets(
    scope,
    applyPendingScopedWrites(selected.connectedEnvironments, pendingWrites),
    projectFiles,
  );
  const target =
    targets.find((candidate) => candidate.environmentId === selected.environment?.environmentId) ??
    targets[0] ??
    null;
  return { scope, groups, search, ...selected, targets, target };
}

const SettingsScopeContext = createContext<
  | (ReturnType<typeof useResolvedSettingsScope> & {
      singleEnvironment: boolean;
      deviceOnly: boolean;
      search: SettingsScopeSearch;
      selectScope: (next: SettingsScopeSearch) => void;
    })
  | null
>(null);

export function SettingsScopeProvider({
  search,
  onChange,
  children,
  singleEnvironment = false,
  deviceOnly = false,
}: {
  singleEnvironment?: boolean;
  /** The page hides the scope picker, so its client settings save for this device. */
  deviceOnly?: boolean;
  search: SettingsScopeSearch;
  onChange: (next: SettingsScopeSearch) => void;
  children: ReactNode;
}) {
  const resolved = useResolvedSettingsScope(search, singleEnvironment);
  const value = { ...resolved, singleEnvironment, deviceOnly, selectScope: onChange };
  return <SettingsScopeContext value={value}>{children}</SettingsScopeContext>;
}

/** The same scope for a setting that only some of its environments have. */
export function SettingsScopeSubset({
  environmentIds,
  children,
}: {
  environmentIds: ReadonlySet<EnvironmentId>;
  children: ReactNode;
}) {
  const scope = useSettingsScope();
  const has = (candidate: { readonly environmentId: EnvironmentId }) =>
    environmentIds.has(candidate.environmentId);
  const targets = scope.targets.filter(has);
  const value = {
    ...scope,
    environments: scope.environments.filter(has),
    connectedEnvironments: scope.connectedEnvironments.filter(has),
    targets,
    target: scope.target !== null && has(scope.target) ? scope.target : (targets[0] ?? null),
  };
  return <SettingsScopeContext value={value}>{children}</SettingsScopeContext>;
}

export function useOptionalSettingsScope() {
  return useContext(SettingsScopeContext);
}

export function useSettingsScope() {
  const scope = useOptionalSettingsScope();
  if (scope === null) throw new Error("Settings scope must be read inside SettingsScopeProvider.");
  return scope;
}
