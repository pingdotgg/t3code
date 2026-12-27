import { useAtomValue } from "@effect/atom-react";
import {
  addProjectRemoteSourceLabel,
  addProjectRemoteSourcePathHint,
  addProjectRemoteSourceProvider,
  type AddProjectRemoteSource,
  buildAddProjectRemoteSourceReadiness,
  buildProjectCreateCommand,
  canCreateProjectInEnvironment,
  defaultHostCloneUrl,
  getAddProjectInitialQuery,
  getCloneDestinationBrowsePath,
  getCloneDestinationPath,
  getCloneDirectoryName,
  getCloneDirectoryPath,
  getDefaultCloneUrl,
  getNewProjectPathPreview,
  getNewProjectPublishTarget,
  getNewProjectPublishTargets,
  getNewProjectRepository,
  githubIncompleteOwnerRepositoryMessage,
  isMissingCloneParentBrowseFailure,
  normalizePastedCloneUrl,
  parseAddProjectRemoteSource,
  resolveAddProjectEnvironment,
  resolveAddProjectPath,
  sortAddProjectProviderSources,
} from "@t3tools/client-runtime/operations/projects";
import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import {
  appendBrowsePathSegment,
  inferProjectTitleFromPath,
  isExplicitRelativeProjectPath,
  isWindowsPlatform,
} from "@t3tools/client-runtime/state/projects";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import { CommandId, ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { isHostPath, isRootPath, resolvePastedPath } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type Ref, useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import type { AddProjectRoutes, DetailRoutes } from "../../routes.ts";
import { useFilesystemReadAccess, filesystemEnvironment } from "../../state/filesystem.ts";
import { randomUUID } from "../../platform/native.ts";
import { threadHandoffEnvironment } from "../../state/peerLinks.ts";
import { listedCloneStarts, waitForProjectClone } from "../../state/projectClones.ts";
import { projectEnvironment, waitForProject } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { sourceControlEnvironment } from "../../state/sourceControl.ts";
import { formatQueryError } from "../../state/forge.ts";
import { environmentProjects } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { Note, SettingsPage } from "../settings/controls.tsx";
import {
  type AddProjectEnvironment,
  addProjectEnvironmentsAtom,
  type AnyStack,
  failureMessage,
  NOT_ARRIVED_MESSAGE,
  openExistingProject,
  openNewChatOnProject,
  sortAddProjectEnvironmentsByLabel,
  suggestAppAccessForRemote,
} from "./addProject.ts";

const NO_RESULT = Atom.make(AsyncResult.initial<never>()).pipe(
  Atom.withLabel("nitro:add-project:none"),
);

function useEnvironmentFromParam(environmentId: EnvironmentId | undefined) {
  const environments = useAtomValue(addProjectEnvironmentsAtom);
  return resolveAddProjectEnvironment(
    sortAddProjectEnvironmentsByLabel(environments),
    environmentId ?? null,
  );
}

/** The platform's single-line field in a grouped card. */
function Field(props: {
  readonly placeholder: string;
  readonly defaultValue: string;
  readonly onChange: (text: string) => void;
  readonly inputRef?: Ref<TextInputRef>;
}) {
  return (
    <GroupedSection>
      <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 4, paddingBottom: 4 }}>
        <TextInput
          {...(props.inputRef === undefined ? {} : { ref: props.inputRef })}
          defaultValue={props.defaultValue}
          placeholder={props.placeholder}
          onTextChanged={(change) => props.onChange(change.text)}
          layout={{ height: 44 }}
        />
      </View>
    </GroupedSection>
  );
}

function EmptyEnvironmentState() {
  const m = useMessages();
  return (
    <View layout={{ gap: 12, alignItems: "flex-start" }}>
      <Note>{m(msg("Start or reconnect an environment before adding a project."))}</Note>
      <Button
        label={m(msg("Add environment"))}
        tone="primary"
        onPress={() => openAppLink({ kind: "settings", screen: { name: "AddEnvironment" } })}
      />
    </View>
  );
}

function EnvironmentChoices(props: {
  readonly environments: ReadonlyArray<AddProjectEnvironment>;
  readonly selected: EnvironmentId | null;
  readonly disabled?: boolean;
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <GroupedSection title={m(msg("Environments"))}>
      {props.environments.map((environment) => (
        <GroupedRow
          key={environment.environmentId}
          icon="desktopcomputer"
          title={environment.label}
          {...(environment.status === null ? {} : { subtitle: environment.status })}
          disabled={props.disabled === true || environment.status !== null}
          accessory={
            environment.environmentId === props.selected ? (
              <Icon name="checkmark" size={17} color={theme.icon} />
            ) : undefined
          }
          onPress={() => props.onSelect(environment.environmentId)}
        />
      ))}
    </GroupedSection>
  );
}

/** apps/mobile's AddProject: where the project comes from, on which environment. */
export function AddProjectScreen() {
  const m = useMessages();
  const navigation = useNavigation<AnyStack>();
  const params = useRoute().params as AddProjectRoutes["AddProject"];
  const environments = useAtomValue(addProjectEnvironmentsAtom);
  const [chosen, setChosen] = useState(params?.environmentId ?? null);
  const selected =
    environments.find((environment) => environment.environmentId === chosen) ??
    sortAddProjectEnvironmentsByLabel(environments).find((environment) =>
      canCreateProjectInEnvironment(environment.connectionState),
    ) ??
    null;
  const environmentId = selected?.environmentId ?? null;
  const connected = canCreateProjectInEnvironment(selected?.connectionState);
  const canCreate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const canClone = connected && canCreate && canWriteSourceControl;
  const discovery = useAtomValue(
    environmentId === null || !connected
      ? NO_RESULT
      : sourceControlEnvironment.discovery({ environmentId, input: {} }),
  );
  const readiness = buildAddProjectRemoteSourceReadiness(
    AsyncResult.getOrElse(discovery, () => null),
    m,
  );
  const sources: ReadonlyArray<AddProjectRemoteSource> =
    selected === null
      ? []
      : [
          "url",
          ...sortAddProjectProviderSources(readiness, selected.offeredSourceControlProviders),
        ];

  return (
    <SettingsPage lazy>
      {selected === null ? <EmptyEnvironmentState key="empty" /> : null}
      {environments.length > 1 || (selected !== null && !connected) ? (
        <EnvironmentChoices
          key="environments"
          environments={environments}
          selected={environmentId}
          onSelect={setChosen}
        />
      ) : null}
      {selected === null ? null : (
        <GroupedSection key="sources">
          {selected.newProjectsRoot === null ? null : (
            <GroupedRow
              key="new"
              icon="plus"
              title={m(msg("New project"))}
              subtitle={m(msg("Start a new Git repository from a name"))}
              chevron
              disabled={!connected}
              onPress={() =>
                navigation.push("AddProjectNew", { environmentId: selected.environmentId })
              }
            />
          )}
          <GroupedRow
            key="local"
            icon="folder.badge.plus"
            title={m(msg("Local folder"))}
            subtitle={
              canCreate
                ? m(msg("Browse a folder on disk"))
                : m(msg("This connection cannot add projects."))
            }
            chevron
            disabled={!connected || !canCreate}
            onPress={() =>
              navigation.push("AddProjectLocal", { environmentId: selected.environmentId })
            }
          />
          {sources.map((source) => {
            const ready = canClone && readiness(source).ready;
            const label = addProjectRemoteSourceLabel(source, m);
            const hint = !canClone
              ? m(msg("This connection cannot clone projects."))
              : readiness(source).ready
                ? addProjectRemoteSourcePathHint(source, m)
                : (readiness(source).hint ?? "");
            return (
              <GroupedRow
                key={source}
                icon={source === "url" ? "link" : `sourcecontrol.${source}`}
                title={source === "url" ? label : m(msg`${{ provider: label }} repository`)}
                subtitle={
                  !ready
                    ? hint
                    : source === "url"
                      ? m(msg("Clone from a remote URL"))
                      : m(msg`Clone ${{ provider: label }} ${{ hint }}`)
                }
                chevron
                disabled={!ready}
                onPress={() =>
                  navigation.push("AddProjectRepository", {
                    environmentId: selected.environmentId,
                    source,
                  })
                }
              />
            );
          })}
        </GroupedSection>
      )}
      {discovery.waiting || (discovery._tag === "Initial" && connected) ? (
        <View key="discovering" layout={{ alignItems: "center" }}>
          <ActivityIndicator />
        </View>
      ) : null}
    </SettingsPage>
  );
}

/** apps/mobile's AddProjectRepository: a clone URL, or a forge repository to look up. */
export function AddProjectRepositoryScreen() {
  const m = useMessages();
  const navigation = useNavigation<AnyStack>();
  const params = useRoute().params as AddProjectRoutes["AddProjectRepository"];
  const environment = useEnvironmentFromParam(params.environmentId);
  const source = parseAddProjectRemoteSource(params.source);
  const discovery = useAtomValue(
    environment === null || source !== "url"
      ? NO_RESULT
      : sourceControlEnvironment.discovery({ environmentId: environment.environmentId, input: {} }),
  );
  const [input, setInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = input.trim();

  const lookup = async () => {
    if (environment === null || trimmed.length === 0 || submitting) return;
    dismissKeyboard();
    const incomplete = githubIncompleteOwnerRepositoryMessage(source, input, mNow);
    if (incomplete) {
      setError(incomplete);
      return;
    }
    setError(null);
    const provider = addProjectRemoteSourceProvider(source);
    if (!provider) {
      const remoteUrl = normalizePastedCloneUrl(input, {
        discovery: AsyncResult.getOrElse(discovery, () => null),
        settings: appAtomRegistry.get(serverEnvironment.configValueAtom(environment.environmentId))
          ?.settings,
        projects: appAtomRegistry.get(environmentProjects.projectsAtom),
      });
      navigation.push("AddProjectDestination", {
        environmentId: environment.environmentId,
        remoteUrl,
        repositoryTitle: remoteUrl,
        repositoryName: getCloneDirectoryName(remoteUrl),
      });
      return;
    }
    setSubmitting(true);
    const result = await executeAtomQuery(
      appAtomRegistry,
      sourceControlEnvironment.repository({
        environmentId: environment.environmentId,
        input: { provider, repository: trimmed },
      }),
      { reportFailure: false },
    );
    setSubmitting(false);
    if (result._tag === "Failure") {
      setError(failureMessage(result));
      return;
    }
    navigation.push("AddProjectDestination", {
      environmentId: environment.environmentId,
      remoteUrl: getDefaultCloneUrl(result.value),
      repositoryTitle: result.value.nameWithOwner,
      repositoryName: getCloneDirectoryName(result.value.nameWithOwner),
    });
  };

  return (
    <SettingsPage lazy>
      {error === null ? null : (
        <Note key="error" tone="danger">
          {error}
        </Note>
      )}
      {environment === null ? (
        <EmptyEnvironmentState key="empty" />
      ) : (
        <View key="form" layout={{ gap: 16 }}>
          <Field
            placeholder={
              source === "url"
                ? (defaultHostCloneUrl("org/repo") ?? "https://example.com/org/repo.git")
                : addProjectRemoteSourcePathHint(source, m)
            }
            defaultValue=""
            onChange={setInput}
          />
          <Button
            label={
              submitting
                ? m(msg("Looking up…"))
                : source === "url"
                  ? m(msg("Continue"))
                  : m(msg("Lookup repository"))
            }
            tone="primary"
            fullWidth
            disabled={submitting || trimmed.length === 0}
            onPress={() => void lookup()}
          />
        </View>
      )}
    </SettingsPage>
  );
}

/**
 * The path field and its folder browser, shared by Local folder and the clone destination. Each
 * environment keeps the path last typed or browsed for it, seeded from its Add project folder.
 */
function usePathInput(environment: AddProjectEnvironment | null, cloneDirectoryPath = "") {
  const initialDirectory = getAddProjectInitialQuery(environment?.baseDirectory ?? null);
  const seed = getCloneDestinationPath(
    isExplicitRelativeProjectPath(initialDirectory) ? "~/" : initialDirectory,
    cloneDirectoryPath,
  );
  const [paths, setPaths] = useState<ReadonlyMap<EnvironmentId, string>>(new Map());
  const path = (environment && paths.get(environment.environmentId)) ?? seed;
  const inputRef = useRef<TextInputRef>(null);
  const commit = (next: string) => {
    if (environment === null) return;
    setPaths((current) => new Map(current).set(environment.environmentId, next));
  };
  /** A folder picked in the browser, written into the field too. */
  const browseTo = (next: string) => {
    commit(next);
    inputRef.current?.setText(next);
  };
  const onTextChanged = (text: string) => {
    // The field echoes browseTo's own setText.
    if (text !== path) commit(resolvePastedPath(path, text));
  };
  // Registered roots are absolute and `~` expands on the host, so ask the host for its home.
  const resolveHomePath = async (value: string): Promise<string> => {
    if (!/^~(?:[\\/]|$)/.test(value) || environment === null) return value;
    const home = await executeAtomQuery(
      appAtomRegistry,
      filesystemEnvironment.browse({
        environmentId: environment.environmentId,
        input: { partialPath: "~" },
      }),
      { reportFailure: false },
    );
    return home._tag === "Success"
      ? `${home.value.parentPath.replace(/[\\/]+$/, "")}${value.slice(1)}`
      : value;
  };
  return { path, seed, browseTo, onTextChanged, inputRef, resolveHomePath };
}

function FolderBrowser(props: {
  readonly environment: AddProjectEnvironment;
  readonly path: string;
  readonly onNavigate: (path: string) => void;
  /** A clone's folder name: browsing keeps it on the end of the path. */
  readonly pinnedDirectoryName?: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environment } = props;
  const access = useFilesystemReadAccess(environment.environmentId);
  const browsePath = getFilesystemBrowsePath(props.path, environment.platform);
  const pinned = props.pinnedDirectoryName ?? "";
  const browseResult = useAtomValue(
    access.canReadFiles && browsePath.directoryPath.length > 0
      ? filesystemEnvironment.browse({
          environmentId: environment.environmentId,
          input: { partialPath: browsePath.directoryPath },
        })
      : NO_RESULT,
  );
  const pinnedMatches = isWindowsPlatform(environment.platform)
    ? browsePath.filterQuery.toLowerCase() === pinned.toLowerCase()
    : browsePath.filterQuery === pinned;
  const { visibleEntries } = filterFilesystemBrowseEntries(
    AsyncResult.getOrElse(browseResult, () => null)?.entries ?? [],
    pinnedMatches ? "" : browsePath.filterQuery,
  );
  const failure =
    browseResult._tag === "Failure"
      ? isMissingCloneParentBrowseFailure({
          cloning: pinned !== "",
          failure: Cause.squash(browseResult.cause),
        })
        ? { missing: true, text: m(msg("This folder does not exist yet. Cloning creates it.")) }
        : { missing: false, text: formatQueryError(browseResult.cause) }
      : null;
  const open = (name: string) => {
    const next = pinned
      ? getCloneDestinationBrowsePath({
          browseDirectoryPath: browsePath.directoryPath,
          selectedDirectoryName: name,
          cloneDirectoryName: pinned,
          caseSensitive: !isWindowsPlatform(environment.platform),
        })
      : getCloneDestinationPath(appendBrowsePathSegment(browsePath.directoryPath, name), "");
    props.onNavigate(next);
  };
  const up = () => {
    if (browsePath.parentPath)
      props.onNavigate(getCloneDestinationPath(browsePath.parentPath, pinned));
  };
  return (
    <GroupedSection title={m(msg("Browse folders"))}>
      {!access.canReadFiles && !access.isPending ? (
        <Text
          key="no-access"
          fontSize={14}
          color={theme.danger}
          numberOfLines={0}
          layout={{ padding: 18 }}
        >
          {access.error ?? m(msg("This connection cannot browse host folders."))}
        </Text>
      ) : null}
      {failure === null ? null : (
        <Text
          key="failure"
          fontSize={14}
          color={failure.missing ? theme.secondary : theme.danger}
          numberOfLines={0}
          layout={{ padding: 18 }}
        >
          {failure.text}
        </Text>
      )}
      {access.isPending || browseResult._tag === "Initial" ? (
        <View key="loading" layout={{ alignItems: "center", padding: 18 }}>
          <ActivityIndicator />
        </View>
      ) : null}
      {browsePath.canBrowseUp ? (
        <GroupedRow key="up" icon="arrow.turn.left.up" title=".." onPress={up} />
      ) : null}
      {visibleEntries.map((entry) => (
        <GroupedRow
          key={entry.fullPath}
          icon="folder"
          iconColor={theme.iconMuted}
          title={entry.name}
          onPress={() => open(entry.name)}
        />
      ))}
    </GroupedSection>
  );
}

type WorkspaceFolderTarget = DetailRoutes["ThreadWorkspaceFolder"];

function LocalFolderScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly workspace?: WorkspaceFolderTarget;
}) {
  const { workspace } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<AnyStack>();
  const focused = useIsFocused();
  const environment = useEnvironmentFromParam(workspace?.environmentId ?? props.environmentId);
  const canCreate = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const { path, seed, browseTo, onTextChanged, inputRef, resolveHomePath } =
    usePathInput(environment);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (environment === null || !canCreate || submitting) return;
    if (workspace !== undefined && !canCreateProjectInEnvironment(environment.connectionState)) {
      return;
    }
    dismissKeyboard();
    setError(null);
    const resolved = resolveAddProjectPath(
      {
        rawPath: path,
        currentProjectCwd: null,
        platform: environment.platform,
      },
      mNow,
    );
    if (!resolved.ok) {
      setError(resolved.error);
      return;
    }
    if (!readEnvironmentScope(environment.environmentId, AuthOrchestrationOperateScope)) {
      setError(
        workspace !== undefined
          ? mNow(msg("This connection cannot change threads."))
          : mNow(
              msg`This connection cannot add projects right now. Any existing files remain at ${{ path: resolved.path }}.`,
            ),
      );
      return;
    }
    setSubmitting(true);
    if (workspace !== undefined) {
      const result = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.moveThreadWorkspace,
        {
          environmentId: workspace.environmentId,
          input: {
            threadId: workspace.threadId,
            target: { type: workspace.mode, path: resolved.path },
          },
        },
        { reportFailure: false },
      );
      setSubmitting(false);
      if (result._tag === "Failure") {
        setError(failureMessage(result));
      } else if (focused) {
        navigation.goBack();
      }
      return;
    }
    const lookupPath = await resolveHomePath(resolved.path);
    if (await openExistingProject(navigation, environment.environmentId, lookupPath)) {
      setSubmitting(false);
      return;
    }
    const projectId = ProjectId.make(randomUUID());
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.create,
      {
        environmentId: environment.environmentId,
        input: buildProjectCreateCommand({
          commandId: CommandId.make(randomUUID()),
          projectId,
          workspaceRoot: resolved.path,
        }),
      },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      setSubmitting(false);
      setError(failureMessage(result));
      return;
    }
    const project = await waitForProject({ environmentId: environment.environmentId, projectId });
    setSubmitting(false);
    if (project === null) {
      alert(mNow(msg("Project added")), mNow(NOT_ARRIVED_MESSAGE));
      return;
    }
    openNewChatOnProject(navigation, { environmentId: environment.environmentId, projectId });
  };

  return (
    <SettingsPage lazy>
      {error === null ? null : (
        <Note key="error" tone="danger">
          {error}
        </Note>
      )}
      {environment === null ? (
        <EmptyEnvironmentState key="empty" />
      ) : (
        <View key="form" layout={{ gap: 16 }}>
          {canCreate ? null : (
            <Note tone="danger">
              {workspace !== undefined
                ? m(msg("This connection cannot change threads."))
                : m(msg("This connection cannot add projects."))}
            </Note>
          )}
          {workspace !== undefined ? (
            <Text fontSize={14} color={theme.secondary}>
              {environment.label}
            </Text>
          ) : null}
          <Field
            inputRef={inputRef}
            placeholder="~/projects/my-app"
            defaultValue={seed}
            onChange={onTextChanged}
          />
          <Button
            label={
              workspace !== undefined
                ? submitting
                  ? m(msg("Working…"))
                  : m(msg("Use folder"))
                : submitting
                  ? m(msg("Adding…"))
                  : m(msg("Add project"))
            }
            tone="primary"
            fullWidth
            disabled={
              !canCreate ||
              submitting ||
              (workspace !== undefined &&
                !canCreateProjectInEnvironment(environment.connectionState))
            }
            onPress={() => void submit()}
          />
        </View>
      )}
      {environment === null ? null : (
        <FolderBrowser key="browser" environment={environment} path={path} onNavigate={browseTo} />
      )}
    </SettingsPage>
  );
}

/** apps/mobile's AddProjectLocal: a folder on the host, typed or browsed. */
export function AddProjectLocalScreen() {
  const params = useRoute().params as AddProjectRoutes["AddProjectLocal"];
  return <LocalFolderScreen environmentId={params.environmentId} />;
}

/** apps/mobile's ThreadWorkspaceFolderRoute: picks a replacement folder for a missing workspace. */
export function ThreadWorkspaceFolderScreen() {
  const params = useRoute().params as WorkspaceFolderTarget;
  return <LocalFolderScreen environmentId={params.environmentId} workspace={params} />;
}

/** apps/mobile's AddProjectDestination: where on the host a repository is cloned to. */
export function AddProjectDestinationScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<AnyStack>();
  const params = useRoute().params as AddProjectRoutes["AddProjectDestination"];
  const environment = useEnvironmentFromParam(params.environmentId);
  const canCreate = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const canWriteSourceControl = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthSourceControlWriteScope,
  );
  const canClone = canCreate && canWriteSourceControl;
  const { remoteUrl } = params;
  const repositoryName = params.repositoryName.trim();
  const ghqDirectoryPath = environment?.ghqCloneLayout
    ? getCloneDirectoryPath(remoteUrl, true, repositoryName)
    : null;
  const cloneDirectoryName = ghqDirectoryPath?.split("/").at(-1) ?? repositoryName;
  const { path, seed, browseTo, onTextChanged, inputRef, resolveHomePath } = usePathInput(
    environment,
    ghqDirectoryPath ?? repositoryName,
  );
  const [submitting, setSubmitting] = useState(false);
  const [clonedProject, setClonedProject] = useState<ProjectId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const handoff = params.handoff;

  const submit = async () => {
    if (environment === null || submitting) return;
    if (
      !readEnvironmentScope(environment.environmentId, AuthSourceControlWriteScope) ||
      !readEnvironmentScope(environment.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    dismissKeyboard();
    setError(null);
    const finishHandoff = async (projectId: ProjectId) => {
      if (!handoff) return;
      const result = await runAtomCommand(
        appAtomRegistry,
        threadHandoffEnvironment.start,
        {
          environmentId: handoff.environmentId,
          input: {
            threadId: handoff.threadId,
            environmentId: environment.environmentId,
            projectId,
            ...(handoff.turnItemId === undefined ? {} : { turnItemId: handoff.turnItemId }),
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        setError(failureMessage(result));
      } else {
        navigation.goBack();
        if (handoff.turnItemId === undefined) navigation.goBack();
      }
    };
    if (clonedProject !== null && handoff) {
      setSubmitting(true);
      await finishHandoff(clonedProject);
      setSubmitting(false);
      return;
    }
    const resolved = resolveAddProjectPath(
      {
        rawPath: path,
        currentProjectCwd: null,
        platform: environment.platform,
      },
      mNow,
    );
    if (!resolved.ok) {
      setError(resolved.error);
      return;
    }
    setSubmitting(true);
    if (
      !handoff &&
      (await openExistingProject(
        navigation,
        environment.environmentId,
        await resolveHomePath(resolved.path),
        remoteUrl,
      ))
    ) {
      setSubmitting(false);
      return;
    }
    // The server can reuse a project whose earlier clone is still listed when the reply arrives.
    const earlierStarts = listedCloneStarts(environment.environmentId);
    const started = await runAtomCommand(
      appAtomRegistry,
      sourceControlEnvironment.startProjectClone,
      {
        environmentId: environment.environmentId,
        input: {
          projectId: ProjectId.make(randomUUID()),
          title: inferProjectTitleFromPath(resolved.path),
          createdAt: new Date().toISOString(),
          remoteUrl,
          destinationPath: resolved.path,
          ...(params.subdirectory ? { subdirectory: params.subdirectory } : {}),
        },
      },
      { reportFailure: false },
    );
    if (started._tag === "Failure") {
      setSubmitting(false);
      setError(failureMessage(started));
      return;
    }
    void suggestAppAccessForRemote(environment.environmentId, remoteUrl);
    const { projectId } = started.value;
    if (handoff) {
      const clone = await waitForProjectClone(environment.environmentId, projectId, earlierStarts);
      if (clone?.phase === "done") {
        setClonedProject(projectId);
        await finishHandoff(projectId);
      } else {
        setError(clone?.error ?? mNow(msg("Could not start the clone.")));
      }
      setSubmitting(false);
      return;
    }
    // The clone runs in the background; the draft shows its progress once the project arrives.
    const project = await waitForProject({ environmentId: environment.environmentId, projectId });
    setSubmitting(false);
    if (project === null) {
      setError(mNow(NOT_ARRIVED_MESSAGE));
      return;
    }
    openNewChatOnProject(navigation, {
      environmentId: environment.environmentId,
      projectId,
      ...(params.prompt ? { prompt: params.prompt } : {}),
    });
  };

  return (
    <SettingsPage lazy>
      {error === null ? null : (
        <Note key="error" tone="danger">
          {error}
        </Note>
      )}
      <GroupedSection key="repository">
        <View
          layout={{ gap: 2, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}
        >
          <Text
            fontSize={17}
            fontWeight="semibold"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
          >
            {params.repositoryTitle}
          </Text>
          <Text fontSize={13} color={theme.secondary} numberOfLines={2}>
            {remoteUrl}
          </Text>
        </View>
      </GroupedSection>
      {environment === null ? (
        <EmptyEnvironmentState key="empty" />
      ) : (
        <View key="form" layout={{ gap: 16 }}>
          <Field
            inputRef={inputRef}
            placeholder="~/projects/my-app"
            defaultValue={seed}
            onChange={onTextChanged}
          />
          <Button
            label={submitting ? m(msg("Starting clone…")) : m(msg("Clone project"))}
            tone="primary"
            fullWidth
            disabled={!canClone || submitting}
            onPress={() => void submit()}
          />
          {canClone ? null : <Note>{m(msg("This connection cannot clone projects."))}</Note>}
        </View>
      )}
      {environment === null ? null : (
        <FolderBrowser
          key="browser"
          environment={environment}
          path={path}
          pinnedDirectoryName={cloneDirectoryName}
          onNavigate={browseTo}
        />
      )}
    </SettingsPage>
  );
}

/** apps/mobile's AddProjectNew: a new Git repository from a name, optionally published. */
export function AddProjectNewScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<AnyStack>();
  const params = useRoute().params as AddProjectRoutes["AddProjectNew"];
  const environments = useAtomValue(addProjectEnvironmentsAtom).filter(
    (option) => option.newProjectsRoot !== null,
  );
  const [chosen, setChosen] = useState(params?.environmentId ?? null);
  const environment = resolveAddProjectEnvironment(
    sortAddProjectEnvironmentsByLabel(environments),
    chosen,
  );
  const discovery = useAtomValue(
    environment === null
      ? NO_RESULT
      : sourceControlEnvironment.discovery({ environmentId: environment.environmentId, input: {} }),
  );
  const publishTargets = getNewProjectPublishTargets(
    AsyncResult.getOrElse(discovery, () => null),
    environment?.offeredSourceControlProviders,
  );
  const [name, setName] = useState("");
  const [publishes, setPublishes] = useState(false);
  const [publishKind, setPublishKind] = useState<SourceControlProviderKind | null>(null);
  const publishTarget = getNewProjectPublishTarget(publishTargets, publishKind);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canWriteSettings = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthSettingsWriteScope,
  );
  const canChangeDirectory =
    environment !== null &&
    environment.supportsNewProjectsDirectory &&
    canWriteSettings &&
    !environment.newProjectsDirectoryManaged;
  const [editingDirectoryEnv, setEditingDirectoryEnv] = useState<EnvironmentId | null>(null);
  const [directoryDraft, setDirectoryDraft] = useState("");
  const [savingDirectory, setSavingDirectory] = useState(false);
  const savingDirectoryRef = useRef(false);
  const isEditingDirectory =
    environment !== null && editingDirectoryEnv === environment.environmentId;
  const trimmed = name.trim();
  const pathPreview =
    environment?.newProjectsRoot != null
      ? getNewProjectPathPreview(environment.newProjectsRoot, trimmed)
      : null;
  const showMachines = environments.length > 1 || (environment === null && environments.length > 0);
  // State lags a render behind, so a double tap could start a second create.
  const submittingRef = useRef(false);

  const submit = async () => {
    if (environment === null || trimmed.length === 0 || submittingRef.current) return;
    dismissKeyboard();
    submittingRef.current = true;
    setError(null);
    setSubmitting(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.createNew,
      { environmentId: environment.environmentId, input: { name: trimmed } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      submittingRef.current = false;
      setSubmitting(false);
      setError(failureMessage(result));
      return;
    }
    const { projectId, workspaceRoot, commitError } = result.value;
    if (commitError !== undefined) {
      alert(mNow(msg("Created without a first commit")), commitError);
    }
    if (publishes && publishTarget !== null) {
      void runAtomCommand(
        appAtomRegistry,
        sourceControlEnvironment.publishRepository,
        {
          environmentId: environment.environmentId,
          input: {
            cwd: workspaceRoot,
            provider: publishTarget.definition.kind,
            repository: getNewProjectRepository(publishTarget, workspaceRoot),
            visibility: "private",
          },
        },
        { reportFailure: false },
      ).then((published) => {
        if (published._tag === "Failure") {
          alert(
            mNow(
              msg`Could not create the ${{ provider: publishTarget.definition.label }} repository`,
            ),
            failureMessage(published) ?? mNow(msg("An error occurred.")),
          );
        } else {
          void suggestAppAccessForRemote(environment.environmentId, published.value.remoteUrl);
        }
      });
    }
    const project = await waitForProject({ environmentId: environment.environmentId, projectId });
    submittingRef.current = false;
    setSubmitting(false);
    if (project === null) {
      setError(mNow(NOT_ARRIVED_MESSAGE));
      return;
    }
    openNewChatOnProject(navigation, { environmentId: environment.environmentId, projectId });
  };

  const saveDirectory = async (rawDirectory: string) => {
    if (environment === null || savingDirectoryRef.current) return;
    const nextDirectory = rawDirectory.trim();
    if (
      nextDirectory.length > 0 &&
      (isRootPath(nextDirectory) || !(nextDirectory === "~" || isHostPath(nextDirectory)))
    ) {
      setError(mNow(msg("Choose a folder on this machine, not a drive root.")));
      return;
    }
    dismissKeyboard();
    savingDirectoryRef.current = true;
    setError(null);
    setSavingDirectory(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      {
        environmentId: environment.environmentId,
        input: { patch: { newProjectsDirectory: nextDirectory } },
      },
      { reportFailure: false },
    );
    savingDirectoryRef.current = false;
    setSavingDirectory(false);
    if (result._tag === "Failure") {
      setError(failureMessage(result));
      return;
    }
    setEditingDirectoryEnv(null);
  };

  const machines = showMachines ? (
    <EnvironmentChoices
      key="environments"
      environments={environments}
      selected={environment?.environmentId ?? null}
      disabled={submitting}
      onSelect={setChosen}
    />
  ) : null;

  return (
    <SettingsPage lazy>
      {error === null ? null : (
        <Note key="error" tone="danger">
          {error}
        </Note>
      )}
      {environment === null ? (
        (machines ?? <EmptyEnvironmentState key="empty" />)
      ) : (
        <>
          <View key="name" layout={{ gap: 8 }}>
            <Field placeholder={m(msg("Project name"))} defaultValue="" onChange={setName} />
            {pathPreview === null ? null : (
              <Text
                fontSize={13}
                color={theme.secondary}
                numberOfLines={2}
                layout={{ paddingLeft: 20, paddingRight: 20 }}
              >
                {trimmed.length > 0
                  ? showMachines
                    ? m(
                        msg`Creates ${{ path: pathPreview }} on ${{ environment: environment.label }}`,
                      )
                    : m(msg`Creates ${{ path: pathPreview }}`)
                  : showMachines
                    ? m(
                        msg`Goes in ${{ path: environment.newProjectsRoot }} on ${{ environment: environment.label }}`,
                      )
                    : m(msg`Goes in ${{ path: environment.newProjectsRoot }}`)}
              </Text>
            )}
          </View>
          {machines}
          {canChangeDirectory ? (
            <GroupedSection key="default-folder">
              <GroupedRow
                key="row"
                icon="folder"
                title={m(msg("Default folder"))}
                subtitle={environment.newProjectsRoot ?? ""}
                disabled={submitting || savingDirectory}
                accessory={
                  <Icon
                    name={isEditingDirectory ? "chevron.down" : "chevron.right"}
                    size={14}
                    color={theme.secondary}
                  />
                }
                onPress={() => {
                  if (isEditingDirectory) {
                    setEditingDirectoryEnv(null);
                  } else {
                    setError(null);
                    setDirectoryDraft(environment.newProjectsDirectory);
                    setEditingDirectoryEnv(environment.environmentId);
                  }
                }}
              />
              {isEditingDirectory ? (
                <View
                  key={`dir-editor:${environment.environmentId}:${environment.newProjectsDirectory}`}
                  layout={{
                    gap: 10,
                    paddingLeft: 18,
                    paddingRight: 18,
                    paddingTop: 8,
                    paddingBottom: 14,
                  }}
                >
                  <View
                    layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
                    style={{ background: theme.inputBackground, cornerRadius: 12 }}
                  >
                    <TextInput
                      defaultValue={directoryDraft}
                      placeholder={m(msg("Default"))}
                      onTextChanged={(change) => setDirectoryDraft(change.text)}
                      onBeforeTextChange={(e) =>
                        savingDirectory || submitting ? e.text : e.proposedText
                      }
                      layout={{ minHeight: 36 }}
                    />
                  </View>
                  <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                    {environment.newProjectsDirectory.length > 0 ? (
                      <Button
                        label={m(msg("Reset"))}
                        tone="secondary"
                        compact
                        disabled={savingDirectory || submitting}
                        onPress={() => void saveDirectory("")}
                      />
                    ) : null}
                    <Button
                      label={m(msg("Save"))}
                      tone="primary"
                      compact
                      disabled={savingDirectory || submitting}
                      onPress={() => void saveDirectory(directoryDraft)}
                    />
                  </View>
                </View>
              ) : null}
            </GroupedSection>
          ) : null}
          {publishTarget === null ? null : (
            <GroupedSection key="publish">
              <GroupedRow
                key="toggle"
                icon={`sourcecontrol.${publishTarget.definition.kind}`}
                title={m(
                  msg`Create private repository on ${{ provider: publishTarget.definition.label }}`,
                )}
                subtitle={
                  trimmed.length > 0 && pathPreview !== null
                    ? getNewProjectRepository(publishTarget, pathPreview)
                    : (publishTarget.owner ?? publishTarget.definition.label)
                }
                accessory={
                  <Switch
                    inRow
                    value={publishes}
                    accessibilityTitle={m(
                      msg`Create private repository on ${{ provider: publishTarget.definition.label }}`,
                    )}
                    onChange={setPublishes}
                  />
                }
                onPress={() => setPublishes((current) => !current)}
              />
              {publishes && publishTargets.length > 1
                ? publishTargets.map((target) => (
                    <GroupedRow
                      key={target.definition.kind}
                      icon={`sourcecontrol.${target.definition.kind}`}
                      title={target.definition.label}
                      disabled={submitting}
                      accessory={
                        target.definition.kind === publishTarget.definition.kind ? (
                          <Icon name="checkmark" size={17} color={theme.icon} />
                        ) : undefined
                      }
                      onPress={() => setPublishKind(target.definition.kind)}
                    />
                  ))
                : null}
            </GroupedSection>
          )}
          <Button
            key="create"
            label={submitting ? m(msg("Creating…")) : m(msg("Create project"))}
            tone="primary"
            fullWidth
            disabled={submitting || trimmed.length === 0}
            onPress={() => void submit()}
          />
          <GroupedSection key="existing">
            <GroupedRow
              icon="folder.badge.plus"
              title={m(msg("Add existing project"))}
              subtitle={m(msg("Open a folder or clone a repository"))}
              chevron
              onPress={() => {
                const routes = navigation.getState().routes;
                if (routes.at(-2)?.name === "AddProject") navigation.goBack();
                else navigation.replace("AddProject", { environmentId: environment.environmentId });
              }}
            />
          </GroupedSection>
        </>
      )}
    </SettingsPage>
  );
}
