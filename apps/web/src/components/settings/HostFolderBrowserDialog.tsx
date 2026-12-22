import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  canPreloadBrowsePath,
  createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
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
import { appendBrowsePathSegment } from "@t3tools/client-runtime/state/projects";
import {
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  isManagedSettingPath,
} from "@t3tools/contracts";
import { resolvePastedPath } from "@t3tools/shared/path";
import { type KeyboardEvent, useEffect, useId, useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { m } from "../../i18n/messages";
import type { EnvironmentPresentation } from "../../state/environments";
import { filesystemEnvironment, useFilesystemReadAccess } from "../../state/filesystem";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { toastManager } from "../ui/toast";
import { FolderBrowserList, HostPickerField } from "./HostFolderBrowserList";
import { NestedGitRepoWarning } from "./NestedGitRepoWarning";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

interface HostFolderBrowserDialogProps {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly environments: readonly EnvironmentPresentation[];
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly onClose: () => void;
}

interface HostFolderQueriesInput {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly activeEnvId: EnvironmentId | null;
  readonly query: string;
  readonly platform: string;
}

function useHostFolderQueries(input: HostFolderQueriesInput) {
  const messages = useMessages();
  const browseAccess = useFilesystemReadAccess(input.activeEnvId, messages);
  const browsePath = getFilesystemBrowsePath(
    input.query,
    input.platform,
    input.activeEnvId !== null,
  );
  const debouncedGitCheckPath = useDebouncedValue(
    input.settingKey === "newProjectsDirectory"
      ? getProjectDirectoryGitCheckPath(input.query, input.platform)
      : null,
    120,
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
    browsePath,
    visibleEntries,
    activeStatus: extractBrowseRepositoryStatus(useSeparateGitCheck ? gitCheckQuery : browseQuery),
  };
}

function useSelectedHostDraft(props: HostFolderBrowserDialogProps) {
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(() =>
    resolveFolderBrowserInitialEnvironmentId(props.environments, props.preferredEnvironmentId),
  );
  const activeEnv =
    props.environments.find((env) => env.environmentId === selectedEnvId) ??
    props.environments[0] ??
    null;
  const activeEnvId = activeEnv?.environmentId ?? null;
  const platform = platformFromServerOs(activeEnv?.serverConfig?.environment.platform.os);
  const [pathsByEnv, setPathsByEnv] = useState<ReadonlyMap<EnvironmentId, string>>(new Map());
  const seedQuery = getInitialProjectDirectoryBrowseQuery({
    settingKey: props.settingKey,
    currentSetting: activeEnv?.serverConfig?.settings[props.settingKey] ?? "",
  });
  const query = activeEnvId !== null ? (pathsByEnv.get(activeEnvId) ?? seedQuery) : seedQuery;
  return { activeEnv, activeEnvId, platform, query, setSelectedEnvId, setPathsByEnv };
}

function useHostFolderNavigation(
  draft: ReturnType<typeof useSelectedHostDraft>,
  clearError: () => void,
) {
  const [browseNavigation] = useState(createBrowseNavigationCoordinator);
  const loadBrowsePath = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels in-flight directory navigations when the dialog unmounts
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

function useHostFolderSubmit(
  props: HostFolderBrowserDialogProps,
  draft: ReturnType<typeof useSelectedHostDraft>,
) {
  const gt = useGT();
  const messages = useMessages();
  const [saving, setSaving] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const persistServer = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const hasWriteScope = useEnvironmentScope(draft.activeEnvId, AuthSettingsWriteScope);
  const policy = draft.activeEnv?.serverConfig?.managedPolicy;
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
    const patch =
      props.settingKey === "newProjectsDirectory"
        ? { newProjectsDirectory: validated.value }
        : { addProjectBaseDirectory: validated.value };
    const result = await persistServer({
      environmentId: draft.activeEnv.environmentId,
      input: { patch },
    });
    setSaving(false);
    if (result._tag === "Success") return props.onClose();
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt("Setting not saved"),
        description: atomCommandFailureMessage(result, m),
      });
    }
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

export function HostFolderBrowserDialog(props: HostFolderBrowserDialogProps) {
  const gt = useGT();
  const draft = useSelectedHostDraft(props);
  const submission = useHostFolderSubmit(props, draft);
  const navigation = useHostFolderNavigation(draft, submission.clearError);
  const queries = useHostFolderQueries({
    settingKey: props.settingKey,
    activeEnvId: draft.activeEnvId,
    query: draft.query,
    platform: draft.platform,
  });

  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {props.settingKey === "newProjectsDirectory"
              ? gt("Choose new projects directory")
              : gt("Choose starting folder for Add Project")}
          </DialogTitle>
          <DialogDescription>
            {props.environments.length > 1
              ? gt("Select a machine to browse its folders. Saving updates only that machine.")
              : gt("Browse folders on the connected machine or enter a path directly.")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <HostFolderDialogBody
            settingKey={props.settingKey}
            environments={props.environments}
            draft={draft}
            navigation={navigation}
            submission={submission}
            queries={queries}
          />
        </DialogPanel>
        <HostFolderDialogFooter
          selectedPreview={normalizeSelectedProjectDirectory(draft.query, props.settingKey)}
          saving={submission.saving}
          disabled={draft.activeEnv === null || submission.saving || !submission.canWriteHost}
          onClose={props.onClose}
          onSubmit={submission.submit}
        />
      </DialogPopup>
    </Dialog>
  );
}

function HostFolderDialogFooter(props: {
  readonly selectedPreview: string;
  readonly saving: boolean;
  readonly disabled: boolean;
  readonly onClose: () => void;
  readonly onSubmit: () => Promise<void>;
}) {
  const gt = useGT();
  return (
    <DialogFooter>
      <Button type="button" variant="outline" onClick={props.onClose}>
        <T>Cancel</T>
      </Button>
      <Button type="button" disabled={props.disabled} onClick={() => void props.onSubmit()}>
        {props.saving
          ? gt("Saving…")
          : props.selectedPreview.length > 0
            ? gt("Use {path}", { path: props.selectedPreview })
            : gt("Use default")}
      </Button>
    </DialogFooter>
  );
}

function HostFolderDialogBody(props: {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly environments: readonly EnvironmentPresentation[];
  readonly draft: ReturnType<typeof useSelectedHostDraft>;
  readonly navigation: ReturnType<typeof useHostFolderNavigation>;
  readonly submission: ReturnType<typeof useHostFolderSubmit>;
  readonly queries: ReturnType<typeof useHostFolderQueries>;
}) {
  const { draft, navigation, submission, queries } = props;
  return (
    <div className="flex flex-col gap-3">
      {props.environments.length > 1 ? (
        <HostPickerField
          environments={props.environments}
          activeEnv={draft.activeEnv}
          onSelect={(envId) => {
            submission.clearError();
            draft.setSelectedEnvId(envId);
          }}
        />
      ) : null}
      <FolderPathInputField
        settingKey={props.settingKey}
        environments={props.environments}
        activeEnv={draft.activeEnv}
        query={draft.query}
        browsePath={queries.browsePath}
        visibleEntries={queries.visibleEntries}
        onChangeQuery={navigation.setQueryForActiveHost}
        onNavigate={navigation.navigateTo}
        onSubmit={submission.submit}
      />
      <HostFolderDialogNotices
        settingKey={props.settingKey}
        managedOrganization={submission.managedOrganization}
        validationError={submission.validationError}
        repositoryRoot={queries.activeStatus.repositoryRoot}
      />
      <FolderBrowserList
        view={queries.listView}
        onNavigate={(nextPath) => void navigation.navigateTo(nextPath)}
      />
    </div>
  );
}

function HostFolderDialogNotices(props: {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly managedOrganization: string | undefined;
  readonly validationError: string | null;
  readonly repositoryRoot: string | null;
}) {
  const gt = useGT();
  return (
    <>
      {props.managedOrganization !== undefined ? (
        <p className="text-muted-foreground text-xs">
          {gt("Managed by {organization}.", { organization: props.managedOrganization })}
        </p>
      ) : null}
      {props.validationError ? (
        <p role="alert" className="text-destructive-foreground text-xs">
          {props.validationError}
        </p>
      ) : null}
      {props.settingKey === "newProjectsDirectory" && props.repositoryRoot !== null ? (
        <NestedGitRepoWarning repositoryRoot={props.repositoryRoot} />
      ) : null}
    </>
  );
}

function handleFolderInputKeyDown(
  event: KeyboardEvent<HTMLInputElement>,
  browsePath: ReturnType<typeof getFilesystemBrowsePath>,
  visibleEntries: ReadonlyArray<{ readonly name: string; readonly fullPath: string }>,
  onChangeQuery: (next: string) => void,
  onNavigate: (nextPath: string) => Promise<void>,
  onSubmit: () => Promise<void>,
) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  if (event.key === "Tab" && browsePath.isBrowsing) {
    const completion = getFilesystemBrowseTabCompletion(visibleEntries, browsePath.filterQuery);
    if (!completion) return;
    event.preventDefault();
    if (completion.isComplete) {
      void onNavigate(appendBrowsePathSegment(browsePath.directoryPath, completion.name));
    } else {
      onChangeQuery(`${browsePath.directoryPath}${completion.name}`);
    }
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    void onSubmit();
  }
}

function FolderPathInputField(props: {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly environments: readonly EnvironmentPresentation[];
  readonly activeEnv: EnvironmentPresentation | null;
  readonly query: string;
  readonly browsePath: ReturnType<typeof getFilesystemBrowsePath>;
  readonly visibleEntries: ReadonlyArray<{ readonly name: string; readonly fullPath: string }>;
  readonly onChangeQuery: (next: string) => void;
  readonly onNavigate: (nextPath: string) => Promise<void>;
  readonly onSubmit: () => Promise<void>;
}) {
  const gt = useGT();
  const inputId = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={inputId}>
        {props.activeEnv && props.environments.length > 1
          ? gt("Folder on {machine}", {
              machine: settingsScopeEnvironmentLabel(props.activeEnv, props.environments),
            })
          : gt("Folder path")}
      </Label>
      <Input
        dir="ltr"
        id={inputId}
        value={props.query}
        onChange={(event) =>
          props.onChangeQuery(resolvePastedPath(props.query, event.target.value))
        }
        onKeyDown={(event) =>
          handleFolderInputKeyDown(
            event,
            props.browsePath,
            props.visibleEntries,
            props.onChangeQuery,
            props.onNavigate,
            props.onSubmit,
          )
        }
        placeholder={props.settingKey === "newProjectsDirectory" ? "~/codes" : "~/"}
        spellCheck={false}
        autoComplete="off"
        autoFocus
      />
    </div>
  );
}
