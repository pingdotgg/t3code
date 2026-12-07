import { isDraftThreadRoute } from "./thread-route-state";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages, plural, part } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import {
  StackActions,
  useFocusEffect,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { resolveEnvironmentMachineKind, type EnvironmentId } from "@t3tools/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { useProjects, useServerConfigs } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { retargetSavedNewTaskDraft } from "../../state/use-composer-drafts";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import type { WorkspaceState } from "../../state/workspaceModel";
import type { MessageResolver } from "../../i18n/messages";
import { useWorkspaceState } from "../../state/workspace";

import { useIncomingShare } from "../sharing/IncomingShareProvider";
import { useNewTaskFlow } from "./new-task-flow-provider";
import { resolveNewTaskScratchOption } from "./new-task-project-selection";
import { orderNewTaskProjectsByRecency } from "./newTaskProjectOrder";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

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
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle ?? undefined}
      hideBottomBorder
      onClose={props.onClose}
      confirm={{
        label: gt`Done`,
        onPress: props.onConfirm,
      }}
    />
  );
}

export function NewTaskRouteScreen({ route }: StaticScreenProps<NewTaskRouteParams | undefined>) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const {
    projectScopes,
    selectedEnvironmentId,
    selectedProject,
    isScratchDraft,
    threads: threadShells,
    setProject,
  } = useNewTaskFlow();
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
  const listScopes = pickableProjectGroups(projectScopes).filter(
    (scope) =>
      !scope.projects.every((project) =>
        isScratchProject(project, serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot),
      ),
  );
  const resumedDestinationKeyRef = useRef<string | null>(null);
  const reservedDestinationProject = incomingShare?.destination
    ? (projects.find(
        (project) =>
          project.environmentId === incomingShare.destination?.environmentId &&
          project.id === incomingShare.destination?.projectId,
      ) ?? null)
    : null;
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const [chosenEnvironmentId, setChosenEnvironmentId] = useState<EnvironmentId | null>(null);
  const activeEnvironmentId =
    chosenEnvironmentId &&
    connectedEnvironments.some((environment) => environment.environmentId === chosenEnvironmentId)
      ? chosenEnvironmentId
      : (selectedEnvironmentId ?? connectedEnvironments[0]?.environmentId ?? null);
  const connectedEnvironmentIds = new Set(
    connectedEnvironments
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
  );
  const visibleProjects = orderNewTaskProjectsByRecency({
    scopes: listScopes,
    threads: threadShells ?? [],
    activeEnvironmentId,
    connectedEnvironmentIds,
  });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, {
    reportFailure: false,
  });
  const scratchOption =
    reservedDestinationProject === null
      ? resolveNewTaskScratchOption({
          environments: connectedEnvironments,
          serverConfigs,
          selectedEnvironmentId: activeEnvironmentId,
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
    void selectProject(project);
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

  const goBack = () => {
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.getParent()?.goBack();
  };
  const handleConfirm = () => {
    if (reservedDestinationProject !== null) {
      goBack();
      return;
    }
    if (activeEnvironmentId !== null && selectedProject?.environmentId !== activeEnvironmentId) {
      const firstProject = visibleProjects[0]?.target;
      if (firstProject) {
        chooseProject(firstProject);
        return;
      }
      if (canStartScratch) {
        void startScratch();
        return;
      }
    }
    goBack();
  };
  const isScratchSelected =
    isScratchDraft === true &&
    (activeEnvironmentId === null || selectedProject?.environmentId === activeEnvironmentId);
  const showScratchRow = scratchOption !== null && visibleProjects.length > 0;
  const cardRadiusClass = Platform.OS === "android" ? "rounded-[28px]" : "rounded-[24px]";

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <NewTaskHeader
        title={screenTitle}
        subtitle={incomingShareSubtitle}
        onClose={goBack}
        onConfirm={handleConfirm}
      />

      <ScreenContent>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          className="flex-1"
          contentContainerStyle={{
            gap: 12,
            paddingBottom:
              Platform.OS === "ios"
                ? insets.bottom > 0
                  ? 12
                  : 16
                : Math.max(insets.bottom, 18) + 18,
            paddingHorizontal: Platform.OS === "android" ? 16 : 20,
            paddingTop: Platform.OS === "android" ? 12 : 8,
            ...(Platform.OS === "android" && visibleProjects.length === 0
              ? { flexGrow: 1, justifyContent: "center" as const }
              : {}),
          }}
        >
          {connectedEnvironments.length > 0 ? (
            <View className="flex-row flex-wrap items-center gap-2 pb-1">
              {connectedEnvironments.map((environment) => {
                const isSelectedEnv = activeEnvironmentId === environment.environmentId;
                const isConnectedEnv = environment.connectionState === "connected";
                const envLabel = environment.environmentLabel ?? gt`Environment`;
                const envServerConfig = serverConfigs.get(environment.environmentId);
                return (
                  <Pressable
                    key={String(environment.environmentId)}
                    accessibilityRole="button"
                    accessibilityLabel={envLabel}
                    accessibilityState={{ selected: isSelectedEnv }}
                    onPress={() => setChosenEnvironmentId(environment.environmentId)}
                    className={cn(
                      "flex-row items-center gap-2 rounded-full px-3.5 py-2 active:opacity-70",
                      isSelectedEnv && "bg-grouped-card",
                    )}
                  >
                    {isSelectedEnv ? (
                      <View
                        className={cn(
                          "size-1.5 rounded-full",
                          isConnectedEnv ? "bg-adaptive-emerald-600-400" : "bg-danger-foreground",
                        )}
                      />
                    ) : null}
                    <EnvironmentMachineSymbol
                      kind={resolveEnvironmentMachineKind(
                        envServerConfig?.environment ? envServerConfig : null,
                      )}
                      size={14}
                      tintColorClassName={isSelectedEnv ? "accent-icon" : "accent-icon-muted"}
                    />
                    <Text
                      className={cn(
                        "text-sm",
                        isSelectedEnv ? "font-t3-medium text-foreground" : "text-foreground-muted",
                      )}
                      numberOfLines={1}
                    >
                      {envLabel}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {visibleProjects.length === 0 ? (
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
              {!catalogState.hasReadyEnvironment ? (
                <View className="mt-1">
                  <Button
                    label={gt`Add environment`}
                    tone="primary"
                    onPress={() => navigation.navigate("ConnectionsNew")}
                  />
                </View>
              ) : (
                <>
                  <View className="mt-1">
                    <Button
                      label={gt`Add new project`}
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
          ) : (
            <View className="gap-2">
              <View className="flex-row items-center justify-between px-1">
                <Text className="text-[13px] font-t3-medium text-foreground-muted">
                  <T>Projects</T>
                </Text>
                {catalogState.hasReadyEnvironment ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Add project`}
                    hitSlop={8}
                    onPress={() => navigation.dispatch(StackActions.push("AddProject"))}
                    className="items-center justify-center active:opacity-60"
                  >
                    <SymbolView
                      name="plus"
                      size={14}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                  </Pressable>
                ) : null}
              </View>
              <View
                collapsable={false}
                className={cn(
                  "overflow-hidden border border-border-subtle bg-grouped-card",
                  cardRadiusClass,
                )}
              >
                {showScratchRow ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`No project`}
                    accessibilityState={{ selected: isScratchSelected }}
                    disabled={!canStartScratch}
                    onPress={() => void startScratch()}
                    className={cn(
                      "min-h-[52px] flex-row items-center gap-3.5 px-4 py-3.5 active:bg-subtle",
                      !canStartScratch && "opacity-45",
                    )}
                  >
                    <SymbolView
                      name="doc"
                      size={18}
                      tintColorClassName="accent-icon"
                      type="monochrome"
                    />
                    <Text className="min-w-0 flex-1 text-[15px] text-foreground" numberOfLines={1}>
                      <T>No project</T>
                    </Text>
                    {isScratchSelected ? (
                      <SymbolView
                        name="checkmark"
                        size={15}
                        tintColorClassName="accent-icon"
                        type="monochrome"
                      />
                    ) : null}
                  </Pressable>
                ) : null}
                {visibleProjects.map((item, index) => {
                  const isSelected =
                    !isScratchSelected &&
                    selectedProject?.environmentId === item.target.environmentId &&
                    selectedProject?.id === item.target.id;
                  return (
                    <View
                      key={item.key}
                      className={cn(
                        (showScratchRow || index > 0) && "border-t border-border-subtle",
                      )}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={item.title}
                        accessibilityState={{ selected: isSelected }}
                        disabled={reservedDestinationProject !== null}
                        onPress={() => chooseProject(item.target)}
                        className="min-h-[52px] flex-row items-center gap-3.5 px-4 py-3.5 active:bg-subtle"
                      >
                        <SymbolView
                          name="folder"
                          size={18}
                          tintColorClassName="accent-icon"
                          type="monochrome"
                        />
                        <Text
                          className="min-w-0 flex-1 text-[15px] text-foreground"
                          numberOfLines={1}
                        >
                          {item.title}
                        </Text>
                        {isSelected ? (
                          <SymbolView
                            name="checkmark"
                            size={15}
                            tintColorClassName="accent-icon"
                            type="monochrome"
                          />
                        ) : null}
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            </View>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
