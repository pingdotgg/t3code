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
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { resolvePastedPath } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Notice } from "../../../components/ui/Notice";
import { filesystemEnvironment } from "../../../state/filesystem";
import { useDebouncedValue } from "../../../state/queries";
import { useEnvironmentsWithScope } from "../../../state/session";
import type { SettingsTarget } from "../settings-environment-filter";
import { HostFolderBrowserSheet } from "./HostFolderBrowserSheet";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

type GitCheckTarget = readonly [environmentId: EnvironmentId, partialPath: string];

interface MobileGitWarningItem {
  readonly environmentId: EnvironmentId;
  readonly repositoryRoot: string;
  readonly machineLabel?: string | undefined;
}

const mobileDirectoryGitChecksAtom = Atom.family((targetsKey: string) => {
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
  ).pipe(Atom.withLabel(`mobile-settings-new-projects-git-check:${targetsKey}`));
});

function useMobileNewProjectsGitWarnings(
  environments: readonly SettingsTarget[],
  readableIds: ReadonlySet<EnvironmentId>,
  previewDraft: string | null,
): readonly MobileGitWarningItem[] {
  const debouncedDraft = useDebouncedValue(previewDraft, 150);
  const checkTargets: Array<GitCheckTarget> = [];
  for (const env of environments) {
    if (!readableIds.has(env.environmentId)) continue;
    const platform = platformFromServerOs(env.serverConfig.environment.platform.os);
    const checkPath =
      debouncedDraft !== null
        ? getProjectDirectoryGitCheckPath(debouncedDraft, platform)
        : getProjectDirectoryGitCheckPath(env.serverConfig.settings.newProjectsDirectory, platform);
    if (checkPath !== null) checkTargets.push([env.environmentId, checkPath]);
  }
  const results = useAtomValue(mobileDirectoryGitChecksAtom(JSON.stringify(checkTargets)));
  return results.flatMap((entry) => {
    if (entry.repositoryRoot === null) return [];
    const env = environments.find((candidate) => candidate.environmentId === entry.environmentId);
    return [
      {
        environmentId: entry.environmentId,
        repositoryRoot: entry.repositoryRoot,
        machineLabel: environments.length > 1 ? env?.label : undefined,
      },
    ];
  });
}

export function ClonesSettingsSection(props: {
  readonly value: boolean | null;
  readonly disabled: boolean;
  readonly onValueChange: (value: boolean) => void;
}) {
  const gt = useGT();
  return (
    <SettingsSection title={gt("Clones")}>
      <SettingsSwitchRow
        icon="folder"
        label={gt("Clone into host folders")}
        subtitle={gt("Clones go to {path} under the Add project folder, like {tool}.", {
          path: "github.com/owner/repo",
          tool: "ghq",
        })}
        value={props.value}
        disabled={props.disabled}
        onValueChange={props.onValueChange}
      />
    </SettingsSection>
  );
}

export interface NewProjectsSettingsSectionProps {
  readonly environments: readonly SettingsTarget[];
  readonly newProjectsDirectory: string | null;
  readonly addProjectBaseDirectory: string | null;
  readonly disabled: Readonly<Record<ProjectDirectorySettingKey, boolean>>;
  readonly managedReason: Readonly<Record<ProjectDirectorySettingKey, string | undefined>>;
  readonly projectSelected: boolean;
  readonly pending?: boolean | undefined;
  readonly onChangeScoped: (patch: ServerSettingsPatch) => void;
  readonly onSaveSingleHost: (
    environmentId: EnvironmentId,
    patch: ServerSettingsPatch,
  ) => Promise<boolean | void>;
}

function isEditableBrowseHost(
  env: SettingsTarget,
  key: ProjectDirectorySettingKey,
  readableIds: ReadonlySet<EnvironmentId>,
  writableIds: ReadonlySet<EnvironmentId>,
): boolean {
  return (
    readableIds.has(env.environmentId) &&
    writableIds.has(env.environmentId) &&
    !isManagedSettingPath(env.serverConfig.managedPolicy, key)
  );
}

function pickPreferredBrowseEnvId(
  candidates: readonly SettingsTarget[],
  key: ProjectDirectorySettingKey,
  readableIds: ReadonlySet<EnvironmentId>,
  writableIds: ReadonlySet<EnvironmentId>,
): EnvironmentId | null {
  return (
    candidates.find((env) => isEditableBrowseHost(env, key, readableIds, writableIds))
      ?.environmentId ??
    candidates.find((env) => readableIds.has(env.environmentId))?.environmentId ??
    null
  );
}

function useMobileDirectoryScope(
  props: NewProjectsSettingsSectionProps,
  previewDraft: string | null,
) {
  const readableIds = useEnvironmentsWithScope(props.environments, AuthFilesystemReadScope);
  const writableIds = useEnvironmentsWithScope(props.environments, AuthSettingsWriteScope);
  const newProjectsEnvs = props.environments.filter(
    (env) => env.serverConfig?.environment?.capabilities?.newProjectsDirectory === true,
  );
  const allowBrowse = !props.projectSelected && !props.pending;
  return {
    readableIds,
    writableIds,
    newProjectsEnvs,
    showNewProjectsRow: props.environments.length === 0 || newProjectsEnvs.length > 0,
    canBrowseAny: props.environments.some((env) => readableIds.has(env.environmentId)),
    scopeResetKey: `${props.projectSelected}:${props.environments.map((env) => env.environmentId).join(",")}`,
    gitWarnings: useMobileNewProjectsGitWarnings(newProjectsEnvs, readableIds, previewDraft),
    canBrowseNew:
      allowBrowse &&
      newProjectsEnvs.some((env) =>
        isEditableBrowseHost(env, "newProjectsDirectory", readableIds, writableIds),
      ),
    canBrowseAdd:
      allowBrowse &&
      props.environments.some((env) =>
        isEditableBrowseHost(env, "addProjectBaseDirectory", readableIds, writableIds),
      ),
  };
}

function MobileNewProjectsSectionRows(props: {
  readonly sectionProps: NewProjectsSettingsSectionProps;
  readonly scope: ReturnType<typeof useMobileDirectoryScope>;
  readonly onPreviewDraft: (draft: string | null) => void;
  readonly onOpenBrowse: (key: ProjectDirectorySettingKey) => void;
}) {
  const { sectionProps, scope } = props;
  return (
    <>
      {scope.showNewProjectsRow ? (
        <MobileProjectDirectoryRow
          key={`new:${scope.scopeResetKey}:${sectionProps.newProjectsDirectory ?? "mixed"}`}
          settingKey="newProjectsDirectory"
          savedValue={sectionProps.newProjectsDirectory}
          defaultPlaceholder={defaultNewProjectsDirectoryPlaceholder(
            scope.newProjectsEnvs[0]?.serverConfig ?? null,
          )}
          platforms={scope.newProjectsEnvs
            .map((env) => platformFromServerOs(env.serverConfig.environment.platform.os))
            .filter(Boolean)}
          disabled={sectionProps.disabled.newProjectsDirectory}
          managedReason={sectionProps.managedReason.newProjectsDirectory}
          canBrowse={scope.canBrowseNew}
          gitWarnings={scope.gitWarnings}
          onPreviewDraft={props.onPreviewDraft}
          onChangeScoped={sectionProps.onChangeScoped}
          onBrowse={() => props.onOpenBrowse("newProjectsDirectory")}
        />
      ) : null}
      <View className={scope.showNewProjectsRow ? "border-t border-border-subtle" : undefined}>
        <MobileProjectDirectoryRow
          key={`add:${scope.scopeResetKey}:${sectionProps.addProjectBaseDirectory ?? "mixed"}`}
          settingKey="addProjectBaseDirectory"
          savedValue={sectionProps.addProjectBaseDirectory}
          defaultPlaceholder="~/"
          platforms={sectionProps.environments
            .map((env) => platformFromServerOs(env.serverConfig.environment.platform.os))
            .filter(Boolean)}
          disabled={sectionProps.disabled.addProjectBaseDirectory}
          managedReason={sectionProps.managedReason.addProjectBaseDirectory}
          canBrowse={scope.canBrowseAdd}
          gitWarnings={[]}
          onChangeScoped={sectionProps.onChangeScoped}
          onBrowse={() => props.onOpenBrowse("addProjectBaseDirectory")}
        />
      </View>
    </>
  );
}

export function NewProjectsSettingsSection(props: NewProjectsSettingsSectionProps) {
  const gt = useGT();
  const [activeBrowser, setActiveBrowser] = useState<ProjectDirectorySettingKey | null>(null);
  const [previewDraft, setPreviewDraft] = useState<string | null>(null);
  const scope = useMobileDirectoryScope(props, previewDraft);
  const activeEnvs =
    activeBrowser === "newProjectsDirectory" ? scope.newProjectsEnvs : props.environments;

  return (
    <>
      <SettingsSection
        title={gt("New projects")}
        footer={
          props.projectSelected
            ? gt("Environment-wide settings. Select All projects to change them.")
            : !scope.canBrowseAny && props.environments.length > 0
              ? gt("This connection lacks permission to browse host folders.")
              : undefined
        }
      >
        <MobileNewProjectsSectionRows
          sectionProps={props}
          scope={scope}
          onPreviewDraft={setPreviewDraft}
          onOpenBrowse={setActiveBrowser}
        />
      </SettingsSection>

      {activeBrowser !== null && activeEnvs.length > 0 ? (
        <HostFolderBrowserSheet
          settingKey={activeBrowser}
          environments={activeEnvs}
          preferredEnvironmentId={pickPreferredBrowseEnvId(
            activeEnvs,
            activeBrowser,
            scope.readableIds,
            scope.writableIds,
          )}
          onSaveHost={props.onSaveSingleHost}
          onClose={() => setActiveBrowser(null)}
        />
      ) : null}
    </>
  );
}

function useMobilePathRowDraft(input: {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly savedValue: string | null;
  readonly platforms: readonly string[];
  readonly onPreviewDraft?: ((draft: string | null) => void) | undefined;
  readonly onChangeScoped: (patch: ServerSettingsPatch) => void;
}) {
  const messages = useMessages();
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isNew = input.settingKey === "newProjectsDirectory";

  return {
    draft,
    error,
    change: (next: string) => {
      setError(null);
      setDraft(next);
      input.onPreviewDraft?.(next);
    },
    commit: (rawValue: string) => {
      const validated = validateProjectDirectorySetting(
        { settingKey: input.settingKey, value: rawValue, platforms: input.platforms },
        messages,
      );
      input.onPreviewDraft?.(null);
      if (!validated.ok) return setError(validated.error);
      setError(null);
      setDraft(null);
      if (input.savedValue === null || validated.value !== input.savedValue) {
        input.onChangeScoped(
          isNew
            ? { newProjectsDirectory: validated.value }
            : { addProjectBaseDirectory: validated.value },
        );
      }
    },
    reset: () => {
      setError(null);
      setDraft(null);
      input.onPreviewDraft?.(null);
      input.onChangeScoped(isNew ? { newProjectsDirectory: "" } : { addProjectBaseDirectory: "" });
    },
  };
}

function MobileProjectDirectoryRow(props: {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly savedValue: string | null;
  readonly defaultPlaceholder: string;
  readonly platforms: readonly string[];
  readonly disabled: boolean;
  readonly managedReason: string | undefined;
  readonly canBrowse: boolean;
  readonly gitWarnings: readonly MobileGitWarningItem[];
  readonly onPreviewDraft?: ((draft: string | null) => void) | undefined;
  readonly onChangeScoped: (patch: ServerSettingsPatch) => void;
  readonly onBrowse: () => void;
}) {
  const gt = useGT();
  const field = useMobilePathRowDraft(props);
  const isNewProjects = props.settingKey === "newProjectsDirectory";

  return (
    <>
      <DirectorySettingField
        label={isNewProjects ? gt("New projects directory") : gt("Add project starts in")}
        description={
          props.managedReason ??
          (isNewProjects
            ? gt("Folder where New Project creates repositories. Leave empty to use {path}.", {
                path: props.defaultPlaceholder,
              })
            : gt('Leave empty to use "~/" when the Add Project browser opens.'))
        }
        savedValue={props.savedValue}
        draftValue={field.draft}
        placeholder={props.savedValue === null ? gt("Mixed") : props.defaultPlaceholder}
        disabled={props.disabled}
        canBrowse={props.canBrowse}
        canReset={!props.disabled && (props.savedValue === null || props.savedValue !== "")}
        error={field.error}
        onChangeDraft={field.change}
        onCommit={field.commit}
        onBrowse={props.onBrowse}
        onReset={field.reset}
      />
      <MobileGitWarningList gitWarnings={props.gitWarnings} />
    </>
  );
}

function MobileGitWarningList(props: { readonly gitWarnings: readonly MobileGitWarningItem[] }) {
  const gt = useGT();
  return (
    <>
      {props.gitWarnings.map((warning) => (
        <View key={`${warning.environmentId}:${warning.repositoryRoot}`} className="px-4 pb-3">
          <Notice
            icon="exclamationmark.triangle"
            message={
              warning.machineLabel
                ? gt(
                    "On {machine}, this path is inside existing Git repository {repository}. New projects created here will be nested repositories.",
                    { machine: warning.machineLabel, repository: warning.repositoryRoot },
                  )
                : gt(
                    "This path is inside existing Git repository {repository}. New projects created here will be nested repositories.",
                    { repository: warning.repositoryRoot },
                  )
            }
          />
        </View>
      ))}
    </>
  );
}

function DirectorySettingField(props: {
  readonly label: string;
  readonly description: string;
  readonly savedValue: string | null;
  readonly draftValue: string | null;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly canBrowse: boolean;
  readonly canReset: boolean;
  readonly error: string | null;
  readonly onChangeDraft: (next: string) => void;
  readonly onCommit: (next: string) => void;
  readonly onBrowse: () => void;
  readonly onReset: () => void;
}) {
  const currentText = props.draftValue ?? props.savedValue ?? "";
  return (
    <View className="gap-2 px-4 py-3">
      <DirectorySettingHeader
        label={props.label}
        canReset={props.canReset}
        canBrowse={props.canBrowse}
        onReset={props.onReset}
        onBrowse={props.onBrowse}
      />
      <Text textRole="footnote" className="text-foreground-muted">
        {props.description}
      </Text>
      <AppTextInput
        accessibilityLabel={props.label}
        value={currentText}
        onChangeText={(text) => props.onChangeDraft(resolvePastedPath(currentText, text))}
        placeholder={props.placeholder}
        editable={!props.disabled}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="done"
        onEndEditing={() => props.draftValue !== null && props.onCommit(props.draftValue)}
        onSubmitEditing={() => props.draftValue !== null && props.onCommit(props.draftValue)}
        className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
      />
      {props.error !== null ? (
        <Text textRole="footnote" className="text-danger-foreground">
          {props.error}
        </Text>
      ) : null}
    </View>
  );
}

function DirectorySettingHeader(props: {
  readonly label: string;
  readonly canReset: boolean;
  readonly canBrowse: boolean;
  readonly onReset: () => void;
  readonly onBrowse: () => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-row items-center justify-between gap-2">
      <Text textRole="body" className="flex-1 text-foreground">
        {props.label}
      </Text>
      <View className="flex-row items-center gap-3">
        {props.canReset ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Reset {label} to default", { label: props.label })}
            onPress={props.onReset}
            className="min-h-8 justify-center px-1 active:opacity-60"
          >
            <Text className="text-sm font-t3-medium text-foreground-muted">
              <T>Reset</T>
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Browse {label}", { label: props.label })}
          disabled={!props.canBrowse}
          onPress={props.onBrowse}
          className="min-h-8 justify-center px-1 active:opacity-60 disabled:opacity-45"
        >
          <Text className="text-sm font-t3-medium text-primary-text">
            <T>Browse</T>
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
