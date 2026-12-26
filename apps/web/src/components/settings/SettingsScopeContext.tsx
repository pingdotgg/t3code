import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T3_PROJECT_FILE_NAME, type T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";
import { createContext, type ReactNode, useContext, useState } from "react";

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
import { settingsScopeCheckoutChoices, settingsScopeCheckoutLabel } from "./settingsScopeAxis";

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

function useResolvedSettingsScope(
  search: SettingsScopeSearch,
  includes: ((environment: EnvironmentPresentation) => boolean) | undefined,
) {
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
  const knownEnvironments =
    catalogOrderedEnvironments.length === orderedEnvironments.length
      ? catalogOrderedEnvironments
      : orderedEnvironments;
  const availableEnvironments = includes ? knownEnvironments.filter(includes) : knownEnvironments;
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const m = useMessages();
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
  return { scope, groups, search, availableEnvironments, ...selected, targets, target };
}

const SettingsScopeContext = createContext<
  | (ReturnType<typeof useResolvedSettingsScope> & {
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
  deviceOnly = false,
}: {
  /** The page hides the scope picker, so its client settings save for this device. */
  deviceOnly?: boolean;
  search: SettingsScopeSearch;
  onChange: (next: SettingsScopeSearch) => void;
  children: ReactNode;
}) {
  const resolved = useResolvedSettingsScope(search, undefined);
  const value = { ...resolved, deviceOnly, selectScope: onChange };
  return <SettingsScopeContext value={value}>{children}</SettingsScopeContext>;
}

/** Narrows what is inside to one of the machines in scope, keeping any picked project. */
export function MachineScope({
  environmentId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly children: ReactNode;
}) {
  const { search, selectScope } = useSettingsScope();
  return (
    <SettingsScopeProvider search={{ ...search, machine: environmentId }} onChange={selectScope}>
      {children}
    </SettingsScopeProvider>
  );
}

/** The picked project, and its checkout if one is, for a control that says what it changes. */
export function useScopedProjectName(): string | undefined {
  const context = useOptionalSettingsScope();
  const group = context?.groups.find((entry) => entry.projectKey === context.search.project);
  if (!context || !group) return undefined;
  if (context.scope.kind !== "checkout") return group.displayName;
  const { checkout } = context.scope;
  const checkouts = settingsScopeCheckoutChoices(group, context.search);
  return `${group.displayName}, ${settingsScopeCheckoutLabel(checkout, checkouts)}`;
}

/** Server controls embedded in a device page choose their machine independently of the project. */
export function EmbeddedEnvironmentScope({
  includes,
  children,
}: {
  /** Leaves out environments, such as ones whose server lacks the setting. */
  includes?: ((environment: EnvironmentPresentation) => boolean) | undefined;
  children: ReactNode;
}) {
  const [search, setSearch] = useState<SettingsScopeSearch>({});
  const resolved = useResolvedSettingsScope(search, includes);
  const value = {
    ...resolved,
    deviceOnly: false,
    selectScope: setSearch,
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
