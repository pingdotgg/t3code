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
  getAddProjectInitialQuery,
  getCloneDestinationBrowsePath,
  getCloneDestinationPath,
  getCloneDirectoryPath,
  getCloneDirectoryName,
  getDefaultCloneUrl,
  getNewProjectPathPreview,
  getNewProjectPublishTarget,
  getNewProjectPublishTargets,
  getNewProjectRepository,
  githubIncompleteOwnerRepositoryMessage,
  isMissingCloneParentBrowseFailure,
  defaultHostCloneUrl,
  normalizePastedCloneUrl,
  parseAddProjectRemoteSource,
  resolveAddProjectEnvironment,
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
  canPreloadBrowsePath,
  createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  resolveFilesystemReadAccess,
} from "@t3tools/client-runtime/state/filesystem";
import {
  appendBrowsePathSegment,
  inferProjectTitleFromPath,
  isExplicitRelativeProjectPath,
  isWindowsPlatform,
} from "@t3tools/client-runtime/state/projects";
import { isHostPath, isRootPath, resolvePastedPath } from "@t3tools/shared/path";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthFilesystemReadScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  ProjectId,
  type EnvironmentId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  StackActions,
  useNavigation,
  useRoute,
  type NavigationState,
  type ParamListBase,
} from "@react-navigation/native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { type M, msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Order from "effect/Order";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { cn } from "../../lib/cn";
import { useProjects, useServerConfigs, waitForProject } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { waitForHandoffClone } from "../../state/projectClones";
import { threadHandoffEnvironment } from "../../state/threadHandoff";
import { threadHasQueuedMessages } from "../../state/use-thread-outbox";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSession, useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { useEnvironmentConnection } from "../../state/presentation";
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
  useRemoteEnvironmentRuntime,
  useSavedEnvironmentLabels,
  useSavedRemoteConnections,
} from "../../state/use-remote-environment-registry";
import { chooserDraftKey } from "./AddProjectScreen.logic";
import { readNewTaskFlowState } from "../threads/new-task-flow-state";
import {
  createNewTaskDraft,
  retargetSavedNewTaskDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";

interface EnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayLabel: string;
  readonly platform: string;
  readonly machine: EnvironmentMachineKind;
  readonly baseDirectory: string | null;
  readonly newProjectsRoot: string | null;
  readonly newProjectsDirectory: string;
  readonly supportsNewProjectsDirectory: boolean;
  readonly newProjectsDirectoryManaged: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  readonly i18nConnectionError?: MarkedText;
  readonly connectionErrorTraceId: string | null;
  readonly ghqCloneLayout: boolean;
  readonly offeredSourceControlProviders: OfferedSourceControlProviders | undefined;
  readonly isPinned: boolean;
}

const environmentBaseOrder = Order.mapInput(
  Order.Struct({
    label: Order.String,
    environmentId: Order.String,
  }),
  (environment: EnvironmentOption) => ({
    label: environment.label,
    environmentId: String(environment.environmentId),
  }),
);

const environmentOptionOrder = Order.mapInput(
  Order.Struct({
    pinnedRank: Order.Number,
    label: Order.String,
    environmentId: Order.String,
  }),
  (environment: EnvironmentOption) => ({
    pinnedRank: environment.isPinned ? 0 : 1,
    label: environment.label,
    environmentId: String(environment.environmentId),
  }),
);

function platformFromOs(os: string | null | undefined): string {
  if (os === "windows") return "Win32";
  if (os === "darwin") return "MacIntel";
  if (os === "linux") return "Linux";
  return "";
}

function errorMessage(error: unknown, m: M): string {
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

function SectionTitle(props: { readonly children: string }) {
  return (
    <Text
      className={
        Platform.OS === "android"
          ? "px-4 text-sm font-t3-medium text-primary-text"
          : "px-1 text-2xs font-t3-bold tracking-[0.7px] uppercase text-foreground-muted"
      }
    >
      {props.children}
    </Text>
  );
}

function AddProjectShell(props: { readonly children: ReactNode; readonly title: string }) {
  const insets = useSafeAreaInsets();

  return (
    // A collapsible wrapper lets formSheet resizing mistake the full-height view for a header and collapse the ScrollView.
    <SettingsScreen title={props.title}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: Platform.OS === "android" ? 16 : 20,
          paddingTop: 16,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
          gap: Platform.OS === "android" ? 16 : 10,
        }}
      >
        {props.children}
      </ScrollView>
    </SettingsScreen>
  );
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
  readonly isFirst?: boolean;
  readonly right?: ReactNode;
  readonly onPress?: () => void;
}) {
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
        accessibilityState={props.selected !== undefined ? { checked: props.selected } : undefined}
      />
    );
  }
  return (
    <Pressable
      disabled={props.disabled}
      onPress={props.onPress}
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
  return <Button {...props} tone="primary" fullWidth />;
}

function ProjectPathInput(props: {
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly onSubmit: () => void;
}) {
  const gt = useGT();
  return (
    <TextInput
      accessibilityLabel={gt`Folder path`}
      className="rounded-[24px] px-4 py-0 text-base leading-snug"
      value={props.value}
      onChangeText={(text) => props.onChangeText(resolvePastedPath(props.value, text))}
      autoCapitalize="none"
      autoCorrect={false}
      placeholder="~/projects/my-app"
      returnKeyType="done"
      onSubmitEditing={props.onSubmit}
    />
  );
}

function useBrowsePathInput(
  environment: EnvironmentOption | null,
  pinnedDirectoryName = "",
  cloneDirectoryPath = pinnedDirectoryName,
) {
  const environmentId = environment?.environmentId ?? null;
  const environmentBaseDirectory = environment?.baseDirectory ?? null;
  const clonePathCaseSensitive = !isWindowsPlatform(environment?.platform ?? "");
  const initialDirectory = getAddProjectInitialQuery(environmentBaseDirectory);
  const seedPath = getCloneDestinationPath(
    isExplicitRelativeProjectPath(initialDirectory) ? "~/" : initialDirectory,
    cloneDirectoryPath,
  );
  // Each host keeps the path last typed or browsed for it, and shows its own default until then,
  // so switching hosts and back loses nothing. With no host selected (one dropping out briefly),
  // the field keeps the last path typed anywhere.
  const [paths, setPaths] = useState<{
    readonly byHost: ReadonlyMap<EnvironmentId, string>;
    readonly last: string;
  }>(() => ({ byHost: new Map(), last: seedPath }));
  const pathInput =
    environmentId === null ? paths.last : (paths.byHost.get(environmentId) ?? seedPath);
  const commitPathInput = (path: string) =>
    setPaths((current) => {
      const byHost = new Map(current.byHost);
      if (environmentId !== null) {
        byHost.set(environmentId, path);
      }
      return { byHost, last: path };
    });
  const environmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const loadBrowsePath = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
  });
  const [browseNavigation] = useState(createBrowseNavigationCoordinator);
  const [navigatingEnvironmentId, setNavigatingEnvironmentId] = useState<
    EnvironmentId | null | undefined
  >(undefined);
  const isBrowseNavigating = navigatingEnvironmentId === environmentId;
  const setPathInput = (path: string) => {
    browseNavigation.invalidate();
    setNavigatingEnvironmentId(undefined);
    commitPathInput(path);
  };
  const navigateToBrowsePath = async (input: {
    readonly browseDirectoryPath: string;
    readonly selectedDirectoryName?: string;
  }) => {
    const selectedDirectoryPath = input.selectedDirectoryName
      ? appendBrowsePathSegment(input.browseDirectoryPath, input.selectedDirectoryName)
      : input.browseDirectoryPath;
    const nextPathInput =
      pinnedDirectoryName && input.selectedDirectoryName
        ? getCloneDestinationBrowsePath({
            browseDirectoryPath: input.browseDirectoryPath,
            selectedDirectoryName: input.selectedDirectoryName,
            cloneDirectoryName: pinnedDirectoryName,
            caseSensitive: clonePathCaseSensitive,
          })
        : getCloneDestinationPath(selectedDirectoryPath, pinnedDirectoryName);
    setNavigatingEnvironmentId(environmentId);
    const committed = await browseNavigation.run(
      async () => {
        if (
          environment &&
          readEnvironmentScope(environment.environmentId, AuthFilesystemReadScope) &&
          canPreloadBrowsePath(environmentRuntime?.connectionState)
        ) {
          await loadBrowsePath({
            environmentId: environment.environmentId,
            input: { partialPath: selectedDirectoryPath },
          });
        }
      },
      () => commitPathInput(nextPathInput),
    );
    if (committed) {
      setNavigatingEnvironmentId(undefined);
    }
    return committed;
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates the browse navigation coordinator on unmount so in-flight browses do not commit
  useEffect(
    () => () => {
      browseNavigation.invalidate();
    },
    [browseNavigation],
  );

  // Registered roots are absolute and `~` expands on the host, so ask the host for its home.
  const resolveHomePath = async (path: string): Promise<string> => {
    if (
      !/^~(?:[\\/]|$)/.test(path) ||
      !environment ||
      !readEnvironmentScope(environment.environmentId, AuthFilesystemReadScope) ||
      !canPreloadBrowsePath(environmentRuntime?.connectionState)
    ) {
      return path;
    }
    const home = await loadBrowsePath({
      environmentId: environment.environmentId,
      input: { partialPath: "~" },
    });
    return AsyncResult.isSuccess(home) && home.value
      ? `${home.value.parentPath.replace(/[\\/]+$/, "")}${path.slice(1)}`
      : path;
  };

  return { isBrowseNavigating, pathInput, setPathInput, navigateToBrowsePath, resolveHomePath };
}

function useEnvironmentOptions(
  selectedEnvironmentId: EnvironmentId | null = null,
): ReadonlyArray<EnvironmentOption> {
  const serverConfigByEnvironmentId = useServerConfigs();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const displayLabels = useSavedEnvironmentLabels();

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
        displayLabel: displayLabels.get(connection.environmentId) ?? connection.environmentLabel,
        platform: platformFromOs(config?.environment.platform.os ?? null),
        machine: resolveEnvironmentMachineKind(config ?? null),
        baseDirectory: config?.settings.addProjectBaseDirectory ?? null,
        newProjectsRoot: config?.newProjectsRoot ?? null,
        newProjectsDirectory: config?.settings.newProjectsDirectory ?? "",
        supportsNewProjectsDirectory:
          config?.environment.capabilities.newProjectsDirectory === true,
        newProjectsDirectoryManaged: isManagedSettingPath(
          config?.managedPolicy,
          "newProjectsDirectory",
        ),
        connectionState: runtime?.connectionState ?? "available",
        connectionError: runtime?.connectionError ?? null,
        ...(runtime?.i18nConnectionError === undefined
          ? {}
          : { i18nConnectionError: runtime.i18nConnectionError }),
        connectionErrorTraceId: runtime?.connectionErrorTraceId ?? null,
        ghqCloneLayout: config?.settings.ghqCloneLayout === true,
        offeredSourceControlProviders: config?.settings.offeredSourceControlProviders,
        isPinned: runtime?.isPinned ?? false,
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
    Arr.sort(
      environmentOptions.filter((environment) =>
        canCreateProjectInEnvironment(environment.connectionState),
      ),
      environmentBaseOrder,
    )[0] ??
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
      <Text className="text-center text-lg font-t3-bold">{gt`Environment unavailable`}</Text>
      <Text className="text-center text-sm leading-normal text-foreground-muted">
        {gt`Start or reconnect an environment before adding a project.`}
      </Text>
      <View className="mt-1">
        <Button
          label={gt`Add environment`}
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
      ? gt`Git URL`
      : gt`${{ provider: addProjectRemoteSourceLabel(props.source, messages) }} repository`;
  const subtitle =
    props.source === "url"
      ? gt`Clone from a remote URL`
      : gt`Clone ${{ provider: addProjectRemoteSourceLabel(props.source, messages) }} ${{ hint: props.hint }}`;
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
    <AddProjectShell title={gt`Add project`}>
      {selectedEnvironment === null ? <EmptyEnvironmentState /> : null}

      {environmentOptions.length > 1 || (selectedEnvironment !== null && !isConnected) ? (
        <>
          <SectionTitle>{gt`Environments`}</SectionTitle>
          <ListSection>
            {environmentOptions.map((environment, index) => (
              <EnvironmentOptionRow
                key={environment.environmentId}
                environment={environment}
                title={environment.displayLabel}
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
                title={gt`New project`}
                subtitle={gt`Start a new Git repository from a name`}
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
              title={gt`Local folder`}
              subtitle={
                canCreateProject
                  ? gt`Browse a folder on disk`
                  : gt`This connection cannot add projects.`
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
                    ? gt`This connection cannot clone projects.`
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
  const m = useMessages();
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
        : m(msg`${{ title: existing.title }} is still archived. Try again later.`),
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
  const m = useMessages();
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
          msg`This connection cannot add projects right now. Any existing files remain at ${{ path: workspaceRoot }}.`,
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
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const discoveryState = useEnvironmentQuery(
    environment === null || source !== "url"
      ? null
      : sourceControlEnvironment.discovery({
          environmentId: environment.environmentId,
          input: {},
        }),
  );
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
    const m = messages;
    if (!environment || repositoryInput.trim().length === 0 || pendingLookup.current) return;
    if (!isActiveRoute(navigation, originRoute)) return;
    const incompleteOwnerMessage = githubIncompleteOwnerRepositoryMessage(
      source,
      repositoryInput,
      messages,
    );
    if (incompleteOwnerMessage) {
      setError(incompleteOwnerMessage);
      return;
    }
    setError(null);
    setIsSubmitting(true);
    const provider = addProjectRemoteSourceProvider(source);
    if (!provider) {
      const remoteUrl = normalizePastedCloneUrl(repositoryInput, {
        discovery: discoveryState.data,
        settings: serverConfigs.get(environment.environmentId)?.settings,
        projects,
      });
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
      setError(errorMessage(Cause.squash(result.cause), m));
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
      title={source === "url" ? gt`Git URL` : addProjectRemoteSourceLabel(source, messages)}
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
            label={source === "url" ? gt`Continue` : gt`Lookup repository`}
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

function FolderBrowser(props: {
  readonly environment: EnvironmentOption;
  readonly pathInput: string;
  readonly setPathInput: (path: string) => void;
  readonly navigateToBrowsePath: (input: {
    readonly browseDirectoryPath: string;
    readonly selectedDirectoryName?: string;
  }) => Promise<boolean>;
  readonly pinnedDirectoryName?: string;
  readonly cloning?: boolean;
}) {
  const messages = useMessages();
  const browsePath = getFilesystemBrowsePath(props.pathInput, props.environment.platform);
  const browseInput =
    browsePath.directoryPath.length > 0 ? { partialPath: browsePath.directoryPath } : null;
  const fileAccessSession = useEnvironmentQuery(
    environmentSession.sessionStateAtom(props.environment.environmentId),
  );
  const fileEnvironment = useEnvironmentConnection(props.environment.environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const { canReadFiles } = fileAccess;
  const browseState = useEnvironmentQuery(
    !canReadFiles || browseInput === null
      ? null
      : filesystemEnvironment.browse({
          environmentId: props.environment.environmentId,
          input: browseInput,
        }),
  );
  const pinnedDirectoryName = props.pinnedDirectoryName ?? "";
  const pinnedDirectoryMatches = isWindowsPlatform(props.environment.platform)
    ? browsePath.filterQuery.toLowerCase() === pinnedDirectoryName.toLowerCase()
    : browsePath.filterQuery === pinnedDirectoryName;
  const browseFilterQuery = pinnedDirectoryMatches ? "" : browsePath.filterQuery;
  const { visibleEntries: visibleBrowseEntries } = filterFilesystemBrowseEntries(
    browseState.data?.entries ?? [],
    browseFilterQuery,
  );
  const gt = useGT();

  return (
    <>
      <SectionTitle>{gt`Browse folders`}</SectionTitle>
      {!canReadFiles && !fileAccess.isPending ? (
        <ErrorBanner
          message={fileAccess.error ?? gt`This connection cannot browse host folders.`}
        />
      ) : null}
      {browseState.error === null ? null : isMissingCloneParentBrowseFailure({
          cloning: props.cloning === true,
          failure: browseState.failure,
        }) ? (
        <Text className="text-sm text-foreground-muted">
          {gt`This folder does not exist yet. Cloning creates it.`}
        </Text>
      ) : (
        <ErrorBanner message={browseState.error} />
      )}
      <ListSection>
        {fileAccess.isPending || (browseState.isPending && browseState.data === null) ? (
          <View className="items-center py-5">
            <AppActivityIndicator colorClassName="accent-icon-muted" />
          </View>
        ) : null}
        {browsePath.canBrowseUp ? (
          <ListRow
            title=".."
            icon={
              <SymbolView
                name="arrow.turn.left.up"
                size={Platform.OS === "android" ? 24 : 17}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            }
            isFirst
            right={null}
            onPress={() => {
              if (browsePath.parentPath) {
                void props.navigateToBrowsePath({
                  browseDirectoryPath: browsePath.parentPath,
                });
              }
            }}
          />
        ) : null}
        {visibleBrowseEntries.map((entry, index) => (
          <ListRow
            key={entry.fullPath}
            title={entry.name}
            icon={
              <SymbolView
                name="folder"
                size={Platform.OS === "android" ? 24 : 17}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            }
            isFirst={index === 0 && !browsePath.canBrowseUp}
            right={null}
            onPress={() => {
              void props.navigateToBrowsePath({
                browseDirectoryPath: browsePath.directoryPath,
                selectedDirectoryName: entry.name,
              });
            }}
          />
        ))}
      </ListSection>
    </>
  );
}

export function AddProjectNewScreen(props: { readonly environmentId?: string | string[] }) {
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
  const canWriteSettings = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthSettingsWriteScope,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const canEditDirectory =
    environment !== null &&
    environment.supportsNewProjectsDirectory &&
    canWriteSettings &&
    !environment.newProjectsDirectoryManaged;
  const [editingDirectoryEnv, setEditingDirectoryEnv] = useState<EnvironmentId | null>(null);
  const [directoryDraft, setDirectoryDraft] = useState("");
  const [isSavingDirectory, setIsSavingDirectory] = useState(false);
  const savingDirectoryRef = useRef(false);
  const isEditingDirectory =
    environment !== null && editingDirectoryEnv === environment.environmentId;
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
  const [name, setName] = useState("");
  const [publishes, setPublishes] = useState(false);
  const [publishKind, setPublishKind] = useState<SourceControlProviderKind | null>(null);
  const publishTarget = getNewProjectPublishTarget(publishTargets, publishKind);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedName = name.trim();
  const gt = useGT();
  const m = useMessages();
  const pathPreview =
    environment?.newProjectsRoot != null
      ? getNewProjectPathPreview(environment.newProjectsRoot, trimmedName)
      : null;

  const showMachines =
    environmentOptions.length > 1 || (environment === null && environmentOptions.length > 0);
  const machineRows = showMachines ? (
    <ListSection>
      {environmentOptions.map((option, index) => {
        const selected = option.environmentId === environment?.environmentId;
        return (
          <ListRow
            key={option.environmentId}
            title={option.displayLabel}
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
    if (!environment || trimmedName.length === 0 || submittingRef.current) return;
    const originRoute = getActiveRoute(navigation);
    submittingRef.current = true;
    setError(null);
    setIsSubmitting(true);
    const result = await createNew({
      environmentId: environment.environmentId,
      input: { name: trimmedName },
    });
    if (AsyncResult.isFailure(result)) {
      submittingRef.current = false;
      setIsSubmitting(false);
      setError(errorMessage(Cause.squash(result.cause), m));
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
            m(msg`Could not create the ${{ provider: publishTarget.definition.label }} repository`),
            errorMessage(Cause.squash(publishResult.cause), m),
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

  const saveDirectory = async (rawDirectory: string) => {
    if (!environment || savingDirectoryRef.current) return;
    const nextDirectory = rawDirectory.trim();
    if (
      nextDirectory.length > 0 &&
      (isRootPath(nextDirectory) || !(nextDirectory === "~" || isHostPath(nextDirectory)))
    ) {
      setError(gt`Choose a folder on this machine, not a drive root.`);
      return;
    }
    savingDirectoryRef.current = true;
    setIsSavingDirectory(true);
    setError(null);
    const result = await updateSettings({
      environmentId: environment.environmentId,
      input: { patch: { newProjectsDirectory: nextDirectory } },
    });
    savingDirectoryRef.current = false;
    setIsSavingDirectory(false);
    if (AsyncResult.isFailure(result)) {
      setError(errorMessage(Cause.squash(result.cause), m));
      return;
    }
    setEditingDirectoryEnv(null);
  };

  return (
    <AddProjectShell title={gt`New project`}>
      {error ? <ErrorBanner message={error} /> : null}
      {environment ? (
        <>
          <TextInput
            className="h-12 min-h-12 rounded-[24px] px-4 py-0 text-base leading-snug"
            value={name}
            onChangeText={setName}
            autoCorrect={false}
            autoFocus
            placeholder={gt`Project name`}
            returnKeyType="done"
            onSubmitEditing={() => void submit()}
          />
          {pathPreview !== null ? (
            <Text className="px-1 text-sm leading-snug text-foreground-muted" numberOfLines={2}>
              {trimmedName.length > 0
                ? showMachines
                  ? gt`Creates ${{ path: pathPreview }} on ${{ environment: environment.displayLabel }}`
                  : gt`Creates ${{ path: pathPreview }}`
                : showMachines
                  ? gt`Goes in ${{ path: environment.newProjectsRoot }} on ${{ environment: environment.displayLabel }}`
                  : gt`Goes in ${{ path: environment.newProjectsRoot }}`}
            </Text>
          ) : null}
          {machineRows}
          {canEditDirectory ? (
            <ListSection>
              <ListRow
                title={gt`Default folder`}
                subtitle={environment.newProjectsRoot ?? ""}
                icon={
                  <SymbolView
                    name="folder"
                    size={Platform.OS === "android" ? 24 : 18}
                    tintColorClassName="accent-icon"
                    type="monochrome"
                  />
                }
                isFirst
                disabled={isSubmitting || isSavingDirectory}
                right={
                  <SymbolView
                    name={isEditingDirectory ? "chevron.down" : "chevron.right"}
                    size={Platform.OS === "android" ? 18 : 13}
                    tintColorClassName="accent-chevron"
                    type="monochrome"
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
                <View className="gap-2.5 border-t border-border-subtle px-4 py-3">
                  <TextInput
                    value={directoryDraft}
                    onChangeText={setDirectoryDraft}
                    placeholder={gt`Default`}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!isSavingDirectory && !isSubmitting}
                    accessibilityLabel={gt`New project folder`}
                    className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
                    returnKeyType="done"
                    onSubmitEditing={() => void saveDirectory(directoryDraft)}
                  />
                  <View className="flex-row justify-end gap-2">
                    {environment.newProjectsDirectory.length > 0 ? (
                      <Button
                        label={gt`Reset`}
                        tone="secondary"
                        size="compact"
                        disabled={isSavingDirectory || isSubmitting}
                        onPress={() => void saveDirectory("")}
                      />
                    ) : null}
                    <Button
                      label={gt`Save`}
                      tone="primary"
                      size="compact"
                      disabled={isSavingDirectory || isSubmitting}
                      loading={isSavingDirectory}
                      onPress={() => void saveDirectory(directoryDraft)}
                    />
                  </View>
                </View>
              ) : null}
            </ListSection>
          ) : null}
          {publishTarget !== null ? (
            <ListSection>
              <ListRow
                title={gt`Create private repository on ${{ provider: publishTarget.definition.label }}`}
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
                    accessibilityLabel={gt`Create private repository on ${{ provider: publishTarget.definition.label }}`}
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
          <PrimaryActionButton
            label={gt`Create project`}
            disabled={isSubmitting || trimmedName.length === 0}
            onPress={() => void submit()}
            loading={isSubmitting}
          />
          <ListSection>
            <ListRow
              title={gt`Add existing project`}
              subtitle={gt`Open a folder or clone a repository`}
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

export type WorkspaceFolderTarget = ScopedThreadRef & {
  readonly mode: "directory" | "project-directory";
};

export function AddProjectLocalFolderScreen(props: {
  readonly environmentId?: string | string[];
  readonly workspace?: WorkspaceFolderTarget;
}) {
  const { workspace } = props;
  const environment = useEnvironmentFromParam(workspace?.environmentId ?? props.environmentId);
  const canCreateProject = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const navigation = useNavigation();
  const createProject = useCreateProject(environment);
  const moveWorkspace = useAtomCommand(projectEnvironment.moveThreadWorkspace, {
    reportFailure: false,
  });
  const { isBrowseNavigating, navigateToBrowsePath, pathInput, setPathInput, resolveHomePath } =
    useBrowsePathInput(environment);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gt = useGT();
  const m = useMessages();

  const submitPath = async () => {
    if (!environment || !canCreateProject || isBrowseNavigating || isSubmitting) return;
    if (workspace && !canCreateProjectInEnvironment(environment.connectionState)) return;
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
    if (workspace !== undefined) {
      const result = await moveWorkspace({
        environmentId: workspace.environmentId,
        input: {
          threadId: workspace.threadId,
          target: { type: workspace.mode, path: resolved.path },
        },
      });
      setIsSubmitting(false);
      if (AsyncResult.isFailure(result)) {
        setError(errorMessage(Cause.squash(result.cause), m));
      } else if (navigation.isFocused()) {
        navigation.goBack();
      }
      return;
    }
    const originRoute = getActiveRoute(navigation);
    const lookupPath = resolved.path.startsWith("~")
      ? await resolveHomePath(resolved.path)
      : resolved.path;
    const result = await createProject(resolved.path, originRoute, lookupPath);
    if (result && AsyncResult.isFailure(result)) {
      setError(errorMessage(Cause.squash(result.cause), m));
    }
    setIsSubmitting(false);
  };

  return (
    <AddProjectShell
      title={
        workspace?.mode === "project-directory"
          ? gt`Change project folder`
          : workspace?.mode === "directory"
            ? gt`Choose a workspace folder`
            : gt`Local folder`
      }
    >
      {error ? <ErrorBanner message={error} /> : null}
      {environment ? (
        <>
          {!canCreateProject ? (
            <ErrorBanner
              message={
                workspace
                  ? gt`This connection cannot change threads.`
                  : gt`This connection cannot add projects.`
              }
            />
          ) : null}
          {workspace ? (
            <Text className="text-sm text-foreground-secondary">{environment.displayLabel}</Text>
          ) : null}
          <ProjectPathInput value={pathInput} onChangeText={setPathInput} onSubmit={submitPath} />
          <PrimaryActionButton
            label={workspace ? gt`Use folder` : gt`Add project`}
            disabled={
              !canCreateProject ||
              isBrowseNavigating ||
              isSubmitting ||
              (workspace !== undefined &&
                !canCreateProjectInEnvironment(environment.connectionState))
            }
            onPress={submitPath}
            loading={isSubmitting}
          />
          <FolderBrowser
            environment={environment}
            navigateToBrowsePath={navigateToBrowsePath}
            pathInput={pathInput}
            setPathInput={setPathInput}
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
  readonly handoff?: (ScopedThreadRef & { readonly turnItemId?: TurnItemId }) | undefined;
  /** Folder below the repository root the cloned project opens at. */
  readonly subdirectory?: string;
}) {
  const openNewTaskDraft = useOpenNewTaskDraft();
  const startHandoff = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [clonedProject, setClonedProject] = useState<ProjectId | null>(null);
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
  const { isBrowseNavigating, navigateToBrowsePath, pathInput, setPathInput, resolveHomePath } =
    useBrowsePathInput(environment, cloneDirectoryName, ghqDirectoryPath ?? repositoryName);
  const openExistingProject = useOpenExistingProject(environment);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gt = useGT();
  const m = useMessages();

  const submitPath = async () => {
    if (
      !environment ||
      !readEnvironmentScope(environment.environmentId, AuthSourceControlWriteScope) ||
      !readEnvironmentScope(environment.environmentId, AuthOrchestrationOperateScope) ||
      !remoteUrl ||
      isBrowseNavigating ||
      isSubmitting
    ) {
      return;
    }
    setError(null);
    const handoff = props.handoff;
    const targetId = environment.environmentId;
    const move = async (projectId: ProjectId) => {
      if (!handoff || !navigation.isFocused()) return;
      if (threadHasQueuedMessages(scopedThreadKey(handoff.environmentId, handoff.threadId))) {
        setError(
          gt`A message is still waiting to send from this device. Send or discard it first.`,
        );
        return;
      }
      const result = await startHandoff({
        environmentId: handoff.environmentId,
        input: {
          threadId: handoff.threadId,
          environmentId: targetId,
          projectId,
          ...(handoff.turnItemId === undefined ? {} : { turnItemId: handoff.turnItemId }),
        },
      });
      if (AsyncResult.isFailure(result)) setError(errorMessage(Cause.squash(result.cause), m));
      else if (navigation.isFocused()) {
        navigation.dispatch(StackActions.pop(handoff.turnItemId === undefined ? 2 : 1));
      }
    };
    if (clonedProject !== null) {
      setIsSubmitting(true);
      await move(clonedProject);
      setIsSubmitting(false);
      return;
    }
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
      !handoff &&
      (await openExistingProject(await resolveHomePath(resolved.path), originRoute, {
        remoteUrl,
        prompt: prompt ?? null,
      }))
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
        ...(props.subdirectory ? { subdirectory: props.subdirectory } : {}),
      },
    });
    if (AsyncResult.isFailure(startResult)) {
      setError(errorMessage(Cause.squash(startResult.cause), m));
    } else {
      void suggestAppAccessForRemote(checkAppAccess, environment.environmentId, remoteUrl);
      const { projectId } = startResult.value;
      if (handoff) {
        const clone = await waitForHandoffClone(environment.environmentId, projectId);
        if (clone?.phase === "done") {
          setClonedProject(projectId);
          await move(projectId);
        } else {
          setError(clone?.error ?? gt`Could not start the clone.`);
        }
        setIsSubmitting(false);
        return;
      }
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
    <AddProjectShell title={gt`Clone destination`}>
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
          <ProjectPathInput value={pathInput} onChangeText={setPathInput} onSubmit={submitPath} />
          <PrimaryActionButton
            label={
              clonedProject
                ? gt`Move`
                : props.handoff
                  ? gt`Add project and move`
                  : gt`Clone project`
            }
            disabled={!canCloneProject || isBrowseNavigating || isSubmitting || !remoteUrl}
            onPress={submitPath}
            loading={isSubmitting}
          />
          {!canCloneProject ? (
            <Text className="text-sm text-foreground-muted">
              {gt`This connection cannot clone projects.`}
            </Text>
          ) : null}
          <FolderBrowser
            environment={environment}
            navigateToBrowsePath={navigateToBrowsePath}
            pathInput={pathInput}
            setPathInput={setPathInput}
            pinnedDirectoryName={cloneDirectoryName}
            cloning={Boolean(remoteUrl)}
          />
        </>
      ) : (
        <EmptyEnvironmentState />
      )}
    </AddProjectShell>
  );
}
