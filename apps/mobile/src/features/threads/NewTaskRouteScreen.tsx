import { useUiTranslation } from "../../lib/useUiTranslation";
import { isDraftThreadRoute } from "./thread-route-state";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, useGT, useMessages, plural, part } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { AppBar } from "../../components/ui/AppBar";
import {
  StackActions,
  useFocusEffect,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  groupIconFallbacks,
  isPickableProjectMember,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject, type CreateProjectInput } from "@t3tools/client-runtime/state/projects";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { workspaceCreateInput } from "@t3tools/client-runtime/operations/create-workspace";
import { AuthOrchestrationOperateScope, CommandId, ProjectId } from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text } from "../../components/ui/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { ProjectLabel } from "../../components/ProjectLabel";
import { formatProjectDisplayName } from "@t3tools/shared/projectPresentation";
import { useProjectPresentation } from "../../lib/useProjectPresentation";
import { useProjects, useServerConfigs, waitForProject } from "../../state/entities";
import { readNewThreadProject } from "../../state/new-thread-project";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { uuidv4 } from "../../lib/uuid";
import { useAtomCommand } from "../../state/use-atom-command";
import { retargetSavedNewTaskDraft, useComposerDraft } from "../../state/use-composer-drafts";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import type { WorkspaceState } from "../../state/workspaceModel";
import type { MessageResolver } from "../../i18n/messages";
import { useWorkspaceState } from "../../state/workspace";

import { useIncomingShare } from "../sharing/IncomingShareProvider";
import { useNewTaskFlow } from "./new-task-flow-provider";
import {
  filterProjectScopes,
  getProjectScopeSelectionTarget,
  listCombinableProjects,
  resolveNewTaskScratchOption,
} from "./new-task-project-selection";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  NewTaskMultipleProjectsPicker,
  type WorkspaceProjectSelection,
} from "./NewTaskMultipleProjectsPicker";

type NewTaskRouteParams = {
  readonly incomingShareId?: string | string[];
  /** An existing draft whose project is gone; the chosen project takes it over. */
  readonly draftId?: string | string[];
  readonly prompt?: string | string[];
  readonly repo?: string | string[];
  readonly pr?: string | string[];
  readonly provider?: string | string[];
  readonly model?: string | string[];
};

function deriveProjectEmptyState(
  catalogState: WorkspaceState,
  resolve: MessageResolver,
): {
  readonly title: string;
  readonly detail: string;
  readonly loading: boolean;
} {
  if (catalogState.isLoadingConnections) {
    return {
      title: resolve(msg("Loading environments")),
      detail: resolve(msg("Checking saved environments on this device.")),
      loading: true,
    };
  }

  if (!catalogState.hasConnections) {
    return {
      title: resolve(msg("No environments connected")),
      detail: resolve(msg("Add an environment before creating a task.")),
      loading: false,
    };
  }

  if (
    (catalogState.connectionState === "available" ||
      catalogState.connectionState === "offline" ||
      catalogState.connectionState === "error" ||
      catalogState.connectionState === "unsupported") &&
    !catalogState.hasLoadedShellSnapshot
  ) {
    return {
      title:
        catalogState.connectionState === "unsupported"
          ? resolve(msg("Client not supported"))
          : resolve(msg("Environment unavailable")),
      detail:
        runtimeConnectionErrorText(catalogState, resolve) ??
        resolve(
          msg(
            "The saved environment is offline. Check the URL or start the environment, then retry.",
          ),
        ),
      loading: false,
    };
  }

  if (
    catalogState.hasConnectingEnvironment &&
    !catalogState.hasLoadedShellSnapshot &&
    catalogState.connectionError === null
  ) {
    return {
      title: resolve(msg("Connecting to environment")),
      detail: resolve(msg("Loading projects from the saved environment.")),
      loading: true,
    };
  }

  return {
    title: resolve(msg("No projects found")),
    detail: resolve(msg("The connected environment did not report any projects.")),
    loading: false,
  };
}

function NewTaskHeader(props: {
  readonly title: string;
  readonly subtitle: string | null;
  readonly canAddProject: boolean;
  readonly searchText: string;
  readonly onSearchTextChange: (text: string) => void;
}) {
  const t = useUiTranslation();

  const navigation = useNavigation();
  const goBack = () => {
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.getParent()?.goBack();
  };
  return (
    <>
      <AppBar
        title={props.title}
        subtitle={props.subtitle ?? undefined}
        hideBottomBorder
        onBack={goBack}
        actions={
          props.canAddProject
            ? [
                {
                  accessibilityLabel: t("Add project"),
                  icon: "plus",
                  onPress: () => navigation.dispatch(StackActions.push("AddProject")),
                },
              ]
            : []
        }
        search={{
          value: props.searchText,
          onChangeText: props.onSearchTextChange,
          placeholder: t("Search projects"),
        }}
      />
    </>
  );
}

export function NewTaskRouteScreen({ route }: StaticScreenProps<NewTaskRouteParams | undefined>) {
  const t = useUiTranslation();

  const { capitalizeProjectNames } = useProjectPresentation();
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const [searchText, setSearchText] = useState("");
  const [choosingMultiple, setChoosingMultiple] = useState(false);
  const flow = useNewTaskFlow();
  const { projectScopes, selectedEnvironmentId, setProject } = flow;
  const { state: catalogState } = useWorkspaceState();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const isFocused = useIsFocused();
  const insets = useSafeAreaInsets();
  const { getShare, releaseShareReservation } = useIncomingShare();
  const routeShareId = Array.isArray(route.params?.incomingShareId)
    ? route.params.incomingShareId[0]
    : route.params?.incomingShareId;
  const incomingShare = routeShareId ? getShare(routeShareId) : null;
  const routeDraftId = Array.isArray(route.params?.draftId)
    ? route.params.draftId[0]
    : route.params?.draftId;
  const rootNav = navigation.getState()?.routeNames.includes("NewTaskProject")
    ? navigation
    : navigation.getParent();
  const rootNavState = rootNav?.getState();
  const precedingThreadRoute = rootNavState?.routes[rootNavState.index - 1];
  const draft = useComposerDraft(
    routeDraftId ?? (isDraftThreadRoute(precedingThreadRoute) ? (flow.draftKey ?? null) : null),
  );
  const lockedEnvironmentId =
    routeDraftId === undefined && isDraftThreadRoute(precedingThreadRoute) && flow.hasSecuredKeys
      ? (draft.project?.environmentId ?? selectedEnvironmentId)
      : routeDraftId !== undefined && pastedSecretReferenceFiles(draft.text).length > 0
        ? (draft.project?.environmentId ?? null)
        : null;
  const incomingShareSubtitle = incomingShare
    ? incomingShare.attachments.length === 0
      ? gt`Choose a project for what you shared`
      : incomingShare.attachments.length === 1
        ? incomingShare.attachments[0]?.type === "image"
          ? gt`Choose a project for the image you shared`
          : gt`Choose a project for the file you shared`
        : incomingShare.attachments.every((attachment) => attachment.type === "image")
          ? gt`${plural(
              { count: incomingShare.attachments.length },
              {
                other: part`Choose a project for the ${{ count: incomingShare.attachments.length }} images you shared`,
              },
            )}`
          : gt`${plural(
              { count: incomingShare.attachments.length },
              {
                other: part`Choose a project for the ${{ count: incomingShare.attachments.length }} files you shared`,
              },
            )}`
    : null;
  const screenTitle = incomingShare ? gt`Start a task` : gt`Choose project`;
  const projectEmptyState = deriveProjectEmptyState(catalogState, m);
  const serverConfigs = useServerConfigs();
  const rawListScopes = pickableProjectGroups(projectScopes).filter(
    (scope) =>
      !scope.projects.every((project) =>
        isScratchProject(project, serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot),
      ),
  );
  const listScopes =
    lockedEnvironmentId === null
      ? rawListScopes
      : rawListScopes.flatMap((scope) => {
          const lockedProjects = scope.projects.filter(
            (project) =>
              project.environmentId === lockedEnvironmentId &&
              isPickableProjectMember(project) &&
              !isScratchProject(
                project,
                serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot,
              ),
          );
          if (lockedProjects.length === 0) return [];
          const representative = lockedProjects.includes(scope.representative)
            ? scope.representative
            : lockedProjects[0]!;
          return [{ ...scope, projects: lockedProjects, representative }];
        });
  const visibleScopes = filterProjectScopes(listScopes, searchText);
  const resumedDestinationKeyRef = useRef<string | null>(null);
  const reservedDestinationProject = incomingShare?.destination
    ? (projects.find(
        (project) =>
          project.environmentId === incomingShare.destination?.environmentId &&
          project.id === incomingShare.destination?.projectId,
      ) ?? null)
    : null;
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const availableEnvironments =
    lockedEnvironmentId === null
      ? connectedEnvironments
      : connectedEnvironments.filter(
          (environment) => environment.environmentId === lockedEnvironmentId,
        );
  const connectedEnvironmentIds = new Set(
    availableEnvironments
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
  );
  const permittedEnvironments = useEnvironmentsWithScope(
    availableEnvironments,
    AuthOrchestrationOperateScope,
  );
  const allowedToChooseMultiple =
    Platform.OS === "android" && !routeShareId && routeDraftId === undefined;
  const combinableProjects = allowedToChooseMultiple
    ? listCombinableProjects({
        projects:
          lockedEnvironmentId === null
            ? projects
            : projects.filter((project) => project.environmentId === lockedEnvironmentId),
        connectedEnvironmentIds,
        permittedEnvironments,
        serverConfigs,
      })
    : [];
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  // The server can commit before the app receives either the response or the updated project list.
  const groupAttempts = useRef(new Map<string, { projectId: ProjectId; commandId: CommandId }>());
  const openScratch = useAtomCommand(projectEnvironment.openScratch, {
    reportFailure: false,
  });
  const scratchOption =
    reservedDestinationProject === null
      ? resolveNewTaskScratchOption({
          environments: availableEnvironments,
          serverConfigs,
          selectedEnvironmentId: lockedEnvironmentId ?? selectedEnvironmentId,
        })
      : null;
  const canStartScratch = scratchOption?.ready === true;
  const pendingScratchRef = useRef<AbortController | null>(null);
  const cancelPendingScratch = useCallback(() => {
    pendingScratchRef.current?.abort();
    pendingScratchRef.current = null;
  }, []);
  useFocusEffect(useCallback(() => cancelPendingScratch, [cancelPendingScratch]));

  async function selectProject(project: EnvironmentProject, signal?: AbortSignal): Promise<void> {
    if (incomingShare?.destination && !reservedDestinationProject) {
      try {
        await releaseShareReservation(incomingShare.id, incomingShare.destination);
      } catch (error) {
        if (signal?.aborted) return;
        Dialog.alert(
          gt`Could not change project`,
          errorDisplayMessage(error, m) ?? gt`The shared content reservation could not be updated.`,
        );
        return;
      }
      if (signal?.aborted) return;
    }
    const root = navigation.getState()?.routeNames.includes("NewTaskProject")
      ? navigation
      : navigation.getParent();
    const rootState = root?.getState();
    const threadRoute = rootState?.routes[rootState.index - 1];
    if (routeDraftId === undefined && isDraftThreadRoute(threadRoute)) {
      setProject(project);
      root?.goBack();
      return;
    }
    // Restamp only on choice, so backing out leaves the draft as it was.
    const retargeted =
      routeDraftId === undefined
        ? false
        : await retargetSavedNewTaskDraft(
            routeDraftId,
            { environmentId: project.environmentId, projectId: project.id },
            signal,
          ).then(
            (found) => found,
            () => null,
          );
    if (signal?.aborted) return;
    if (retargeted === null) {
      Dialog.alert(gt`Could not change project`, gt`Saved drafts could not be loaded. Try again.`);
      return;
    }
    const draftId = retargeted ? routeDraftId : undefined;
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          environmentId: String(project.environmentId),
          projectId: String(project.id),
          draftId,
          incomingShareId: incomingShare?.id,
        },
      },
    });
  }

  function chooseProject(project: EnvironmentProject): void {
    cancelPendingScratch();
    void selectProject(lockedEnvironmentId !== null ? project : readNewThreadProject(project));
  }

  async function applyProjectSelection(
    selection: WorkspaceProjectSelection,
    signal: AbortSignal,
  ): Promise<void> {
    if (selection.kind !== "adhoc-group") {
      await selectProject(selection.project, signal);
      return;
    }
    const { environmentId } = selection.primaryProject;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      throw new Error(gt`This connection cannot create a workspace right now.`);
    }
    const { roots, primaryRootId } = selection.flattened;
    const rootOptions = roots
      .map((root) =>
        JSON.stringify([
          normalizeProjectPathForComparison(root.sourcePath),
          root.accessIntent,
          root.defaultBaseRef ?? "HEAD",
        ]),
      )
      .sort();
    const key = JSON.stringify([selection.logicalProjectKey, rootOptions]);
    let attempt = groupAttempts.current.get(key);
    if (!attempt) {
      attempt = { projectId: ProjectId.make(uuidv4()), commandId: CommandId.make(uuidv4()) };
      groupAttempts.current.set(key, attempt);
    }
    const input: CreateProjectInput = {
      ...workspaceCreateInput({
        projectId: attempt.projectId,
        title: selection.title,
        roots,
        primaryRootId,
      }),
      commandId: attempt.commandId,
    };
    const result = await createProject({ environmentId, input });
    if (signal.aborted) return;
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    const project = await waitForProject({ environmentId, projectId: attempt.projectId }, 15_000);
    if (signal.aborted) return;
    if (!project || !isPickableProjectMember(project)) {
      throw new Error(gt`The workspace is not available on this device yet. Try again.`);
    }
    await selectProject(project, signal);
  }

  async function startScratch(): Promise<void> {
    if (!canStartScratch || !scratchOption || pendingScratchRef.current) return;
    const environmentId = scratchOption.environmentId;
    const request = new AbortController();
    pendingScratchRef.current = request;
    const result = await openScratch({ environmentId, input: {} });
    if (request.signal.aborted) return;
    if (result._tag === "Failure") {
      pendingScratchRef.current = null;
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Could not start without a project`,
          errorDisplayMessage(error, m) ??
            gt`The folder for threads without a project could not be created.`,
        );
      }
      return;
    }
    await selectProject(result.value, request.signal);
    if (pendingScratchRef.current === request) pendingScratchRef.current = null;
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigates to the incoming share's reserved destination draft once its project loads and the screen is focused
  useEffect(() => {
    const destination = incomingShare?.destination;
    if (!destination) {
      resumedDestinationKeyRef.current = null;
      return;
    }
    if (!isFocused) {
      // Reset on return so reserved-draft resume can retry without leaving project rows disabled.
      resumedDestinationKeyRef.current = null;
      return;
    }
    const destinationKey = `${incomingShare.id}:${destination.environmentId}:${destination.projectId}`;
    if (resumedDestinationKeyRef.current === destinationKey) {
      return;
    }
    if (!reservedDestinationProject) {
      return;
    }
    resumedDestinationKeyRef.current = destinationKey;
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          environmentId: reservedDestinationProject.environmentId,
          projectId: reservedDestinationProject.id,
          title: reservedDestinationProject.title,
          incomingShareId: incomingShare.id,
        },
      },
    });
  }, [incomingShare, isFocused, reservedDestinationProject, selectDetail]);

  if (choosingMultiple && allowedToChooseMultiple) {
    return (
      <NewTaskMultipleProjectsPicker
        candidates={combinableProjects}
        projects={projects}
        environmentLabels={
          new Map(
            connectedEnvironments.map((environment) => [
              environment.environmentId,
              environment.environmentLabel,
            ]),
          )
        }
        onCancel={() => setChoosingMultiple(false)}
        onApply={applyProjectSelection}
      />
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <NewTaskHeader
        title={screenTitle}
        subtitle={incomingShareSubtitle}
        canAddProject={catalogState.hasReadyEnvironment}
        searchText={searchText}
        onSearchTextChange={setSearchText}
      />

      <ScreenContent>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          className="flex-1"
          contentContainerStyle={{
            gap: Platform.OS === "android" ? 8 : 12,
            paddingBottom: Math.max(insets.bottom, 18) + 18,
            paddingHorizontal: Platform.OS === "android" ? 16 : 20,
            paddingTop: Platform.OS === "android" ? 16 : 8,
            ...(Platform.OS === "android" && visibleScopes.length === 0
              ? { flexGrow: 1, justifyContent: "center" as const }
              : {}),
          }}
        >
          {lockedEnvironmentId !== null ? (
            <View className="rounded-xl bg-grouped-card px-4 py-3">
              <Text textRole="footnote" className="text-foreground-muted">
                {gt`Machine is locked while this draft contains saved secrets. Remove them to switch machines.`}
              </Text>
            </View>
          ) : null}
          {combinableProjects.length > 0 ? (
            <NavigationRow
              className="rounded-xl bg-grouped-card"
              title={gt`Select multiple projects`}
              leading={
                <SymbolView name="folder" size={18} tintColorClassName="accent-icon-muted" />
              }
              onPress={() => {
                cancelPendingScratch();
                setChoosingMultiple(true);
              }}
            />
          ) : null}
          {scratchOption !== null && listScopes.length > 0 ? (
            Platform.OS === "android" ? (
              <View collapsable={false} className="overflow-hidden rounded-[28px] bg-grouped-card">
                <NavigationRow
                  className="bg-grouped-card"
                  title={t("No project")}
                  subtitle={t("Start a task without a project")}
                  disabled={!canStartScratch}
                  onPress={() => void startScratch()}
                  leading={
                    <SymbolView
                      name="text.bubble"
                      size={22}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                  }
                />
              </View>
            ) : (
              <View collapsable={false} className="overflow-hidden rounded-[24px] bg-grouped-card">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("No project")}
                  disabled={!canStartScratch}
                  onPress={() => void startScratch()}
                  className={cn(
                    "flex-row items-center gap-3 bg-grouped-card px-4 py-3.5",
                    !canStartScratch && "opacity-45",
                  )}
                >
                  <View className="h-7 w-7 items-center justify-center">
                    <SymbolView
                      name="text.bubble"
                      size={18}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                  </View>
                  <View className="min-w-0 flex-1">
                    <Text className="text-base font-t3-bold leading-snug">{t("No project")}</Text>
                    <Text className="text-xs leading-snug text-foreground-muted" numberOfLines={1}>
                      {t("Start a task without a project")}
                    </Text>
                  </View>
                  <SymbolView
                    name="chevron.right"
                    size={14}
                    tintColorClassName="accent-chevron"
                    type="monochrome"
                  />
                </Pressable>
              </View>
            )
          ) : null}
          {listScopes.length === 0 ? (
            <View
              collapsable={false}
              className={cn(
                "items-center gap-3 px-6 py-8",
                Platform.OS !== "android" && "rounded-[24px] bg-grouped-card",
              )}
            >
              {projectEmptyState.loading ? (
                <AppActivityIndicator colorClassName="accent-icon-muted" />
              ) : null}
              <Text className="text-center text-lg font-t3-bold text-foreground">
                {projectEmptyState.title}
              </Text>
              <Text className="text-center text-sm leading-normal text-foreground-muted">
                {projectEmptyState.detail}
              </Text>
              {Platform.OS === "android" ? (
                <>
                  <View>
                    <Button
                      label={
                        catalogState.hasReadyEnvironment ? gt`Add new project` : gt`Add environment`
                      }
                      tone="primary"
                      onPress={() =>
                        catalogState.hasReadyEnvironment
                          ? navigation.dispatch(StackActions.push("AddProject"))
                          : navigation.navigate("ConnectionsNew")
                      }
                    />
                  </View>
                  {canStartScratch ? (
                    <View>
                      <Button
                        label={gt`Start without a project`}
                        tone="secondary"
                        onPress={() => void startScratch()}
                      />
                    </View>
                  ) : null}
                </>
              ) : !catalogState.hasReadyEnvironment ? (
                <View className="mt-1">
                  <Button
                    label={t("Add environment")}
                    tone="primary"
                    onPress={() => navigation.navigate("ConnectionsNew")}
                  />
                </View>
              ) : (
                <>
                  <View className="mt-1">
                    <Button
                      label={t("Add new project")}
                      tone="primary"
                      onPress={() => navigation.dispatch(StackActions.push("AddProject"))}
                    />
                  </View>
                  {canStartScratch ? (
                    <View>
                      <Button
                        label={gt`Start without a project`}
                        tone="secondary"
                        onPress={() => void startScratch()}
                      />
                    </View>
                  ) : null}
                </>
              )}
            </View>
          ) : visibleScopes.length === 0 ? (
            <View className="items-center gap-2 px-6 py-8">
              <Text className="text-center text-lg font-t3-bold text-foreground">
                {t("No matching projects")}
              </Text>
              <Text className="text-center text-sm leading-normal text-foreground-muted">
                {t("Try a different project name or workspace path.")}
              </Text>
            </View>
          ) : (
            <View
              collapsable={false}
              className={
                Platform.OS === "android"
                  ? "overflow-hidden rounded-[28px] bg-grouped-card"
                  : "overflow-hidden rounded-[24px] bg-grouped-card"
              }
            >
              {visibleScopes.map((scope, scopeIndex) => {
                const hasMultipleProjects = scope.projects.length > 1;
                const selectionTarget = getProjectScopeSelectionTarget(
                  scope,
                  lockedEnvironmentId ?? selectedEnvironmentId,
                  connectedEnvironmentIds,
                );
                if (Platform.OS === "android") {
                  return (
                    <NavigationRow
                      className="bg-grouped-card"
                      key={scope.key}
                      title={formatProjectDisplayName(scope.title, capitalizeProjectNames)}
                      subtitle={
                        hasMultipleProjects
                          ? gt`${plural(
                              { count: scope.projects.length },
                              {
                                other: part`${{ count: scope.projects.length }} workspaces`,
                              },
                            )}`
                          : selectionTarget.workspaceRoot
                      }
                      subtitleNumberOfLines={1}
                      subtitleEllipsizeMode="middle"
                      disabled={reservedDestinationProject !== null}
                      onPress={() => chooseProject(selectionTarget)}
                      leading={
                        <ProjectFavicon
                          environmentId={scope.representative.environmentId}
                          projectId={scope.representative.id}
                          faviconPath={scope.representative.faviconPath}
                          projectIcon={scope.representative.projectIcon}
                          size={24}
                          projectTitle={scope.title}
                          workspaceConfig={scope.representative.workspaceConfig}
                          workspaceRoot={scope.representative.workspaceRoot}
                          fallbackProjects={groupIconFallbacks(
                            scope.projects,
                            scope.representative,
                          )}
                        />
                      }
                    />
                  );
                }
                return (
                  <View
                    key={scope.key}
                    className={cn(scopeIndex > 0 && "border-t border-border-subtle")}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={scope.title}
                      disabled={reservedDestinationProject !== null}
                      onPress={() => chooseProject(selectionTarget)}
                      className="flex-row items-center gap-3 bg-grouped-card px-4 py-3.5"
                    >
                      <View className="h-7 w-7 items-center justify-center">
                        <ProjectFavicon
                          environmentId={scope.representative.environmentId}
                          projectId={scope.representative.id}
                          faviconPath={scope.representative.faviconPath}
                          projectIcon={scope.representative.projectIcon}
                          size={20}
                          projectTitle={scope.title}
                          workspaceConfig={scope.representative.workspaceConfig}
                          workspaceRoot={scope.representative.workspaceRoot}
                          fallbackProjects={groupIconFallbacks(
                            scope.projects,
                            scope.representative,
                          )}
                        />
                      </View>
                      <View className="min-w-0 flex-1">
                        <ProjectLabel
                          name={scope.title}
                          project={scope.representative}
                          textClassName="text-base font-t3-bold text-foreground"
                        />
                        <Text
                          className="text-xs leading-snug text-foreground-muted"
                          ellipsizeMode="middle"
                          numberOfLines={1}
                        >
                          {hasMultipleProjects
                            ? gt`${plural(
                                { count: scope.projects.length },
                                {
                                  other: part`${{ count: scope.projects.length }} workspaces`,
                                },
                              )}`
                            : selectionTarget.workspaceRoot}
                        </Text>
                      </View>
                      <SymbolView
                        name="chevron.right"
                        size={14}
                        tintColorClassName="accent-chevron"
                        type="monochrome"
                      />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
