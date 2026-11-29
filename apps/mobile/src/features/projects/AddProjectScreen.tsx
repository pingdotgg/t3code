import { errorDisplayMessage, type MarkedText } from "@t3tools/client-runtime/errors";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import * as Dialog from "../../components/ui/Dialog";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Button } from "../../components/ui/Button";
import {
  addProjectRemoteSourceLabel,
  addProjectRemoteSourcePathHint,
  addProjectRemoteSourceProvider,
  buildAddProjectRemoteSourceReadiness,
  buildProjectCreateCommand,
  canCreateProjectInEnvironment,
  findExistingAddProject,
  getCloneDirectoryPath,
  getCloneDirectoryName,
  getDefaultCloneUrl,
  getNewProjectPathPreview,
  getNewProjectPublishTarget,
  getNewProjectPublishTargets,
  getNewProjectRepository,
  githubIncompleteOwnerRepositoryMessage,
  defaultHostCloneUrl,
  normalizePastedCloneUrl,
  parseAddProjectRemoteSource,
  resolveAddProjectPath,
  sortAddProjectProviderSources,
  type OfferedSourceControlProviders,
  type AddProjectRemoteSource,
} from "@t3tools/client-runtime/operations/projects";
import {
  connectionStatusText,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import {
  ensureBrowseDirectoryPath,
  inferProjectTitleFromPath,
} from "@t3tools/client-runtime/state/projects";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  CommandId,
  type EnvironmentId,
  type EnvironmentMachineKind,
  ProjectId,
  resolveEnvironmentMachineKind,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import {
  StackActions,
  useNavigation,
  useRoute,
  type NavigationState,
  type ParamListBase,
} from "@react-navigation/native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Keyboard, Platform, Pressable, View, type ScrollViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Order from "effect/Order";
import { AsyncResult } from "effect/reactivity";
import { cn } from "../../lib/cn";
import { m } from "../../i18n/messages";
import { useProjects, useServerConfigs, waitForProject } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { SourceControlIcon } from "./SourceControlIcon";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { uuidv4 } from "../../lib/uuid";
import { useAtomCommand } from "../../state/use-atom-command";
import { suggestAppAccessForRemote } from "./suggestAppAccess";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import {
  useRemoteConnectionStatus,
  useSavedRemoteConnections,
} from "../../state/use-remote-environment-registry";
import {
  chooserDraftKey,
  isMissingBrowsePathFailure,
  resolveAddProjectEnvironment,
  isWholeHostLocationPath,
  resolveNewProjectLocation,
} from "./AddProjectScreen.logic";
import {
  FolderBrowser,
  useBrowsePathInput,
  useFolderBrowse,
  type FolderBrowserEnvironment,
} from "./FolderBrowser";
import { readNewTaskFlowState } from "../threads/new-task-flow-state";
import {
  createNewTaskDraft,
  retargetSavedNewTaskDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";

interface EnvironmentOption extends FolderBrowserEnvironment {
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly newProjectsRoot: string | null;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  readonly i18nConnectionError?: MarkedText;
  readonly connectionErrorTraceId: string | null;
  readonly ghqCloneLayout: boolean;
  readonly offeredSourceControlProviders: OfferedSourceControlProviders | undefined;
  /** Older servers drop createNew's parentPath and create in the default root instead. */
  readonly supportsNewProjectParentPath: boolean;
}

const environmentOptionOrder = Order.mapInput(
  Order.Struct({
    label: Order.String,
  }),
  (environment: EnvironmentOption) => ({ label: environment.label }),
);

function platformFromOs(os: string | null | undefined): string {
  if (os === "windows") return "Win32";
  if (os === "darwin") return "MacIntel";
  if (os === "linux") return "Linux";
  return "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error && errorDisplayMessage(error, m) !== null
    ? (errorDisplayMessage(error, m) ?? error.message)
    : m(msg("An error occurred."));
}

function stringParam(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

function sourceFromParam(value: string | string[] | undefined): AddProjectRemoteSource {
  return parseAddProjectRemoteSource(stringParam(value));
}

function SectionTitle(props: {
  readonly children: string;
  /** Beside an action, Android's accent-colored title would read as a second button. */
  readonly quiet?: boolean;
}) {
  return (
    <Text
      className={
        Platform.OS === "android"
          ? cn(
              "px-4 text-sm font-t3-medium",
              props.quiet ? "text-foreground-muted" : "text-primary-text",
            )
          : "px-1 text-2xs font-t3-bold tracking-[0.7px] uppercase text-foreground-muted"
      }
    >
      {props.children}
    </Text>
  );
}

function AddProjectShell({
  children,
  title,
  scrollRef,
}: {
  readonly children: ReactNode;
  readonly title: string;
  readonly scrollRef?: RefObject<ScrollViewInstance | null>;
}) {
  const insets = useSafeAreaInsets();

  return (
    // A collapsible wrapper lets formSheet resizing mistake the full-height view for a header and collapse the ScrollView.
    <SettingsScreen title={title}>
      <ScrollView
        ref={scrollRef}
        keyboardShouldPersistTaps="handled"
        // Dragging the list drops the keyboard, and the keyboard never covers search results.
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        automaticallyAdjustKeyboardInsets
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: Platform.OS === "android" ? 16 : 20,
          paddingTop: 16,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
          gap: Platform.OS === "android" ? 16 : 10,
        }}
      >
        {children}
      </ScrollView>
    </SettingsScreen>
  );
}

/**
 * The screen's scroll view, and a way back to its top: a folder opened from deep in a long list
 * starts at its breadcrumbs, with the screen's button in view.
 */
function useShellScroll() {
  const scrollRef = useRef<ScrollViewInstance>(null);
  const scrollToTop = () => scrollRef.current?.scrollTo({ y: 0, animated: true });
  return { scrollRef, scrollToTop };
}

function ListSection(props: { readonly children: ReactNode }) {
  return (
    <View
      className={
        Platform.OS === "android"
          ? "overflow-hidden rounded-[28px] bg-grouped-card"
          : "overflow-hidden rounded-[24px] bg-grouped-card"
      }
    >
      {props.children}
    </View>
  );
}

function EnvironmentOptionRow(
  props: Omit<Parameters<typeof ListRow>[0], "subtitle"> & {
    readonly environment: EnvironmentOption;
  },
) {
  const { environment, ...row } = props;
  const messages = useMessages();
  return (
    <ListRow
      {...row}
      subtitle={
        canCreateProjectInEnvironment(environment.connectionState)
          ? undefined
          : connectionStatusText(
              {
                phase: environment.connectionState,
                error: environment.connectionError,
                ...(environment.i18nConnectionError === undefined
                  ? {}
                  : { i18nError: environment.i18nConnectionError }),
                traceId: environment.connectionErrorTraceId,
              },
              messages,
            )
      }
    />
  );
}

function ListRow(props: {
  readonly title: string;
  readonly subtitle?: string | null;
  readonly icon: ReactNode;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly expanded?: boolean;
  readonly isFirst?: boolean;
  readonly right?: ReactNode;
  readonly onPress?: () => void;
}) {
  const disclosureState = props.expanded === undefined ? undefined : { expanded: props.expanded };
  if (Platform.OS === "android") {
    return (
      <NavigationRow
        className="bg-grouped-card"
        title={props.title}
        subtitle={props.subtitle}
        leading={props.icon}
        trailing={props.right}
        disabled={props.disabled}
        onPress={props.onPress}
        accessibilityRole={props.selected !== undefined ? "radio" : "button"}
        accessibilityState={
          props.selected !== undefined ? { checked: props.selected } : disclosureState
        }
      />
    );
  }
  return (
    <Pressable
      disabled={props.disabled}
      onPress={props.onPress}
      accessibilityState={disclosureState}
      className={cn(
        "bg-grouped-card px-3.5 py-2.5 active:opacity-70",
        !props.isFirst && "border-t border-border-subtle",
        props.disabled && "opacity-[0.45]",
      )}
    >
      <View className="flex-row items-center gap-3">
        <View
          className={
            props.selected
              ? "h-7 w-7 items-center justify-center rounded-full bg-primary"
              : "h-7 w-7 items-center justify-center"
          }
        >
          {props.icon}
        </View>
        <View className="flex-1 gap-0.5">
          <Text className="text-base leading-snug font-t3-bold">{props.title}</Text>
          {props.subtitle ? (
            <Text className="text-sm leading-snug text-foreground-muted" numberOfLines={2}>
              {props.subtitle}
            </Text>
          ) : null}
        </View>
        {"right" in props ? (
          props.right
        ) : !props.disabled ? (
          <SymbolView
            name="chevron.right"
            size={13}
            tintColorClassName="accent-chevron"
            type="monochrome"
          />
        ) : null}
      </View>
    </Pressable>
  );
}

function PrimaryActionButton(props: {
  readonly label: string;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly onPress: () => void;
}) {
  // One line: a label naming a long folder truncates instead of growing the button.
  return <Button {...props} tone="primary" fullWidth numberOfLines={1} />;
}

function useEnvironmentOptions(
  selectedEnvironmentId: EnvironmentId | null = null,
): ReadonlyArray<EnvironmentOption> {
  const serverConfigByEnvironmentId = useServerConfigs();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const { connectedEnvironments } = useRemoteConnectionStatus();

  return ((): ReadonlyArray<EnvironmentOption> => {
    const runtimeByEnvironmentId = new Map(
      connectedEnvironments.map((environment) => [environment.environmentId, environment] as const),
    );
    const options = Object.values(savedConnectionsById).map((connection) => {
      const config = serverConfigByEnvironmentId.get(connection.environmentId);
      const runtime = runtimeByEnvironmentId.get(connection.environmentId);
      return {
        environmentId: connection.environmentId,
        label: connection.environmentLabel,
        platform: platformFromOs(config?.environment.platform.os ?? null),
        machine: resolveEnvironmentMachineKind(config ?? null),
        baseDirectory: config?.settings.addProjectBaseDirectory ?? null,
        newProjectsRoot: config?.newProjectsRoot ?? null,
        connectionState: runtime?.connectionState ?? "available",
        connectionError: runtime?.connectionError ?? null,
        ...(runtime?.i18nConnectionError === undefined
          ? {}
          : { i18nConnectionError: runtime.i18nConnectionError }),
        connectionErrorTraceId: runtime?.connectionErrorTraceId ?? null,
        ghqCloneLayout: config?.settings.ghqCloneLayout === true,
        offeredSourceControlProviders: config?.settings.offeredSourceControlProviders,
        supportsCreateDirectory:
          config?.environment.capabilities.filesystemCreateDirectory === true,
        supportsNewProjectParentPath:
          config?.environment.capabilities.newProjectParentPath === true,
        supportsPlaces: config?.environment.capabilities.filesystemPlaces === true,
        supportsSearchDirectories:
          config?.environment.capabilities.filesystemSearchDirectories === true,
      };
    });
    return Arr.sort(
      options.filter(
        (environment) =>
          canCreateProjectInEnvironment(environment.connectionState) ||
          environment.environmentId === selectedEnvironmentId,
      ),
      environmentOptionOrder,
    );
  })();
}

function useSelectedEnvironment(requestedEnvironmentId: EnvironmentId | null): {
  readonly environmentOptions: ReadonlyArray<EnvironmentOption>;
  readonly selectedEnvironment: EnvironmentOption | null;
  readonly setSelectedEnvironmentId: (environmentId: EnvironmentId) => void;
} {
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState(requestedEnvironmentId);
  const [previousRequest, setPreviousRequest] = useState(requestedEnvironmentId);
  if (previousRequest !== requestedEnvironmentId) {
    setPreviousRequest(requestedEnvironmentId);
    setSelectedEnvironmentId(requestedEnvironmentId);
  }
  const environmentOptions = useEnvironmentOptions(selectedEnvironmentId);
  const selectedEnvironment =
    environmentOptions.find((environment) => environment.environmentId === selectedEnvironmentId) ??
    environmentOptions.find((environment) =>
      canCreateProjectInEnvironment(environment.connectionState),
    ) ??
    null;

  return {
    environmentOptions,
    selectedEnvironment,
    setSelectedEnvironmentId,
  };
}

function EmptyEnvironmentState() {
  const navigation = useNavigation();
  const gt = useGT();

  return (
    <View className="items-center gap-3 rounded-2xl bg-grouped-card px-5 py-8">
      <Text className="text-center text-lg font-t3-bold">{gt("Environment unavailable")}</Text>
      <Text className="text-center text-sm leading-normal text-foreground-muted">
        {gt("Start or reconnect an environment before adding a project.")}
      </Text>
      <View className="mt-1">
        <Button
          label={gt("Add environment")}
          tone="primary"
          onPress={() => navigation.dispatch(StackActions.replace("ConnectionsNew"))}
        />
      </View>
    </View>
  );
}

function SourceControlRow(props: {
  readonly source: AddProjectRemoteSource;
  readonly selectedEnvironmentId: EnvironmentId;
  readonly ready: boolean;
  readonly hint: string;
  readonly isFirst: boolean;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const messages = useMessages();
  const title =
    props.source === "url"
      ? gt("Git URL")
      : gt("{provider} repository", {
          provider: addProjectRemoteSourceLabel(props.source, messages),
        });
  const subtitle =
    props.source === "url"
      ? gt("Clone from a remote URL")
      : gt("Clone {provider} {hint}", {
          provider: addProjectRemoteSourceLabel(props.source, messages),
          hint: props.hint,
        });
  const icon =
    props.source === "url" ? (
      <SymbolView
        name="link"
        size={Platform.OS === "android" ? 24 : 17}
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    ) : (
      <SourceControlIcon
        icon={sourceControlClients.get(props.source).icon}
        size={Platform.OS === "android" ? 24 : 18}
        colorClassName="accent-icon"
      />
    );

  if (!props.ready) {
    return (
      <ListRow title={title} subtitle={props.hint} icon={icon} disabled isFirst={props.isFirst} />
    );
  }

  return (
    <ListRow
      title={title}
      subtitle={subtitle}
      icon={icon}
      isFirst={props.isFirst}
      onPress={() =>
        navigation.dispatch(
          StackActions.push("AddProjectRepository", {
            environmentId: props.selectedEnvironmentId,
            source: props.source,
          }),
        )
      }
    />
  );
}

export function AddProjectSourceScreen(props: { readonly environmentId?: string | string[] }) {
  const navigation = useNavigation();
  const { environmentOptions, selectedEnvironment, setSelectedEnvironmentId } =
    useSelectedEnvironment(stringParam(props.environmentId) as EnvironmentId | null);
  const canWriteSourceControl = useEnvironmentScope(
    selectedEnvironment?.environmentId ?? null,
    AuthSourceControlWriteScope,
  );
  const canCreateProject = useEnvironmentScope(
    selectedEnvironment?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const isConnected = canCreateProjectInEnvironment(selectedEnvironment?.connectionState);
  const canCloneProject = isConnected && canWriteSourceControl && canCreateProject;
  const discoveryState = useEnvironmentQuery(
    selectedEnvironment === null || !isConnected
      ? null
      : sourceControlEnvironment.discovery({
          environmentId: selectedEnvironment.environmentId,
          input: {},
        }),
  );
  const messages = useMessages();
  const readiness = buildAddProjectRemoteSourceReadiness(discoveryState.data, messages);
  const gt = useGT();

  return (
    <AddProjectShell title={gt("Add project")}>
      {selectedEnvironment === null ? <EmptyEnvironmentState /> : null}

      {environmentOptions.length > 1 || (selectedEnvironment !== null && !isConnected) ? (
        <>
          <SectionTitle>{gt("Environments")}</SectionTitle>
          <ListSection>
            {environmentOptions.map((environment, index) => (
              <EnvironmentOptionRow
                key={environment.environmentId}
                environment={environment}
                title={environment.label}
                icon={
                  <EnvironmentMachineSymbol
                    kind={environment.machine}
                    size={Platform.OS === "android" ? 24 : 17}
                    tintColorClassName="accent-icon"
                  />
                }
                selected={environment.environmentId === selectedEnvironment?.environmentId}
                disabled={!canCreateProjectInEnvironment(environment.connectionState)}
                isFirst={index === 0}
                right={
                  environment.environmentId === selectedEnvironment?.environmentId ? (
                    <SymbolView
                      name="checkmark"
                      size={Platform.OS === "android" ? 20 : 14}
                      tintColorClassName="accent-icon"
                      type="monochrome"
                    />
                  ) : null
                }
                onPress={() => setSelectedEnvironmentId(environment.environmentId)}
              />
            ))}
          </ListSection>
        </>
      ) : null}

      {selectedEnvironment ? (
        <>
          <ListSection>
            {selectedEnvironment.newProjectsRoot !== null ? (
              <ListRow
                title={gt("New project")}
                subtitle={gt("Start a new Git repository from a name")}
                disabled={!isConnected}
                icon={
                  <SymbolView
                    name="plus"
                    size={Platform.OS === "android" ? 24 : 17}
                    tintColorClassName="accent-icon"
                    type="monochrome"
                  />
                }
                isFirst
                onPress={() =>
                  navigation.dispatch(
                    StackActions.push("AddProjectNew", {
                      environmentId: selectedEnvironment.environmentId,
                    }),
                  )
                }
              />
            ) : null}
            <ListRow
              title={gt("Local folder")}
              subtitle={
                canCreateProject
                  ? gt("Browse a folder on disk")
                  : gt("This connection cannot add projects.")
              }
              icon={
                <SymbolView
                  name="folder.badge.plus"
                  size={Platform.OS === "android" ? 24 : 17}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                />
              }
              isFirst={selectedEnvironment.newProjectsRoot === null}
              disabled={!isConnected || !canCreateProject}
              onPress={() =>
                navigation.dispatch(
                  StackActions.push("AddProjectLocal", {
                    environmentId: selectedEnvironment.environmentId,
                  }),
                )
              }
            />
            {(
              [
                "url",
                ...sortAddProjectProviderSources(
                  readiness,
                  selectedEnvironment.offeredSourceControlProviders,
                ),
              ] as AddProjectRemoteSource[]
            ).map((candidate) => (
              <SourceControlRow
                key={candidate}
                source={candidate}
                selectedEnvironmentId={selectedEnvironment.environmentId}
                ready={canCloneProject && readiness(candidate).ready}
                hint={
                  !canCloneProject
                    ? gt("This connection cannot clone projects.")
                    : readiness(candidate).ready
                      ? addProjectRemoteSourcePathHint(candidate, messages)
                      : (readiness(candidate).hint ?? "")
                }
                isFirst={false}
              />
            ))}
          </ListSection>
          {discoveryState.isPending ? (
            <AppActivityIndicator colorClassName="accent-icon-muted" />
          ) : null}
        </>
      ) : null}
    </AddProjectShell>
  );
}

function getActiveRoute(navigation: {
  getState: () => NavigationState<ParamListBase> | undefined;
}) {
  const state = navigation.getState();
  return state?.routes[state.index];
}

function isActiveRoute(
  navigation: Parameters<typeof getActiveRoute>[0],
  originRoute: ReturnType<typeof getActiveRoute>,
): boolean {
  const activeRoute = getActiveRoute(navigation);
  // A warm link can change the task without replacing its native route key.
  return (
    originRoute !== undefined &&
    activeRoute?.key === originRoute.key &&
    activeRoute.name === originRoute.name &&
    activeRoute.params === originRoute.params
  );
}

function useOpenNewTaskDraft() {
  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const selectDetail = useSelectWorkspaceDetail();
  return async (
    params: {
      environmentId: EnvironmentId;
      projectId: ProjectId;
      title: string;
      cloning?: "1";
      draftId?: string;
    },
    originRoute: NavigationState<ParamListBase>["routes"][number] | undefined,
  ) => {
    if (!isActiveRoute(navigation, originRoute)) return;
    const chooserDraft =
      params.draftId === undefined
        ? chooserDraftKey(
            navigation.getState()?.routes ?? [],
            (flowKey) => readNewTaskFlowState(flowKey).draftKey,
          )
        : null;
    const carried =
      chooserDraft !== null &&
      (await retargetSavedNewTaskDraft(chooserDraft, {
        environmentId: params.environmentId,
        projectId: params.projectId,
      }).catch(() => false));
    if (!isActiveRoute(navigation, originRoute)) return;
    selectDetail({
      name: "Thread",
      params: { draft: carried ? { ...params, draftId: chooserDraft } : params },
    });
  };
}

async function draftWithPrompt(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  prompt: string,
): Promise<string> {
  await waitForComposerDraftsLoaded();
  const draftId = createNewTaskDraft({ environmentId, projectId });
  setComposerDraftText(draftId, prompt);
  return draftId;
}

function useOpenExistingProject(environment: EnvironmentOption | null) {
  const openNewTaskDraft = useOpenNewTaskDraft();
  const updateProject = useAtomCommand(projectEnvironment.update, {
    label: "project unarchive",
  });
  const projects = useProjects();

  return async (
    path: string,
    originRoute: ReturnType<typeof getActiveRoute>,
    clone?: { readonly remoteUrl: string; readonly prompt: string | null },
  ): Promise<boolean> => {
    if (!environment) return false;
    const existing = findExistingAddProject({
      projects,
      environmentId: environment.environmentId,
      path,
    });
    if (!existing) return false;
    // A folder holding another repository is not this clone; let the clone report it occupied.
    if (
      clone &&
      existing.repositoryIdentity?.canonicalKey !==
        sourceControlClients.repositoryKeyFromRemote(clone.remoteUrl)
    ) {
      return false;
    }
    const prompt = clone?.prompt;
    // Adding an archived project's folder again brings the project back.
    const unarchived =
      existing.archivedAt == null ||
      (
        await updateProject({
          environmentId: existing.environmentId,
          input: { projectId: existing.id, archived: false },
        })
      )._tag === "Success";
    Dialog.alert(
      m(msg("Project already exists")),
      unarchived
        ? existing.title
        : m(msg("{title} is still archived. Try again later.", { title: existing.title })),
    );
    void openNewTaskDraft(
      {
        environmentId: existing.environmentId,
        projectId: existing.id,
        title: existing.title,
        ...(prompt
          ? await draftWithPrompt(existing.environmentId, existing.id, prompt).then(
              (draftId) => ({ draftId }),
              () => ({}),
            )
          : {}),
      },
      originRoute,
    );
    return true;
  };
}

function useCreateProject(environment: EnvironmentOption | null) {
  const openNewTaskDraft = useOpenNewTaskDraft();
  const navigation = useNavigation();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const openExistingProject = useOpenExistingProject(environment);

  return async (
    workspaceRoot: string,
    originRoute = getActiveRoute(navigation),
    lookupPath = workspaceRoot,
  ) => {
    if (
      !environment ||
      !canCreateProjectInEnvironment(environment.connectionState) ||
      !readEnvironmentScope(environment.environmentId, AuthOrchestrationOperateScope)
    ) {
      Dialog.alert(
        m(msg("Project not added")),
        m(
          msg(
            "This connection cannot add projects right now. Any existing files remain at {path}.",
            { path: workspaceRoot },
          ),
        ),
      );
      return;
    }

    if (await openExistingProject(lookupPath, originRoute)) {
      return;
    }

    const projectId = ProjectId.make(uuidv4());
    const command = buildProjectCreateCommand({
      commandId: CommandId.make(uuidv4()),
      projectId,
      workspaceRoot,
    });
    const result = await createProject({
      environmentId: environment.environmentId,
      input: command,
    });
    if (AsyncResult.isFailure(result)) {
      return result;
    }
    // A successful command can precede its project in the client store. The
    // draft treats a missing project as a reason to return to the chooser.
    const project = await waitForProject(
      { environmentId: environment.environmentId, projectId },
      15_000,
    );
    if (project === null) {
      Dialog.alert(
        m(msg("Project added")),
        m(
          msg(
            "The project was created but has not reached this device yet. It will appear in the project list once the connection catches up.",
          ),
        ),
      );
      return result;
    }
    void openNewTaskDraft(
      {
        environmentId: environment.environmentId,
        projectId,
        title: inferProjectTitleFromPath(workspaceRoot),
      },
      originRoute,
    );
    return result;
  };
}

function useEnvironmentFromParam(
  environmentIdParam: string | string[] | undefined,
): EnvironmentOption | null {
  const environmentOptions = useEnvironmentOptions();
  const environmentId = stringParam(environmentIdParam) as EnvironmentId | null;
  return resolveAddProjectEnvironment(environmentOptions, environmentId);
}

export function AddProjectRepositoryScreen(props: {
  readonly environmentId?: string | string[];
  readonly source?: string | string[];
}) {
  const lookupRepositoryQuery = useAtomQueryRunner(sourceControlEnvironment.repository, {
    reportFailure: false,
  });
  const navigation = useNavigation();
  const originRoute = useRoute();
  const environment = useEnvironmentFromParam(props.environmentId);
  const source = sourceFromParam(props.source);
  const [repositoryInput, setRepositoryInput] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingLookup = useRef<AbortController | null>(null);
  const gt = useGT();
  const messages = useMessages();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the repository lookup when its screen unmounts
  useEffect(() => () => pendingLookup.current?.abort(), []);

  const changeRepositoryInput = (nextInput: string) => {
    setRepositoryInput(nextInput);
    if (nextInput === repositoryInput) return;
    pendingLookup.current?.abort();
    pendingLookup.current = null;
    setIsSubmitting(false);
  };

  const lookupRepository = async () => {
    if (!environment || repositoryInput.trim().length === 0 || pendingLookup.current) return;
    if (!isActiveRoute(navigation, originRoute)) return;
    const incompleteOwnerMessage = githubIncompleteOwnerRepositoryMessage(
      source,
      repositoryInput,
      m,
    );
    if (incompleteOwnerMessage) {
      setError(incompleteOwnerMessage);
      return;
    }
    setError(null);
    setIsSubmitting(true);
    const provider = addProjectRemoteSourceProvider(source);
    if (!provider) {
      const remoteUrl = normalizePastedCloneUrl(repositoryInput);
      navigation.dispatch(
        StackActions.push("AddProjectDestination", {
          environmentId: environment.environmentId,
          source,
          remoteUrl,
          repositoryTitle: remoteUrl,
          repositoryName: getCloneDirectoryName(remoteUrl),
        }),
      );
      setIsSubmitting(false);
      return;
    }

    const lookup = new AbortController();
    pendingLookup.current = lookup;
    const result = await lookupRepositoryQuery(
      {
        environmentId: environment.environmentId,
        input: {
          provider,
          repository: repositoryInput.trim(),
        },
      },
      { signal: lookup.signal },
    );
    if (lookup.signal.aborted) return;
    pendingLookup.current = null;
    setIsSubmitting(false);
    if (!isActiveRoute(navigation, originRoute)) return;
    if (AsyncResult.isFailure(result)) {
      setError(errorMessage(Cause.squash(result.cause)));
    } else {
      const repository = result.value;
      navigation.dispatch(
        StackActions.push("AddProjectDestination", {
          environmentId: environment.environmentId,
          source,
          remoteUrl: getDefaultCloneUrl(repository),
          repositoryTitle: repository.nameWithOwner,
          repositoryName: getCloneDirectoryName(repository.nameWithOwner),
        }),
      );
    }
  };

  return (
    <AddProjectShell
      title={source === "url" ? gt("Git URL") : addProjectRemoteSourceLabel(source, messages)}
    >
      {error ? <ErrorBanner message={error} /> : null}
      {environment ? (
        <>
          <TextInput
            className="h-12 min-h-12 rounded-[24px] px-4 py-0 text-base leading-snug"
            value={repositoryInput}
            onChangeText={changeRepositoryInput}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={
              source === "url"
                ? (defaultHostCloneUrl("org/repo") ?? "https://example.com/org/repo.git")
                : addProjectRemoteSourcePathHint(source, messages)
            }
            returnKeyType="next"
            onSubmitEditing={() => void lookupRepository()}
          />
          <PrimaryActionButton
            label={source === "url" ? gt("Continue") : gt("Lookup repository")}
            disabled={isSubmitting || repositoryInput.trim().length === 0}
            onPress={() => void lookupRepository()}
            loading={isSubmitting}
          />
        </>
      ) : (
        <EmptyEnvironmentState />
      )}
    </AddProjectShell>
  );
}

export function AddProjectNewScreen(props: { readonly environmentId?: string | string[] }) {
  const shellScroll = useShellScroll();
  const openNewTaskDraft = useOpenNewTaskDraft();
  const navigation = useNavigation();
  const environmentOptions = useEnvironmentOptions().filter(
    (option) => option.newProjectsRoot !== null,
  );
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState(
    () => stringParam(props.environmentId) as EnvironmentId | null,
  );
  const environment = resolveAddProjectEnvironment(environmentOptions, selectedEnvironmentId);
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const checkPublishedAppAccess = useAtomCommand(sourceControlEnvironment.checkAppAccess, {
    reportFailure: false,
    reportDefect: false,
  });
  const publishRepository = useAtomCommand(sourceControlEnvironment.publishRepository, {
    reportFailure: false,
  });
  const discoveryState = useEnvironmentQuery(
    environment === null
      ? null
      : sourceControlEnvironment.discovery({
          environmentId: environment.environmentId,
          input: {},
        }),
  );
  const publishTargets = getNewProjectPublishTargets(
    discoveryState.data,
    environment?.offeredSourceControlProviders,
  );
  const {
    isBrowseNavigating,
    navigateToBrowsePath,
    pathInput,
    setPathInput,
    resetPathInput,
    readBrowseInteractionGeneration,
  } = useBrowsePathInput(environment, {
    defaultDirectoryPath:
      environment?.newProjectsRoot == null
        ? null
        : ensureBrowseDirectoryPath(environment.newProjectsRoot),
  });
  const [locationOpen, setLocationOpen] = useState(false);
  const supportsParentPath = environment?.supportsNewProjectParentPath === true;
  const browse = useFolderBrowse(environment, pathInput, {
    lists: locationOpen && supportsParentPath,
  });
  // A parent outside the default root is created through the host's filesystem scopes.
  const canChooseLocation =
    supportsParentPath && browse.fileAccess.canReadFiles && browse.canWriteFiles;
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [name, setName] = useState("");
  const [publishes, setPublishes] = useState(false);
  const [publishKind, setPublishKind] = useState<SourceControlProviderKind | null>(null);
  const publishTarget = getNewProjectPublishTarget(publishTargets, publishKind);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedName = name.trim();
  const gt = useGT();
  const messages = useMessages();
  const location =
    environment?.newProjectsRoot != null
      ? resolveNewProjectLocation({
          defaultRoot: environment.newProjectsRoot,
          browsedPath: canChooseLocation ? pathInput : null,
        })
      : null;
  const customParentPath = location?.customParentPath ?? null;
  const resolvedCustomLocation =
    environment !== null && customParentPath !== null
      ? resolveAddProjectPath(
          { rawPath: pathInput, currentProjectCwd: null, platform: environment.platform },
          messages,
        )
      : null;
  const customLocationError =
    resolvedCustomLocation === null
      ? null
      : !resolvedCustomLocation.ok
        ? resolvedCustomLocation.error
        : isWholeHostLocationPath(pathInput)
          ? null
          : gt("Enter an absolute folder path.");
  // Only the default root is made with its first project; a chosen parent must already exist.
  // Collapsed, nothing is listed, so the host's own error reports a missing parent.
  const customLocationMissing =
    locationOpen &&
    customParentPath !== null &&
    customLocationError === null &&
    (browse.willCreateFolder || isMissingBrowsePathFailure(browse.browseState.failure));
  const blocksCustomLocation = customLocationError !== null || customLocationMissing;
  const pathPreview =
    location !== null ? getNewProjectPathPreview(location.parentPath, trimmedName) : null;

  const showMachines =
    environmentOptions.length > 1 || (environment === null && environmentOptions.length > 0);
  const machineRows = showMachines ? (
    <ListSection>
      {environmentOptions.map((option, index) => {
        const selected = option.environmentId === environment?.environmentId;
        return (
          <ListRow
            key={option.environmentId}
            title={option.label}
            icon={
              <EnvironmentMachineSymbol
                kind={option.machine}
                size={Platform.OS === "android" ? 24 : 17}
                tintColorClassName="accent-icon"
              />
            }
            selected={selected}
            disabled={isSubmitting}
            isFirst={index === 0}
            right={
              selected ? (
                <SymbolView
                  name="checkmark"
                  size={Platform.OS === "android" ? 20 : 14}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                />
              ) : null
            }
            onPress={() => setSelectedEnvironmentId(option.environmentId)}
          />
        );
      })}
    </ListSection>
  ) : null;

  // State lags a render behind, so a double tap could start a second create.
  const submittingRef = useRef(false);
  const submit = async () => {
    if (
      !environment ||
      trimmedName.length === 0 ||
      isBrowseNavigating ||
      isCreatingFolder ||
      blocksCustomLocation ||
      submittingRef.current
    ) {
      return;
    }
    const originRoute = getActiveRoute(navigation);
    submittingRef.current = true;
    setError(null);
    setIsSubmitting(true);
    const result = await createNew({
      environmentId: environment.environmentId,
      input: {
        name: trimmedName,
        ...(customParentPath !== null ? { parentPath: customParentPath } : {}),
      },
    });
    if (AsyncResult.isFailure(result)) {
      submittingRef.current = false;
      setIsSubmitting(false);
      setError(errorMessage(Cause.squash(result.cause)));
      return;
    }
    const { projectId, workspaceRoot, commitError } = result.value;
    if (commitError !== undefined) {
      Dialog.alert(m(msg("Created without a first commit")), commitError);
    }
    if (publishes && publishTarget !== null) {
      void publishRepository({
        environmentId: environment.environmentId,
        input: {
          cwd: workspaceRoot,
          provider: publishTarget.definition.kind,
          repository: getNewProjectRepository(publishTarget, workspaceRoot),
          visibility: "private",
        },
      }).then((publishResult) => {
        if (AsyncResult.isFailure(publishResult)) {
          Dialog.alert(
            m(
              msg("Could not create the {provider} repository", {
                provider: publishTarget.definition.label,
              }),
            ),
            errorMessage(Cause.squash(publishResult.cause)),
          );
        } else {
          void suggestAppAccessForRemote(
            checkPublishedAppAccess,
            environment.environmentId,
            publishResult.value.remoteUrl,
          );
        }
      });
    }
    // The draft screen resolves its project from the client store, so it
    // must not open before the create event has arrived.
    const project = await waitForProject(
      { environmentId: environment.environmentId, projectId },
      15_000,
    );
    submittingRef.current = false;
    setIsSubmitting(false);
    if (project === null) {
      setName("");
      setError(
        m(
          msg(
            "The project was created but has not reached this device yet. It will appear in the project list once the connection catches up.",
          ),
        ),
      );
      return;
    }
    void openNewTaskDraft(
      {
        environmentId: environment.environmentId,
        projectId,
        title: trimmedName,
      },
      originRoute,
    );
  };

  return (
    <AddProjectShell title={gt("New project")} scrollRef={shellScroll.scrollRef}>
      {error ? <ErrorBanner message={error} /> : null}
      {environment ? (
        <>
          <TextInput
            className="h-12 min-h-12 rounded-[24px] px-4 py-0 text-base leading-snug"
            value={name}
            onChangeText={setName}
            autoCorrect={false}
            autoFocus
            placeholder={gt("Project name")}
            returnKeyType="done"
            onSubmitEditing={() => void submit()}
          />
          {location !== null && pathPreview !== null ? (
            <Text className="px-1 text-sm leading-snug text-foreground-muted" numberOfLines={2}>
              {trimmedName.length > 0
                ? showMachines
                  ? gt("Creates {path} on {environment}", {
                      path: pathPreview,
                      environment: environment.label,
                    })
                  : gt("Creates {path}", { path: pathPreview })
                : showMachines
                  ? gt("Goes in {path} on {environment}", {
                      path: location.parentPath,
                      environment: environment.label,
                    })
                  : gt("Goes in {path}", { path: location.parentPath })}
            </Text>
          ) : null}
          {machineRows}
          {location !== null && canChooseLocation ? (
            <>
              <ListSection>
                <ListRow
                  title={gt("Location")}
                  subtitle={location.parentPath}
                  icon={
                    <SymbolView
                      name="folder"
                      size={Platform.OS === "android" ? 24 : 17}
                      tintColorClassName="accent-icon"
                      type="monochrome"
                    />
                  }
                  expanded={locationOpen}
                  disabled={isSubmitting}
                  isFirst
                  right={
                    <SymbolView
                      name={locationOpen ? "chevron.up" : "chevron.down"}
                      size={Platform.OS === "android" ? 20 : 13}
                      tintColorClassName="accent-chevron"
                      type="monochrome"
                    />
                  }
                  onPress={() => {
                    Keyboard.dismiss();
                    setLocationOpen((open) => !open);
                  }}
                />
                {locationOpen && location.customParentPath !== null ? (
                  <ListRow
                    title={gt("Reset to default")}
                    subtitle={environment.newProjectsRoot}
                    icon={
                      <SymbolView
                        name="arrow.uturn.backward"
                        size={Platform.OS === "android" ? 24 : 17}
                        tintColorClassName="accent-icon-muted"
                        type="monochrome"
                      />
                    }
                    disabled={isSubmitting}
                    right={null}
                    onPress={resetPathInput}
                  />
                ) : null}
              </ListSection>
              {customLocationError !== null ? <ErrorBanner message={customLocationError} /> : null}
            </>
          ) : null}
          {publishTarget !== null ? (
            <ListSection>
              <ListRow
                title={gt("Create private repository on {provider}", {
                  provider: publishTarget.definition.label,
                })}
                subtitle={
                  trimmedName.length > 0 && pathPreview !== null
                    ? getNewProjectRepository(publishTarget, pathPreview)
                    : publishTarget.owner
                }
                icon={
                  <SourceControlIcon
                    icon={publishTarget.definition.icon}
                    size={Platform.OS === "android" ? 24 : 18}
                    colorClassName="accent-icon"
                  />
                }
                isFirst
                right={
                  <ThemedSwitch
                    accessibilityLabel={gt("Create private repository on {provider}", {
                      provider: publishTarget.definition.label,
                    })}
                    value={publishes}
                    onValueChange={setPublishes}
                  />
                }
                onPress={() => setPublishes((current) => !current)}
              />
              {publishes && publishTargets.length > 1
                ? publishTargets.map((target) => {
                    const selected = target.definition.kind === publishTarget.definition.kind;
                    return (
                      <ListRow
                        key={target.definition.kind}
                        title={target.definition.label}
                        icon={
                          <SourceControlIcon
                            icon={target.definition.icon}
                            size={Platform.OS === "android" ? 24 : 17}
                            colorClassName="accent-icon"
                          />
                        }
                        selected={selected}
                        disabled={isSubmitting}
                        right={
                          selected ? (
                            <SymbolView
                              name="checkmark"
                              size={Platform.OS === "android" ? 20 : 14}
                              tintColorClassName="accent-icon"
                              type="monochrome"
                            />
                          ) : null
                        }
                        onPress={() => setPublishKind(target.definition.kind)}
                      />
                    );
                  })
                : null}
            </ListSection>
          ) : null}
          {/* Above the browser, as on Local folder and Clone destination: a long folder list
              never pushes the action out of reach. */}
          <PrimaryActionButton
            label={gt("Create project")}
            disabled={
              isSubmitting ||
              isBrowseNavigating ||
              isCreatingFolder ||
              blocksCustomLocation ||
              trimmedName.length === 0
            }
            onPress={() => void submit()}
            loading={isSubmitting}
          />
          {location !== null && canChooseLocation && locationOpen ? (
            <FolderBrowser
              environment={environment}
              browse={browse}
              pathField={{
                value: pathInput,
                onChangeText: setPathInput,
                placeholder: "~/projects",
              }}
              revealsPathField={customLocationError !== null}
              navigateToBrowsePath={navigateToBrowsePath}
              readBrowseInteractionGeneration={readBrowseInteractionGeneration}
              isBrowseNavigating={isBrowseNavigating}
              onCreatingFolderChange={setIsCreatingFolder}
              onFolderNavigated={shellScroll.scrollToTop}
              missingFolderHint={
                customLocationMissing
                  ? gt("This folder does not exist yet. Create it with New folder first.")
                  : location.customParentPath === null &&
                      isMissingBrowsePathFailure(browse.browseState.failure)
                    ? gt("This folder does not exist yet. Creating the project creates it.")
                    : null
              }
            />
          ) : null}
          <ListSection>
            <ListRow
              title={gt("Add existing project")}
              subtitle={gt("Open a folder or clone a repository")}
              icon={
                <SymbolView
                  name="folder.badge.plus"
                  size={Platform.OS === "android" ? 24 : 17}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                />
              }
              isFirst
              onPress={() =>
                navigation.canGoBack()
                  ? navigation.goBack()
                  : navigation.dispatch(StackActions.replace("AddProject"))
              }
            />
          </ListSection>
        </>
      ) : environmentOptions.length > 0 ? (
        machineRows
      ) : (
        <EmptyEnvironmentState />
      )}
    </AddProjectShell>
  );
}

export function AddProjectLocalFolderScreen(props: { readonly environmentId?: string | string[] }) {
  const shellScroll = useShellScroll();
  const environment = useEnvironmentFromParam(props.environmentId);
  const canCreateProject = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const navigation = useNavigation();
  const createProject = useCreateProject(environment);
  const {
    isBrowseNavigating,
    navigateToBrowsePath,
    pathInput,
    setPathInput,
    readBrowseInteractionGeneration,
    resolveHomePath,
  } = useBrowsePathInput(environment);
  const browse = useFolderBrowse(environment, pathInput);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gt = useGT();

  const submitPath = async () => {
    if (!environment || isBrowseNavigating || isCreatingFolder || isSubmitting) return;
    setError(null);
    const resolved = resolveAddProjectPath(
      {
        rawPath: pathInput,
        currentProjectCwd: null,
        platform: environment.platform,
      },
      m,
    );
    if (!resolved.ok) {
      setError(resolved.error);
      return;
    }

    setIsSubmitting(true);
    const originRoute = getActiveRoute(navigation);
    const lookupPath = resolved.path.startsWith("~")
      ? await resolveHomePath(resolved.path)
      : resolved.path;
    const result = await createProject(resolved.path, originRoute, lookupPath);
    if (result && AsyncResult.isFailure(result)) {
      setError(errorMessage(Cause.squash(result.cause)));
    }
    setIsSubmitting(false);
  };

  return (
    <AddProjectShell title={gt("Local folder")} scrollRef={shellScroll.scrollRef}>
      {error ? <ErrorBanner message={error} /> : null}
      {environment ? (
        <>
          {!canCreateProject ? (
            <ErrorBanner message={gt("This connection cannot add projects.")} />
          ) : null}
          <PrimaryActionButton
            label={
              browse.willCreateFolder
                ? gt("Create & add project")
                : // With the path tucked away, the button names the folder it adds.
                  browse.finderMode && browse.folderName !== null
                  ? gt("Add “{folder}”", { folder: browse.folderName })
                  : gt("Add project")
            }
            disabled={!canCreateProject || isBrowseNavigating || isCreatingFolder || isSubmitting}
            onPress={submitPath}
            loading={isSubmitting}
          />
          <FolderBrowser
            environment={environment}
            browse={browse}
            pathField={{ value: pathInput, onChangeText: setPathInput, onSubmit: submitPath }}
            revealsPathField={error !== null}
            navigateToBrowsePath={navigateToBrowsePath}
            readBrowseInteractionGeneration={readBrowseInteractionGeneration}
            isBrowseNavigating={isBrowseNavigating}
            onCreatingFolderChange={setIsCreatingFolder}
            onFolderNavigated={shellScroll.scrollToTop}
            missingFolderHint={
              browse.willCreateFolder
                ? gt("This folder does not exist yet. Adding the project creates it.")
                : null
            }
          />
        </>
      ) : (
        <EmptyEnvironmentState />
      )}
    </AddProjectShell>
  );
}

export function AddProjectDestinationScreen(props: {
  readonly environmentId?: string | string[];
  readonly remoteUrl?: string | string[];
  readonly repositoryTitle?: string | string[];
  readonly repositoryName?: string | string[];
  readonly prompt?: string | string[];
}) {
  const shellScroll = useShellScroll();
  const openNewTaskDraft = useOpenNewTaskDraft();
  const startProjectClone = useAtomCommand(sourceControlEnvironment.startProjectClone, {
    reportFailure: false,
  });
  const checkAppAccess = useAtomCommand(sourceControlEnvironment.checkAppAccess, {
    reportFailure: false,
    reportDefect: false,
  });
  const navigation = useNavigation();
  const environment = useEnvironmentFromParam(props.environmentId);
  const canWriteSourceControl = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthSourceControlWriteScope,
  );
  const canCreateProject = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const canCloneProject = canWriteSourceControl && canCreateProject;
  const remoteUrl = stringParam(props.remoteUrl);
  const repositoryTitle = stringParam(props.repositoryTitle);
  const prompt = stringParam(props.prompt);
  const repositoryName = stringParam(props.repositoryName)?.trim() ?? "";
  const ghqDirectoryPath =
    remoteUrl && environment?.ghqCloneLayout
      ? getCloneDirectoryPath(remoteUrl, true, repositoryName)
      : null;
  const cloneDirectoryName = ghqDirectoryPath?.split("/").at(-1) ?? repositoryName;
  const {
    isBrowseNavigating,
    navigateToBrowsePath,
    pathInput,
    setPathInput,
    readBrowseInteractionGeneration,
    resolveHomePath,
  } = useBrowsePathInput(environment, {
    pinnedDirectoryName: cloneDirectoryName,
    cloneDirectoryPath: ghqDirectoryPath ?? repositoryName,
  });
  const browse = useFolderBrowse(environment, pathInput, {
    pinnedDirectoryName: cloneDirectoryName,
  });
  const openExistingProject = useOpenExistingProject(environment);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gt = useGT();

  const submitPath = async () => {
    if (
      !environment ||
      !readEnvironmentScope(environment.environmentId, AuthSourceControlWriteScope) ||
      !readEnvironmentScope(environment.environmentId, AuthOrchestrationOperateScope) ||
      !remoteUrl ||
      isBrowseNavigating ||
      isCreatingFolder ||
      isSubmitting
    ) {
      return;
    }
    setError(null);
    const resolved = resolveAddProjectPath(
      {
        rawPath: pathInput,
        currentProjectCwd: null,
        platform: environment.platform,
      },
      m,
    );
    if (!resolved.ok) {
      setError(resolved.error);
      return;
    }

    const originRoute = getActiveRoute(navigation);
    setIsSubmitting(true);
    if (
      await openExistingProject(await resolveHomePath(resolved.path), originRoute, {
        remoteUrl,
        prompt: prompt ?? null,
      })
    ) {
      setIsSubmitting(false);
      return;
    }
    const title = inferProjectTitleFromPath(resolved.path);
    const startResult = await startProjectClone({
      environmentId: environment.environmentId,
      input: {
        projectId: ProjectId.make(uuidv4()),
        title,
        createdAt: new Date().toISOString(),
        remoteUrl,
        destinationPath: resolved.path,
      },
    });
    if (AsyncResult.isFailure(startResult)) {
      setError(errorMessage(Cause.squash(startResult.cause)));
    } else {
      void suggestAppAccessForRemote(checkAppAccess, environment.environmentId, remoteUrl);
      const { projectId } = startResult.value;
      // Wait for the create event; the client store otherwise falls back to the project picker and loses clone controls.
      const project = await waitForProject(
        { environmentId: environment.environmentId, projectId },
        15_000,
      );
      if (project === null) {
        setError(
          m(
            msg(
              "The project was created but has not reached this device yet. It will appear in the project list once the connection catches up.",
            ),
          ),
        );
      } else {
        void openNewTaskDraft(
          {
            environmentId: environment.environmentId,
            projectId,
            title,
            cloning: "1",
            ...(prompt
              ? await draftWithPrompt(environment.environmentId, projectId, prompt).then(
                  (draftId) => ({ draftId }),
                  () => ({}),
                )
              : {}),
          },
          originRoute,
        );
      }
    }
    setIsSubmitting(false);
  };

  return (
    <AddProjectShell title={gt("Clone destination")} scrollRef={shellScroll.scrollRef}>
      {error ? <ErrorBanner message={error} /> : null}
      {repositoryTitle ? (
        <View className="rounded-[24px] bg-grouped-card px-4 py-3">
          <Text className="text-base font-t3-bold">{repositoryTitle}</Text>
          <Text className="mt-0.5 text-xs text-foreground-muted" numberOfLines={2}>
            {remoteUrl}
          </Text>
        </View>
      ) : null}
      {environment ? (
        <>
          <PrimaryActionButton
            label={gt("Clone project")}
            disabled={
              !canCloneProject ||
              isBrowseNavigating ||
              isCreatingFolder ||
              isSubmitting ||
              !remoteUrl
            }
            onPress={submitPath}
            loading={isSubmitting}
          />
          {!canCloneProject ? (
            <Text className="text-sm text-foreground-muted">
              {gt("This connection cannot clone projects.")}
            </Text>
          ) : browse.finderMode ? (
            // The browser shows the parent; the repository's own folder is only named here.
            <Text
              className="px-1 text-sm leading-snug text-foreground-muted"
              numberOfLines={1}
              ellipsizeMode="middle"
            >
              {gt("Clones into {path}", { path: pathInput })}
            </Text>
          ) : null}
          <FolderBrowser
            environment={environment}
            browse={browse}
            pathField={{ value: pathInput, onChangeText: setPathInput, onSubmit: submitPath }}
            revealsPathField={error !== null}
            navigateToBrowsePath={navigateToBrowsePath}
            readBrowseInteractionGeneration={readBrowseInteractionGeneration}
            isBrowseNavigating={isBrowseNavigating}
            onCreatingFolderChange={setIsCreatingFolder}
            onFolderNavigated={shellScroll.scrollToTop}
            missingFolderHint={
              remoteUrl && isMissingBrowsePathFailure(browse.browseState.failure)
                ? gt("This folder does not exist yet. Cloning creates it.")
                : null
            }
          />
        </>
      ) : (
        <EmptyEnvironmentState />
      )}
    </AddProjectShell>
  );
}
