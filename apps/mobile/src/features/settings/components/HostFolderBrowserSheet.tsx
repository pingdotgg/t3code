import {
  canPreloadBrowsePath,
  createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  resolveFilesystemReadAccess,
} from "@t3tools/client-runtime/state/filesystem";
import {
  buildFolderBrowserListView,
  extractBrowseRepositoryStatus,
  getInitialProjectDirectoryBrowseQuery,
  getProjectDirectoryGitCheckPath,
  normalizeSelectedProjectDirectory,
  platformFromServerOs,
  type ProjectDirectorySettingKey,
  resolveFolderBrowserInitialEnvironmentId,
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
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { Notice } from "../../../components/ui/Notice";
import { Sheet } from "../../../components/ui/Sheet";
import { SheetScrollView } from "../../../components/ui/SheetScrollView";
import { filesystemEnvironment } from "../../../state/filesystem";
import { useEnvironmentConnection } from "../../../state/presentation";
import { useDebouncedValue } from "../../../state/queries";
import { useEnvironmentQuery } from "../../../state/query";
import {
  environmentSession,
  readEnvironmentScope,
  useEnvironmentScope,
} from "../../../state/session";
import { useAtomQueryRunner } from "../../../state/use-atom-query-runner";
import type { SettingsTarget } from "../settings-environment-filter";
import { MobileFolderEntryList } from "./HostFolderBrowserEntryList";
import { SettingsSection } from "./SettingsSection";

export interface HostFolderBrowserSheetProps {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly environments: readonly SettingsTarget[];
  readonly preferredEnvironmentId?: EnvironmentId | null | undefined;
  readonly onSaveHost: (
    environmentId: EnvironmentId,
    patch: ServerSettingsPatch,
  ) => Promise<boolean | void>;
  readonly onClose: () => void;
}

function useMobileFilesystemAccess(activeEnvId: EnvironmentId | null) {
  const messages = useMessages();
  const session = useEnvironmentQuery(
    activeEnvId === null ? null : environmentSession.sessionStateAtom(activeEnvId),
  );
  const env = useEnvironmentConnection(activeEnvId);
  return resolveFilesystemReadAccess(
    {
      isCatalogReady: env.isReady,
      connection: env.connection,
      session: session.data,
      sessionError: session.error,
    },
    messages,
  );
}

function useMobileFolderQueries(input: {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly activeEnvId: EnvironmentId | null;
  readonly query: string;
  readonly platform: string;
}) {
  const browseAccess = useMobileFilesystemAccess(input.activeEnvId);
  const browsePath = getFilesystemBrowsePath(
    input.query,
    input.platform,
    input.activeEnvId !== null,
  );
  const debouncedGitCheckPath = useDebouncedValue(
    input.settingKey === "newProjectsDirectory"
      ? getProjectDirectoryGitCheckPath(input.query, input.platform)
      : null,
    150,
  );
  const browseQuery = useEnvironmentQuery(
    browseAccess.canReadFiles && input.activeEnvId !== null && browsePath.directoryPath.length > 0
      ? filesystemEnvironment.browse({
          environmentId: input.activeEnvId,
          input: { partialPath: browsePath.directoryPath },
        })
      : null,
  );
  const useSeparateGitCheck =
    debouncedGitCheckPath !== null && debouncedGitCheckPath !== browsePath.directoryPath;
  const gitCheckQuery = useEnvironmentQuery(
    browseAccess.canReadFiles && input.activeEnvId !== null && useSeparateGitCheck
      ? filesystemEnvironment.browse({
          environmentId: input.activeEnvId,
          input: { partialPath: debouncedGitCheckPath },
        })
      : null,
  );
  const { visibleEntries } = filterFilesystemBrowseEntries(
    browseQuery.data?.entries ?? [],
    browsePath.filterQuery,
  );
  return {
    listView: buildFolderBrowserListView({
      browseAccess,
      browseQuery,
      browsePath,
      entries: visibleEntries,
    }),
    activeStatus: extractBrowseRepositoryStatus(useSeparateGitCheck ? gitCheckQuery : browseQuery),
  };
}

function useMobileHostDraft(props: HostFolderBrowserSheetProps) {
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(() =>
    resolveFolderBrowserInitialEnvironmentId(
      props.environments,
      props.preferredEnvironmentId ?? null,
    ),
  );
  const activeEnv =
    props.environments.find((env) => env.environmentId === selectedEnvId) ??
    props.environments[0] ??
    null;
  const activeEnvId = activeEnv?.environmentId ?? null;
  const platform = platformFromServerOs(activeEnv?.serverConfig.environment.platform.os);
  const [pathsByEnv, setPathsByEnv] = useState<ReadonlyMap<EnvironmentId, string>>(new Map());
  const seedQuery = getInitialProjectDirectoryBrowseQuery({
    settingKey: props.settingKey,
    currentSetting: activeEnv?.serverConfig.settings[props.settingKey] ?? "",
  });
  const query = activeEnvId !== null ? (pathsByEnv.get(activeEnvId) ?? seedQuery) : seedQuery;
  return { activeEnv, activeEnvId, platform, query, setSelectedEnvId, setPathsByEnv };
}

function useMobileFolderNavigation(
  draft: ReturnType<typeof useMobileHostDraft>,
  clearError: () => void,
) {
  const [browseNavigation] = useState(createBrowseNavigationCoordinator);
  const loadBrowsePath = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels in-flight folder navigations when the sheet unmounts
  useEffect(() => () => browseNavigation.invalidate(), [browseNavigation]);

  const setQueryForActiveHost = (next: string) => {
    browseNavigation.invalidate();
    clearError();
    if (draft.activeEnvId !== null) {
      draft.setPathsByEnv((prev) => new Map(prev).set(draft.activeEnvId!, next));
    }
  };
  const navigateTo = async (nextDirectoryPath: string) => {
    const envId = draft.activeEnvId;
    if (envId === null) return;
    await browseNavigation.run(
      async () => {
        if (
          readEnvironmentScope(envId, AuthFilesystemReadScope) &&
          canPreloadBrowsePath(draft.activeEnv?.connection.phase)
        ) {
          await loadBrowsePath({ environmentId: envId, input: { partialPath: nextDirectoryPath } });
        }
      },
      () => {
        clearError();
        draft.setPathsByEnv((prev) => new Map(prev).set(envId, nextDirectoryPath));
      },
    );
  };
  return { setQueryForActiveHost, navigateTo };
}

function useMobileFolderSubmit(
  props: HostFolderBrowserSheetProps,
  draft: ReturnType<typeof useMobileHostDraft>,
) {
  const messages = useMessages();
  const [saving, setSaving] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const hasWriteScope = useEnvironmentScope(draft.activeEnvId, AuthSettingsWriteScope);
  const policy = draft.activeEnv?.serverConfig.managedPolicy;
  const isLockedByPolicy = isManagedSettingPath(policy, props.settingKey);
  const canWriteHost = hasWriteScope && !isLockedByPolicy;

  const submit = async () => {
    if (draft.activeEnv === null || saving || !canWriteHost) return;
    const validated = validateProjectDirectorySetting(
      { settingKey: props.settingKey, value: draft.query, platform: draft.platform },
      messages,
    );
    if (!validated.ok) return setValidationError(validated.error);
    setSaving(true);
    setValidationError(null);
    const patch: ServerSettingsPatch =
      props.settingKey === "newProjectsDirectory"
        ? { newProjectsDirectory: validated.value }
        : { addProjectBaseDirectory: validated.value };
    const saved = await props.onSaveHost(draft.activeEnv.environmentId, patch).then(
      (result) => result !== false,
      () => false,
    );
    setSaving(false);
    if (saved) props.onClose();
  };
  return {
    saving,
    canWriteHost,
    managedOrganization: isLockedByPolicy ? policy?.organization : undefined,
    validationError,
    clearError: () => setValidationError(null),
    submit,
  };
}

export function HostFolderBrowserSheet(props: HostFolderBrowserSheetProps) {
  const gt = useGT();
  const draft = useMobileHostDraft(props);
  const submission = useMobileFolderSubmit(props, draft);
  const navigation = useMobileFolderNavigation(draft, submission.clearError);
  const queries = useMobileFolderQueries({
    settingKey: props.settingKey,
    activeEnvId: draft.activeEnvId,
    query: draft.query,
    platform: draft.platform,
  });
  const title =
    props.settingKey === "newProjectsDirectory"
      ? gt("New projects directory")
      : gt("Add project starts in");

  return (
    <Sheet title={title} dismissDisabled={submission.saving} onClose={props.onClose}>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
      >
        <MobileFolderSheetBody
          title={title}
          settingKey={props.settingKey}
          environments={props.environments}
          draft={draft}
          navigation={navigation}
          submission={submission}
          queries={queries}
        />
      </SheetScrollView>
    </Sheet>
  );
}

function MobileFolderSheetBody(props: {
  readonly title: string;
  readonly settingKey: ProjectDirectorySettingKey;
  readonly environments: readonly SettingsTarget[];
  readonly draft: ReturnType<typeof useMobileHostDraft>;
  readonly navigation: ReturnType<typeof useMobileFolderNavigation>;
  readonly submission: ReturnType<typeof useMobileFolderSubmit>;
  readonly queries: ReturnType<typeof useMobileFolderQueries>;
}) {
  const { draft, navigation, submission, queries } = props;
  const selectedPreview = normalizeSelectedProjectDirectory(draft.query, props.settingKey);

  return (
    <>
      {props.environments.length > 1 ? (
        <MobileHostPickerSection
          environments={props.environments}
          activeEnvId={draft.activeEnvId}
          disabled={submission.saving}
          onSelect={(envId) => {
            submission.clearError();
            draft.setSelectedEnvId(envId);
          }}
        />
      ) : null}
      <MobileFolderPathSection
        title={props.title}
        settingKey={props.settingKey}
        query={draft.query}
        managedOrganization={submission.managedOrganization}
        onChangeQuery={navigation.setQueryForActiveHost}
        onSubmit={submission.submit}
      />
      <MobileFolderSubmitSection
        settingKey={props.settingKey}
        validationError={submission.validationError}
        repositoryRoot={queries.activeStatus.repositoryRoot}
        selectedPreview={selectedPreview}
        saving={submission.saving}
        disabled={draft.activeEnv === null || submission.saving || !submission.canWriteHost}
        onSubmit={submission.submit}
      />
      <MobileFolderEntryList
        view={queries.listView}
        onNavigate={(nextPath) => void navigation.navigateTo(nextPath)}
      />
    </>
  );
}

function MobileFolderSubmitSection(props: {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly validationError: string | null;
  readonly repositoryRoot: string | null;
  readonly selectedPreview: string;
  readonly saving: boolean;
  readonly disabled: boolean;
  readonly onSubmit: () => Promise<void>;
}) {
  const gt = useGT();
  return (
    <>
      {props.validationError !== null ? (
        <Notice tone="danger" icon="exclamationmark.triangle" message={props.validationError} />
      ) : null}
      {props.settingKey === "newProjectsDirectory" && props.repositoryRoot !== null ? (
        <Notice
          icon="exclamationmark.triangle"
          message={gt(
            "This path is inside existing Git repository {repository}. New projects created here will be nested repositories.",
            { repository: props.repositoryRoot },
          )}
        />
      ) : null}
      <Button
        tone="primary"
        fullWidth
        loading={props.saving}
        disabled={props.disabled}
        label={
          props.selectedPreview.length > 0
            ? gt("Use {path}", { path: props.selectedPreview })
            : gt("Use default")
        }
        onPress={() => void props.onSubmit()}
      />
    </>
  );
}

function MobileFolderPathSection(props: {
  readonly title: string;
  readonly settingKey: ProjectDirectorySettingKey;
  readonly query: string;
  readonly managedOrganization: string | undefined;
  readonly onChangeQuery: (next: string) => void;
  readonly onSubmit: () => Promise<void>;
}) {
  const gt = useGT();
  return (
    <SettingsSection
      title={gt("Folder path")}
      footer={
        props.managedOrganization !== undefined
          ? gt("Managed by {organization}.", { organization: props.managedOrganization })
          : undefined
      }
    >
      <View className="px-4 py-3">
        <AppTextInput
          accessibilityLabel={props.title}
          value={props.query}
          onChangeText={(text) => props.onChangeQuery(resolvePastedPath(props.query, text))}
          placeholder={props.settingKey === "newProjectsDirectory" ? "~/codes" : "~/"}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          onSubmitEditing={() => void props.onSubmit()}
          className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
        />
      </View>
    </SettingsSection>
  );
}

function MobileHostPickerSection(props: {
  readonly environments: readonly SettingsTarget[];
  readonly activeEnvId: EnvironmentId | null;
  readonly disabled: boolean;
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  return (
    <SettingsSection title={gt("Machine")} footer={gt("Saving updates only the selected machine.")}>
      {props.environments.map((env, index) => (
        <ListChoiceRow
          key={env.environmentId}
          label={env.label}
          selected={env.environmentId === props.activeEnvId}
          separated={index > 0}
          disabled={props.disabled}
          onPress={() => props.onSelect(env.environmentId)}
        />
      ))}
    </SettingsSection>
  );
}
