import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  BotIcon,
  Columns3Icon,
  PlusIcon,
  SettingsIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useState, type PointerEvent as ReactPointerEvent } from "react";

import { isElectron } from "~/env";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import { newThreadId } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import {
  deriveProviderEntriesByEnvironment,
  getDefaultProviderInstanceModel,
} from "~/providerInstances";
import {
  useDescendantSubagentShells,
  useQuietThreadProjection,
  useQuietThreadShells,
  useServerConfigs,
  waitForThreadShell,
} from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import ChatView from "../ChatView";
import { ProjectFavicon } from "../ProjectFavicon";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  buildCoordinatorThreadTitle,
  decodeProjectKeyParam,
  deriveProjectWorkerCards,
  isCoordinatorThreadTitle,
  isHardReadOnlyCoordinatorProvider,
  isThreadInProjectMembers,
  resolveCoordinatorProviderCandidate,
  resolveProjectCoordinatorThread,
  type CoordinatorWorkerCardModel,
} from "./coordinatorHub.logic";
import { clampCoordinatorBoardWidth, useCoordinatorHubStore } from "./coordinatorHubStore";
import { CoordinatorKanbanWall, type CoordinatorRightPaneMode } from "./CoordinatorKanbanWall";

const NO_OP_RUN_SHELL = () => {};

export function ProjectCoordinatorHubPage(props: { readonly projectKey: string }) {
  const gt = useGT();
  const navigate = useNavigate();
  const decodedProjectKey = decodeProjectKeyParam(props.projectKey);
  const projectGroups = useSidebarProjectGroups();
  const projectGroup =
    projectGroups.find(
      (candidate) =>
        candidate.projectKey === decodedProjectKey || candidate.projectKey === props.projectKey,
    ) ?? null;

  const allThreads = useQuietThreadShells();
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useServerConfigs();

  const storedBinding = useCoordinatorHubStore((state) =>
    projectGroup ? (state.coordinatorByProjectKey[projectGroup.projectKey] ?? null) : null,
  );
  const preferredProviderInstanceId = useCoordinatorHubStore(
    (state) => state.preferredProviderInstanceId,
  );
  const boardOpen = useCoordinatorHubStore((state) =>
    projectGroup ? (state.boardOpenByProjectKey[projectGroup.projectKey] ?? true) : true,
  );
  const storedBoardScope = useCoordinatorHubStore((state) =>
    projectGroup ? (state.boardScopeByProjectKey[projectGroup.projectKey] ?? null) : null,
  );
  const boardWidthPx = useCoordinatorHubStore((state) => state.boardWidthPx);

  const [rightPaneMode, setRightPaneMode] = useState<CoordinatorRightPaneMode>({ kind: "board" });
  const [creatingCoordinator, setCreatingCoordinator] = useState(false);
  const [stoppingCardId, setStoppingCardId] = useState<string | null>(null);
  const [selectedSetupInstanceId, setSelectedSetupInstanceId] = useState<string | null>(null);

  const providerEntriesByEnvironment = deriveProviderEntriesByEnvironment(
    [...providersByEnvironment.entries()].map(([environmentId, providers]) => {
      const settings = serverConfigs.get(environmentId)?.settings;
      return settings === undefined
        ? ([environmentId, providers] as const)
        : ([environmentId, providers, settings] as const);
    }),
  );

  const memberKeys = new Set(
    (projectGroup?.memberProjects ?? []).map((member) => `${member.environmentId}:${member.id}`),
  );
  const projectThreads = allThreads.filter((thread) =>
    isThreadInProjectMembers(thread, memberKeys),
  );
  const allThreadShellByKey = new Map(
    allThreads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );

  const coordinatorThread = resolveProjectCoordinatorThread({
    projectThreads,
    storedBinding,
    providerEntriesByEnvironment,
  });
  const coordinatorRef = coordinatorThread
    ? scopeThreadRef(coordinatorThread.environmentId, coordinatorThread.id)
    : null;
  const coordinatorProjection = useQuietThreadProjection(coordinatorRef)?.projection ?? null;
  const descendantSubagents = useDescendantSubagentShells(coordinatorRef);

  const primaryProject = projectGroup?.memberProjects[0] ?? null;
  const targetEnvironmentId =
    coordinatorThread?.environmentId ?? primaryProject?.environmentId ?? null;
  const canOperate = useEnvironmentScope(targetEnvironmentId, AuthOrchestrationOperateScope);

  const environmentProviders = targetEnvironmentId
    ? (providersByEnvironment.get(targetEnvironmentId) ?? [])
    : [];
  const environmentSettings =
    (targetEnvironmentId ? serverConfigs.get(targetEnvironmentId)?.settings : undefined) ??
    DEFAULT_SERVER_SETTINGS;
  const providerCandidate = resolveCoordinatorProviderCandidate({
    providers: environmentProviders,
    settings: environmentSettings,
    projectId: primaryProject?.id ?? null,
    preferredInstanceId: selectedSetupInstanceId ?? preferredProviderInstanceId,
  });

  const activeCoordinatorProviderEntry =
    coordinatorThread !== null
      ? providerEntriesByEnvironment
          .get(coordinatorThread.environmentId)
          ?.get(coordinatorThread.modelSelection.instanceId)
      : undefined;
  const activeCoordinatorIsHardReadOnly = isHardReadOnlyCoordinatorProvider(
    activeCoordinatorProviderEntry,
  );

  const dispatchedCards = deriveProjectWorkerCards({
    scope: "coordinator",
    coordinatorThread,
    coordinatorProjection,
    descendantSubagents,
    projectThreads,
    allThreadShellByKey,
  });
  const allProjectCards = deriveProjectWorkerCards({
    scope: "project",
    coordinatorThread,
    coordinatorProjection,
    descendantSubagents,
    projectThreads,
    allThreadShellByKey,
  });

  const effectiveBoardScope =
    storedBoardScope ?? (dispatchedCards.length > 0 ? "coordinator" : "project");
  const visibleCards = effectiveBoardScope === "coordinator" ? dispatchedCards : allProjectCards;

  const createThreadCommand = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const interruptTurnCommand = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });

  const selectableProjectRootThreads = projectThreads
    .filter(
      (thread) =>
        thread.deletedAt === null &&
        thread.archivedAt === null &&
        thread.lineage.parentThreadId === null,
    )
    .toSorted((left, right) => {
      const leftCoord = isCoordinatorThreadTitle(left.title) ? 0 : 1;
      const rightCoord = isCoordinatorThreadTitle(right.title) ? 0 : 1;
      if (leftCoord !== rightCoord) return leftCoord - rightCoord;
      return right.updatedAt.localeCompare(left.updatedAt);
    });

  const openThreadInMainView = (threadRef: ScopedThreadRef) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const handleCreateCoordinatorThread = async (explicitInstanceId?: string) => {
    if (!projectGroup || !primaryProject || creatingCoordinator || !canOperate) return;
    const requestedInstanceId =
      explicitInstanceId ??
      selectedSetupInstanceId ??
      providerCandidate.selectedEntry?.instanceId ??
      null;
    const modelSelection =
      requestedInstanceId !== null
        ? (() => {
            const selectedEntry = providerCandidate.entries.find(
              (entry) => entry.instanceId === requestedInstanceId,
            );
            const slug = selectedEntry
              ? getDefaultProviderInstanceModel(environmentProviders, selectedEntry.instanceId)
              : undefined;
            return selectedEntry && slug
              ? { instanceId: selectedEntry.instanceId, model: slug }
              : providerCandidate.defaultModelSelection;
          })()
        : providerCandidate.defaultModelSelection;

    if (!modelSelection) {
      toastManager.add({
        type: "error",
        title: gt`No enabled provider available`,
        description: gt`Enable Antigravity or another provider in Settings → Providers first.`,
      });
      return;
    }

    setCreatingCoordinator(true);
    const threadId = newThreadId();
    const result = await createThreadCommand({
      environmentId: primaryProject.environmentId,
      input: {
        threadId,
        projectId: primaryProject.id,
        title: buildCoordinatorThreadTitle(projectGroup.displayName),
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      },
    });
    if (result._tag === "Success") {
      const nextRef = scopeThreadRef(primaryProject.environmentId, threadId);
      useCoordinatorHubStore.getState().setProjectCoordinator(projectGroup.projectKey, nextRef);
      useCoordinatorHubStore.getState().setPreferredProviderInstanceId(modelSelection.instanceId);
      await waitForThreadShell(nextRef, 4_000);
      setRightPaneMode({ kind: "board" });
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not start Coordinator thread`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
    setCreatingCoordinator(false);
  };

  const handleStopWorker = async (card: CoordinatorWorkerCardModel) => {
    if (!card.threadRef || stoppingCardId !== null || !canOperate) return;
    setStoppingCardId(card.id);
    const result = await interruptTurnCommand({
      environmentId: card.threadRef.environmentId,
      input: { threadId: card.threadRef.threadId },
    });
    setStoppingCardId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not stop worker`,
      });
    }
  };

  const handleBindExistingThread = (threadKeyValue: string | null) => {
    if (!projectGroup || !threadKeyValue) return;
    const matched = selectableProjectRootThreads.find(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === threadKeyValue,
    );
    if (!matched) return;
    useCoordinatorHubStore
      .getState()
      .setProjectCoordinator(
        projectGroup.projectKey,
        scopeThreadRef(matched.environmentId, matched.id),
      );
    setRightPaneMode({ kind: "board" });
  };

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = boardWidthPx;
    const ownerWindow = event.currentTarget.ownerDocument.defaultView ?? window;
    const onMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      useCoordinatorHubStore
        .getState()
        .setBoardWidthPx(clampCoordinatorBoardWidth(startWidth + delta));
    };
    const onUp = () => {
      ownerWindow.removeEventListener("pointermove", onMove);
      ownerWindow.removeEventListener("pointerup", onUp);
      ownerWindow.removeEventListener("pointercancel", onUp);
    };
    ownerWindow.addEventListener("pointermove", onMove);
    ownerWindow.addEventListener("pointerup", onUp);
    ownerWindow.addEventListener("pointercancel", onUp);
  };

  const hubParentPanel: SideChatParentPanel | null =
    coordinatorRef !== null
      ? {
          hostRef: coordinatorRef,
          openToolDiff: () => {
            setRightPaneMode({ kind: "diff", workerRef: coordinatorRef });
          },
          runShellCommand: NO_OP_RUN_SHELL,
        }
      : null;

  const contentArea = workspaceAreaProps(
    "coordinator",
    1,
    projectGroup ? gt`${{ project: projectGroup.displayName }} Coordinator` : gt`Coordinator`,
  );

  if (projectGroup === null) {
    return (
      <SidebarInset
        {...contentArea}
        role="main"
        className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
      >
        <WorkspacePageHeader electron={isElectron} />
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              <T>Project not found</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>This project is unavailable or archived on the connected environments.</T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button render={<Link to="/" />} size="sm">
              <T>Back home</T>
            </Button>
          </EmptyContent>
        </Empty>
      </SidebarInset>
    );
  }

  const selectableProviders = providerCandidate.entries.filter(
    (entry) => entry.enabled && entry.isAvailable,
  );
  const setupInstanceId =
    selectedSetupInstanceId ?? providerCandidate.selectedEntry?.instanceId ?? "";

  return (
    <SidebarInset
      {...contentArea}
      role="main"
      data-testid="project-coordinator-hub"
      className="flex h-svh min-h-0 flex-col overflow-hidden overscroll-y-none md:h-dvh"
    >
      <WorkspacePageHeader
        electron={isElectron}
        className="border-b border-border/70 bg-background/95"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2 [-webkit-app-region:no-drag]">
          <ProjectFavicon
            project={projectGroup}
            fallbackProjects={groupIconFallbacks(projectGroup.memberProjects, projectGroup)}
            className="size-4 shrink-0"
          />
          <h1
            className="min-w-0 truncate text-sm font-semibold text-foreground"
            dir={textDirection(projectGroup.displayName)}
          >
            {projectGroup.displayName}
          </h1>
          <Badge size="sm" variant="secondary">
            <T>Coordinator</T>
          </Badge>

          {coordinatorThread !== null ? (
            <SharedTooltipTrigger
              render={
                <Badge size="sm" variant={activeCoordinatorIsHardReadOnly ? "success" : "warning"}>
                  {activeCoordinatorIsHardReadOnly ? (
                    <>
                      <ShieldCheckIcon aria-hidden />
                      <T>Read-only lock</T>
                    </>
                  ) : (
                    <>
                      <ShieldAlertIcon aria-hidden />
                      <T>Soft mode</T>
                    </>
                  )}
                </Badge>
              }
              label={
                activeCoordinatorIsHardReadOnly
                  ? gt`Running on a dedicated Coordinator provider instance with read-only tool lock.`
                  : gt`Switch this Coordinator to a dedicated Antigravity Coordinator or Claude Coordinator instance in Settings → Providers for hard read-only isolation.`
              }
              side="bottom"
            />
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
          {selectableProjectRootThreads.length > 0 ? (
            <div className="hidden w-52 sm:block">
              <Select
                value={coordinatorRef ? scopedThreadKey(coordinatorRef) : null}
                onValueChange={handleBindExistingThread}
              >
                <SelectTrigger size="xs">
                  <SelectValue>
                    {coordinatorThread?.title ?? gt`Pick Coordinator thread`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {selectableProjectRootThreads.map((thread) => {
                    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
                    return (
                      <SelectItem key={key} value={key}>
                        {thread.title}
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          <SharedTooltipTrigger
            render={
              <Button
                size="xs"
                variant="outline"
                disabled={creatingCoordinator || !canOperate}
                onClick={() => void handleCreateCoordinatorThread()}
              >
                {creatingCoordinator ? <Spinner size="xs" /> : <PlusIcon aria-hidden />}
                <T>New Coordinator</T>
              </Button>
            }
            label={gt`Create a fresh Coordinator thread for ${{ project: projectGroup.displayName }}`}
            side="bottom"
          />

          {coordinatorRef !== null ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Open Coordinator in full thread view`}
                  onClick={() => openThreadInMainView(coordinatorRef)}
                >
                  <ArrowUpRightIcon aria-hidden />
                </Button>
              }
              label={gt`Open Coordinator in full thread view`}
              side="bottom"
            />
          ) : null}

          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant={boardOpen ? "secondary" : "ghost-muted"}
                aria-label={boardOpen ? gt`Hide worker board` : gt`Show worker board`}
                onClick={() =>
                  useCoordinatorHubStore
                    .getState()
                    .setBoardOpen(projectGroup.projectKey, !boardOpen)
                }
              >
                <Columns3Icon aria-hidden />
              </Button>
            }
            label={boardOpen ? gt`Hide worker board` : gt`Show worker board`}
            side="bottom"
          />
        </div>
      </WorkspacePageHeader>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {coordinatorThread !== null && coordinatorRef !== null && hubParentPanel !== null ? (
            <>
              {!activeCoordinatorIsHardReadOnly ? (
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/25 bg-warning/8 px-3 py-1.5 text-xs text-warning-foreground">
                  <span className="min-w-0 flex-1">
                    <T>
                      This Coordinator is not bound to a dedicated read-only Coordinator instance
                      yet. Add an Antigravity Coordinator instance in Providers and run the
                      read-only hook installer for hard isolation.
                    </T>
                  </span>
                  <Button
                    render={<Link to="/settings/providers" />}
                    size="micro"
                    variant="warning-outline"
                  >
                    <SettingsIcon aria-hidden />
                    <T>Provider settings</T>
                  </Button>
                </div>
              ) : null}
              <div
                data-side-chat-pane={coordinatorRef.threadId}
                className="flex min-h-0 flex-1 flex-col overflow-hidden"
              >
                <ChatView
                  key={scopedThreadKey(coordinatorRef)}
                  environmentId={coordinatorRef.environmentId}
                  threadId={coordinatorRef.threadId}
                  routeKind="server"
                  embedded={hubParentPanel}
                />
              </div>
            </>
          ) : (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6 scrollbar-gutter-both">
              <div className="flex w-full max-w-lg flex-col gap-5 rounded-xl border border-border/80 bg-card/60 p-6">
                <div className="flex items-start gap-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-background">
                    <BotIcon aria-hidden className="size-4.5 text-foreground" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <h2 className="text-base font-semibold text-foreground">
                      <T>
                        Launch Coordinator for <Var>{projectGroup.displayName}</Var>
                      </T>
                    </h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      <T>
                        Your project Coordinator only plans, talks with you, dispatches parallel
                        workers in isolated worktrees, and reviews results, without editing code
                        directly.
                      </T>
                    </p>
                  </div>
                </div>

                <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-background/70 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      <T>Coordinator provider instance</T>
                    </span>
                    <Badge
                      size="sm"
                      variant={providerCandidate.isHardReadOnly ? "success" : "warning"}
                    >
                      {providerCandidate.isHardReadOnly ? (
                        <>
                          <ShieldCheckIcon aria-hidden />
                          <T>Hard read-only ready</T>
                        </>
                      ) : (
                        <>
                          <ShieldAlertIcon aria-hidden />
                          <T>Needs dedicated instance</T>
                        </>
                      )}
                    </Badge>
                  </div>

                  {selectableProviders.length > 0 ? (
                    <Select
                      value={setupInstanceId || null}
                      onValueChange={(value) => {
                        if (value) setSelectedSetupInstanceId(value);
                      }}
                    >
                      <SelectTrigger size="sm">
                        <SelectValue>
                          {selectableProviders.find((entry) => entry.instanceId === setupInstanceId)
                            ?.displayName ?? gt`Select provider`}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {selectableProviders.map((entry) => (
                          <SelectItem key={entry.instanceId} value={entry.instanceId}>
                            {`${entry.displayName} (${entry.instanceId})`}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      <T>No enabled providers found on this environment.</T>
                    </p>
                  )}

                  {!providerCandidate.isHardReadOnly ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-2xs text-muted-foreground">
                      <span>
                        <T>
                          Add a second Antigravity provider instance named{" "}
                          <code className="font-mono">Antigravity Coordinator</code>, then run{" "}
                          <code className="font-mono">
                            scripts/coordinator/install-antigravity-coordinator-hook.ps1
                          </code>{" "}
                          to enforce hard read-only hooks on its isolated profile.
                        </T>
                      </span>
                      <Button
                        render={<Link to="/settings/providers" />}
                        size="micro"
                        variant="outline"
                      >
                        <SettingsIcon aria-hidden />
                        <T>Open Providers</T>
                      </Button>
                    </div>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    disabled={
                      creatingCoordinator || !canOperate || selectableProviders.length === 0
                    }
                    onClick={() => void handleCreateCoordinatorThread(setupInstanceId || undefined)}
                  >
                    {creatingCoordinator ? <Spinner size="xs" /> : <PlusIcon aria-hidden />}
                    <T>Start Project Coordinator</T>
                  </Button>
                  {selectableProjectRootThreads.length > 0 ? (
                    <div className="min-w-48 flex-1">
                      <Select value={null} onValueChange={handleBindExistingThread}>
                        <SelectTrigger size="sm">
                          <SelectValue>{gt`Or bind an existing thread…`}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {selectableProjectRootThreads.map((thread) => {
                            const key = scopedThreadKey(
                              scopeThreadRef(thread.environmentId, thread.id),
                            );
                            return (
                              <SelectItem key={key} value={key}>
                                {thread.title}
                              </SelectItem>
                            );
                          })}
                        </SelectPopup>
                      </Select>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          )}
        </div>

        {boardOpen ? (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={gt`Resize worker board`}
              onPointerDown={handleResizePointerDown}
              className="hidden w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-primary/40 md:block"
            />
            <div
              className="hidden h-full min-h-0 shrink-0 md:block"
              style={{ width: `${boardWidthPx}px` }}
            >
              <CoordinatorKanbanWall
                mode={rightPaneMode}
                scope={effectiveBoardScope}
                coordinatorRef={coordinatorRef}
                cards={visibleCards}
                dispatchedCount={dispatchedCards.length}
                projectTotalCount={allProjectCards.length}
                providerEntriesByEnvironment={providerEntriesByEnvironment}
                stoppingCardId={stoppingCardId}
                canOperate={canOperate}
                parentPanel={hubParentPanel}
                onScopeChange={(scope) =>
                  useCoordinatorHubStore.getState().setBoardScope(projectGroup.projectKey, scope)
                }
                onModeChange={setRightPaneMode}
                onOpenMainView={openThreadInMainView}
                onStopWorker={(card) => void handleStopWorker(card)}
              />
            </div>
          </>
        ) : null}
      </div>
    </SidebarInset>
  );
}
