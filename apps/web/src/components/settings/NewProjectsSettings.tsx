import { useAtomValue } from "@effect/atom-react";
import {
  defaultNewProjectsDirectoryPlaceholder,
  extractBrowseRepositoryStatus,
  getProjectDirectoryGitCheckPath,
  platformFromServerOs,
  type ProjectDirectorySettingKey,
  validateProjectDirectorySetting,
} from "@t3tools/client-runtime/operations/project-directories";
import {
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  isManagedSettingPath,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { resolvePastedPath } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";
import { useState } from "react";
import { useGT, useMessages } from "gt-react";

import type { EnvironmentPresentation } from "../../state/environments";
import { filesystemEnvironment } from "../../state/filesystem";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentsWithScope } from "../../state/session";
import { HostFolderBrowserDialog } from "./HostFolderBrowserDialog";
import { PathInputWithBrowse } from "./HostFolderBrowserList";
import { NestedGitRepoWarning } from "./NestedGitRepoWarning";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

type GitCheckTarget = readonly [environmentId: EnvironmentId, partialPath: string];

interface GitWarningItem {
  readonly environmentId: EnvironmentId;
  readonly repositoryRoot: string;
  readonly machineLabel?: string | undefined;
}

const directoryGitChecksAtom = Atom.family((targetsKey: string) => {
  const targets = JSON.parse(targetsKey) as ReadonlyArray<GitCheckTarget>;
  return Atom.make((get) =>
    targets.map(([environmentId, partialPath]) => {
      const result = get(filesystemEnvironment.browse({ environmentId, input: { partialPath } }));
      return {
        environmentId,
        ...extractBrowseRepositoryStatus({
          data: result._tag === "Success" ? result.value : null,
          failure: result._tag === "Failure" ? result.cause : null,
        }),
      };
    }),
  ).pipe(Atom.withLabel(`web-settings-new-projects-git-check:${targetsKey}`));
});

function useNewProjectsGitWarnings(
  environments: readonly EnvironmentPresentation[],
  readableIds: ReadonlySet<EnvironmentId>,
  previewDraft: string | null,
): readonly GitWarningItem[] {
  const debouncedDraft = useDebouncedValue(previewDraft, 120);
  const checkTargets: Array<GitCheckTarget> = [];
  for (const env of environments) {
    if (!readableIds.has(env.environmentId)) continue;
    const platform = platformFromServerOs(env.serverConfig?.environment.platform.os);
    const candidatePath =
      debouncedDraft !== null
        ? getProjectDirectoryGitCheckPath(debouncedDraft, platform)
        : getProjectDirectoryGitCheckPath(
            env.serverConfig?.settings.newProjectsDirectory ?? "",
            platform,
          );
    if (candidatePath !== null) checkTargets.push([env.environmentId, candidatePath]);
  }
  const results = useAtomValue(directoryGitChecksAtom(JSON.stringify(checkTargets)));
  return results.flatMap((entry) => {
    if (entry.repositoryRoot === null) return [];
    const env = environments.find((candidate) => candidate.environmentId === entry.environmentId);
    return [
      {
        environmentId: entry.environmentId,
        repositoryRoot: entry.repositoryRoot,
        machineLabel:
          environments.length > 1 && env
            ? settingsScopeEnvironmentLabel(env, environments)
            : undefined,
      },
    ];
  });
}

function supportsNewProjectsDirectory(env: EnvironmentPresentation): boolean {
  return env.serverConfig?.environment?.capabilities?.newProjectsDirectory === true;
}

function resolveBrowserTargetStatus(input: {
  readonly key: ProjectDirectorySettingKey;
  readonly connectedCount: number;
  readonly candidates: readonly EnvironmentPresentation[];
  readonly selectedEnv: EnvironmentPresentation | null;
  readonly readableIds: ReadonlySet<EnvironmentId>;
  readonly writableIds: ReadonlySet<EnvironmentId>;
  readonly offlineReason: string;
  readonly permissionReason: string;
}): { readonly reason: string | null; readonly preferredId: EnvironmentId | null } {
  if (input.connectedCount === 0) return { reason: input.offlineReason, preferredId: null };
  const browsable = input.candidates.filter((env) => input.readableIds.has(env.environmentId));
  if (browsable.length === 0) return { reason: input.permissionReason, preferredId: null };
  const editable = browsable.filter(
    (env) =>
      input.writableIds.has(env.environmentId) &&
      !isManagedSettingPath(env.serverConfig?.managedPolicy, input.key),
  );
  const selectedId = input.selectedEnv?.environmentId ?? null;
  const preferredId =
    (selectedId && editable.some((env) => env.environmentId === selectedId)
      ? selectedId
      : editable[0]?.environmentId) ??
    (selectedId && browsable.some((env) => env.environmentId === selectedId)
      ? selectedId
      : (browsable[0]?.environmentId ?? null));
  return { reason: null, preferredId };
}

function useWebProjectDirectoryScope(previewDraft: string | null) {
  const gt = useGT();
  const { connectedEnvironments, environment, targets } = useSettingsScope();
  const readableIds = useEnvironmentsWithScope(connectedEnvironments, AuthFilesystemReadScope);
  const writableIds = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  const newProjectsEnvs = connectedEnvironments.filter(supportsNewProjectsDirectory);
  const gitWarnings = useNewProjectsGitWarnings(newProjectsEnvs, readableIds, previewDraft);
  const baseStatus = {
    connectedCount: connectedEnvironments.length,
    selectedEnv: environment,
    readableIds,
    writableIds,
    offlineReason: gt("Reconnect the selected environment to browse host folders."),
    permissionReason: gt("This connection lacks permission to browse host folders."),
  };
  return {
    connectedEnvironments,
    newProjectsEnvs,
    showNewProjectsRow: connectedEnvironments.length === 0 || newProjectsEnvs.length > 0,
    scopeKey: targets.map((target) => target.environmentId).join(","),
    gitWarnings,
    defaultProjectsPlaceholder: defaultNewProjectsDirectoryPlaceholder(
      (environment && supportsNewProjectsDirectory(environment) ? environment : newProjectsEnvs[0])
        ?.serverConfig ?? null,
    ),
    newProjectsBrowse: resolveBrowserTargetStatus({
      ...baseStatus,
      key: "newProjectsDirectory",
      candidates: newProjectsEnvs,
    }),
    addProjectBrowse: resolveBrowserTargetStatus({
      ...baseStatus,
      key: "addProjectBaseDirectory",
      candidates: connectedEnvironments,
    }),
  };
}

function NewProjectsSectionRows(props: {
  readonly scope: ReturnType<typeof useWebProjectDirectoryScope>;
  readonly onPreviewDraft: (draft: string | null) => void;
  readonly onOpenBrowse: (key: ProjectDirectorySettingKey) => void;
}) {
  const { scope } = props;
  return (
    <>
      {scope.showNewProjectsRow ? (
        <ProjectDirectorySettingRow
          settingKey="newProjectsDirectory"
          searchId="new-projects-directory"
          scopeKey={scope.scopeKey}
          defaultPlaceholder={scope.defaultProjectsPlaceholder}
          platforms={scope.newProjectsEnvs
            .map((env) => platformFromServerOs(env.serverConfig?.environment.platform.os))
            .filter(Boolean)}
          gitWarnings={scope.gitWarnings}
          browseDisabledReason={scope.newProjectsBrowse.reason}
          onPreviewDraft={props.onPreviewDraft}
          onOpenBrowse={() => props.onOpenBrowse("newProjectsDirectory")}
        />
      ) : null}
      <ProjectDirectorySettingRow
        settingKey="addProjectBaseDirectory"
        searchId="add-project-starts-in"
        scopeKey={scope.scopeKey}
        defaultPlaceholder="~/"
        platforms={scope.connectedEnvironments
          .map((env) => platformFromServerOs(env.serverConfig?.environment.platform.os))
          .filter(Boolean)}
        gitWarnings={[]}
        browseDisabledReason={scope.addProjectBrowse.reason}
        onOpenBrowse={() => props.onOpenBrowse("addProjectBaseDirectory")}
      />
      <GhqCloneLayoutRow />
    </>
  );
}

export function NewProjectsSettingsSection() {
  const gt = useGT();
  const [activeBrowser, setActiveBrowser] = useState<ProjectDirectorySettingKey | null>(null);
  const [previewDraft, setPreviewDraft] = useState<string | null>(null);
  const scope = useWebProjectDirectoryScope(previewDraft);
  const activeEnvs =
    activeBrowser === "newProjectsDirectory" ? scope.newProjectsEnvs : scope.connectedEnvironments;

  return (
    <>
      <SettingsSection id="new-projects" title={gt("New projects")}>
        <NewProjectsSectionRows
          scope={scope}
          onPreviewDraft={setPreviewDraft}
          onOpenBrowse={setActiveBrowser}
        />
      </SettingsSection>

      {activeBrowser !== null && activeEnvs.length > 0 ? (
        <HostFolderBrowserDialog
          settingKey={activeBrowser}
          environments={activeEnvs}
          preferredEnvironmentId={
            activeBrowser === "newProjectsDirectory"
              ? scope.newProjectsBrowse.preferredId
              : scope.addProjectBrowse.preferredId
          }
          onClose={() => setActiveBrowser(null)}
        />
      ) : null}
    </>
  );
}

function usePathRowDraft(input: {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly savedValue: string;
  readonly mixed: boolean;
  readonly platforms: readonly string[];
  readonly onPreviewDraft?: ((draft: string | null) => void) | undefined;
}) {
  const messages = useMessages();
  const updateSettings = useUpdateScopedSettings();
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const text = draft ?? input.savedValue;
  const save = (value: string) =>
    updateSettings(
      input.settingKey === "newProjectsDirectory"
        ? { newProjectsDirectory: value }
        : { addProjectBaseDirectory: value },
    );

  return {
    text,
    error,
    onChange: (next: string) => {
      const normalized = resolvePastedPath(text, next);
      setError(null);
      setDraft(normalized);
      input.onPreviewDraft?.(normalized);
    },
    commit: () => {
      if (draft === null) return;
      const validated = validateProjectDirectorySetting(
        { settingKey: input.settingKey, value: draft, platforms: input.platforms },
        messages,
      );
      input.onPreviewDraft?.(null);
      if (!validated.ok) return setError(validated.error);
      setError(null);
      setDraft(null);
      if (input.mixed || validated.value !== input.savedValue) save(validated.value);
    },
    reset: (defaultValue: string) => {
      setError(null);
      setDraft(null);
      input.onPreviewDraft?.(null);
      save(defaultValue);
    },
  };
}

function ProjectDirectorySettingRow(props: {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly searchId: "new-projects-directory" | "add-project-starts-in";
  readonly scopeKey: string;
  readonly defaultPlaceholder: string;
  readonly platforms: readonly string[];
  readonly gitWarnings: readonly GitWarningItem[];
  readonly browseDisabledReason: string | null;
  readonly onPreviewDraft?: ((draft: string | null) => void) | undefined;
  readonly onOpenBrowse: () => void;
}) {
  const settings = useScopedSettings();
  const mixed = useScopedSettingsMixed([props.settingKey]);
  const savedValue = settings[props.settingKey];
  return (
    <ProjectDirectoryRowInner
      key={`${props.scopeKey}:${mixed}:${savedValue}`}
      {...props}
      mixed={mixed}
      savedValue={savedValue}
    />
  );
}

function useDirectoryRowCopy(settingKey: ProjectDirectorySettingKey, defaultPlaceholder: string) {
  const gt = useGT();
  if (settingKey === "newProjectsDirectory") {
    return {
      description: gt("Folder where New Project creates repositories. Leave empty to use {path}.", {
        path: defaultPlaceholder,
      }),
      resetAria: gt("Reset new projects directory to default"),
      inputAria: gt("New projects directory"),
      browseAria: gt("Browse new projects directory"),
    };
  }
  return {
    description: gt('Leave empty to use "~/" when the Add Project browser opens.'),
    resetAria: gt("Reset add project base directory to default"),
    inputAria: gt("Add project base directory"),
    browseAria: gt("Browse add project base directory"),
  };
}

interface ProjectDirectoryRowInnerProps {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly searchId: "new-projects-directory" | "add-project-starts-in";
  readonly defaultPlaceholder: string;
  readonly platforms: readonly string[];
  readonly gitWarnings: readonly GitWarningItem[];
  readonly browseDisabledReason: string | null;
  readonly onPreviewDraft?: ((draft: string | null) => void) | undefined;
  readonly onOpenBrowse: () => void;
  readonly mixed: boolean;
  readonly savedValue: string;
}

function ProjectDirectoryRowInner(props: ProjectDirectoryRowInnerProps) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const copy = useDirectoryRowCopy(props.settingKey, props.defaultPlaceholder);
  const defaultValue = DEFAULT_UNIFIED_SETTINGS[props.settingKey];
  const field = usePathRowDraft({
    settingKey: props.settingKey,
    savedValue: props.mixed ? "" : props.savedValue,
    mixed: props.mixed,
    platforms: props.platforms,
    onPreviewDraft: props.onPreviewDraft,
  });

  return (
    <SettingsRow
      serverScoped
      settingKeys={[props.settingKey]}
      {...setting(props.searchId)}
      description={copy.description}
      status={renderRowStatus(field.error, props.gitWarnings)}
      resetAction={
        props.mixed || props.savedValue !== defaultValue ? (
          <SettingResetButton
            ariaLabel={copy.resetAria}
            onClick={() => field.reset(defaultValue)}
          />
        ) : null
      }
      control={
        <PathInputWithBrowse
          value={field.text}
          placeholder={props.mixed ? gt("Mixed") : props.defaultPlaceholder}
          inputAriaLabel={copy.inputAria}
          browseAriaLabel={copy.browseAria}
          browseDisabledReason={props.browseDisabledReason}
          onChange={field.onChange}
          onCommit={field.commit}
          onBrowse={props.onOpenBrowse}
        />
      }
    />
  );
}

function renderRowStatus(error: string | null, gitWarnings: readonly GitWarningItem[]) {
  if (error === null && gitWarnings.length === 0) return undefined;
  return (
    <div className="flex flex-col gap-1.5 pt-1">
      {error !== null ? (
        <p role="alert" className="text-destructive-foreground text-xs">
          {error}
        </p>
      ) : null}
      {gitWarnings.map((warning) => (
        <NestedGitRepoWarning
          key={`${warning.environmentId}:${warning.repositoryRoot}`}
          repositoryRoot={warning.repositoryRoot}
          machineLabel={warning.machineLabel}
        />
      ))}
    </div>
  );
}

function GhqCloneLayoutRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["ghqCloneLayout"]}
      {...setting("ghq-clone-layout")}
      description={gt("Clones go to github.com/owner/repo under the folder above, like ghq.")}
      resetAction={
        settings.ghqCloneLayout !== DEFAULT_UNIFIED_SETTINGS.ghqCloneLayout ? (
          <SettingResetButton
            ariaLabel={gt("Reset clone into host folders to default")}
            onClick={() =>
              updateSettings({ ghqCloneLayout: DEFAULT_UNIFIED_SETTINGS.ghqCloneLayout })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["ghqCloneLayout"]}
          checked={settings.ghqCloneLayout}
          onCheckedChange={(checked) => updateSettings({ ghqCloneLayout: Boolean(checked) })}
          aria-label={gt("Clone into host folders")}
        />
      }
    />
  );
}
