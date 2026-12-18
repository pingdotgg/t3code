import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { plainErrorSentence } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import {
  isStudioProject,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useRouter, useRouterState } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  LayersIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";

import { SidebarCompactTooltip } from "~/adaptiveSidebar/adaptiveSidebar";
import { ProjectFavicon } from "~/components/ProjectFavicon";
import { Collapsible, CollapsiblePanel } from "~/components/ui/collapsible";
import { MenuItem } from "~/components/ui/menu";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "~/components/ui/sidebar";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  SIDEBAR_MENU_SCOPE,
  SIDEBAR_SECTION_GAP,
  SIDEBAR_SECTION_HEADER_GAP,
} from "~/sidebarMetrics/sidebarMetrics";
import { SidebarProjectRow } from "~/sidebarProjects/SidebarProjectRow";
import {
  SidebarSectionHeader,
  SidebarSectionHeaderAction,
} from "~/sidebarProjects/SidebarSectionHeader";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

const SIDEBAR_STUDIOS_OPEN_STORAGE_KEY = "cue:sidebar-studios-open";

export function SidebarStudiosSection({ loaded }: { readonly loaded: boolean }) {
  const gt = useGT();
  const router = useRouter();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { isMobile, setOpenMobile } = useSidebar();
  const handleNewThread = useNewThreadHandler();
  const updateProject = useAtomCommand(projectEnvironment.update);
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });
  const [open, setOpen] = useLocalStorage(SIDEBAR_STUDIOS_OPEN_STORAGE_KEY, true, Schema.Boolean);

  const projects = useProjects();
  const threads = useVisibleThreadShells();

  const studios = projects
    .filter((project) => project.archivedAt == null && isStudioProject(project))
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  const openStudiosHome = (create = false) => {
    if (isMobile) setOpenMobile(false);
    void router.navigate({
      to: "/studios",
      search: create ? { create: true } : {},
    });
  };

  const openStudio = (
    environmentId: EnvironmentId,
    mainThreadId: ThreadId,
    tab?: "studio-threads" | "studio-context",
  ) => {
    if (isMobile) setOpenMobile(false);
    const ref = scopeThreadRef(environmentId, mainThreadId);
    useRightPanelStore.getState().openStudioWorkspace(ref, tab);
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
    });
  };

  const archiveStudio = (environmentId: EnvironmentId, projectId: ProjectId) => {
    void updateProject({
      environmentId,
      input: {
        projectId,
        archived: true,
      },
    });
  };

  const convertBackToProject = (environmentId: EnvironmentId, projectId: ProjectId) => {
    void updateProject({
      environmentId,
      input: {
        projectId,
        studioMainThreadId: null,
      },
    });
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Converted back to a regular project`,
        description: gt`All threads and files were kept.`,
      }),
    );
  };

  const handleDeleteStudio = async (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    title: string,
  ) => {
    const studioThreadCount = threads.filter(
      (thread) => thread.environmentId === environmentId && thread.projectId === projectId,
    ).length;
    const confirmText = [
      gt`Delete Studio "${{ title }}"?`,
      studioThreadCount > 0
        ? gt`This removes the Studio and its ${{ count: studioThreadCount }} threads from Cue. Files on disk are kept.`
        : gt`This removes the Studio from Cue. Files on disk are kept.`,
    ].join("\n");
    const api = readLocalApi();
    const confirmed = api
      ? await settlePromise(() => api.dialogs.confirm(confirmText, { variant: "destructive" }))
      : { _tag: "Success" as const, value: window.confirm(confirmText) };
    if (confirmed._tag === "Failure" || !confirmed.value) return;
    const result = await deleteProject({
      environmentId,
      input: { projectId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not delete Studio`,
          description: plainErrorSentence(squashAtomCommandFailure(result)),
        }),
      );
    }
  };

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-testid="sidebar-studios-section"
      data-sidebar-section-open={open}
    >
      <div className={SIDEBAR_SECTION_GAP}>
        <SidebarSectionHeader
          title={gt`Studios`}
          open={open}
          onToggle={() => setOpen((current) => !current)}
          testId="sidebar-studios-toggle"
          action={
            <SidebarSectionHeaderAction
              label={gt`New Studio`}
              track="sidebar.studios.new"
              onClick={() => openStudiosHome(true)}
            >
              <PlusIcon />
            </SidebarSectionHeaderAction>
          }
        />
      </div>
      {!loaded ? null : (
        <CollapsiblePanel>
          <div className={cn(SIDEBAR_SECTION_HEADER_GAP, SIDEBAR_MENU_SCOPE)}>
            <SidebarMenu>
              {studios.length > 0 ? (
                <SidebarMenuItem>
                  <SidebarCompactTooltip label={gt`All studios`}>
                    <SidebarMenuButton
                      isActive={pathname === "/studios"}
                      onClick={() => openStudiosHome(false)}
                    >
                      <LayersIcon className="size-3.5 text-muted-foreground" />
                      <span className="flex-1 truncate">
                        <T>All studios</T>
                      </span>
                    </SidebarMenuButton>
                  </SidebarCompactTooltip>
                </SidebarMenuItem>
              ) : null}

              {studios.map((studio) => {
                const mainThreadId = studio.studioMainThreadId;
                if (mainThreadId == null) return null;
                const studioThreads = threads.filter(
                  (thread) =>
                    thread.environmentId === studio.environmentId && thread.projectId === studio.id,
                );
                const activeCount = studioThreads.filter((thread) =>
                  threadRuntimeIsActive(thread.runtime),
                ).length;
                const needsInputCount = studioThreads.filter(
                  (thread) => thread.hasPendingApprovals || thread.hasPendingUserInput,
                ).length;
                const isActive = studioThreads.some(
                  (thread) => pathname === `/${thread.environmentId}/${thread.id}`,
                );

                const badge =
                  needsInputCount > 0 ? (
                    <span
                      aria-label={gt`${{ count: needsInputCount }} waiting on you`}
                      className="size-1.5 shrink-0 rounded-full bg-warning"
                    />
                  ) : activeCount > 0 ? (
                    <span
                      aria-label={gt`${{ count: activeCount }} active`}
                      className="size-1.5 shrink-0 rounded-full bg-info"
                    />
                  ) : null;

                const icon = (
                  <span className="relative flex size-4 shrink-0 items-center justify-center">
                    {studio.projectIcon || studio.faviconPath ? (
                      <ProjectFavicon project={studio} className="size-4" />
                    ) : (
                      <LayersIcon className="size-3.5 text-muted-foreground" />
                    )}
                    {badge ? (
                      <span className="absolute -top-0.5 -right-0.5 flex">{badge}</span>
                    ) : null}
                  </span>
                );

                return (
                  <SidebarMenuItem key={`${studio.environmentId}:${studio.id}`}>
                    <SidebarProjectRow
                      label={studio.title}
                      icon={icon}
                      isActive={isActive}
                      newChatLabel={gt`New thread in ${{ studio: studio.title }}`}
                      onSelect={() => openStudio(studio.environmentId, mainThreadId)}
                      onNewChat={() => {
                        if (isMobile) setOpenMobile(false);
                        void handleNewThread(scopeProjectRef(studio.environmentId, studio.id));
                      }}
                      menuLabel={gt`Actions for ${{ studio: studio.title }}`}
                      menuItems={
                        <>
                          <MenuItem
                            onClick={() =>
                              openStudio(studio.environmentId, mainThreadId, "studio-context")
                            }
                          >
                            <SlidersHorizontalIcon className="size-4" />
                            <T>Context &amp; instructions</T>
                          </MenuItem>
                          <MenuItem
                            onClick={() => convertBackToProject(studio.environmentId, studio.id)}
                          >
                            <Undo2Icon className="size-4" />
                            <T>Convert to project</T>
                          </MenuItem>
                          <MenuItem onClick={() => archiveStudio(studio.environmentId, studio.id)}>
                            <ArchiveIcon className="size-4" />
                            <T>Archive Studio</T>
                          </MenuItem>
                          <MenuItem
                            variant="destructive"
                            onClick={() =>
                              void handleDeleteStudio(studio.environmentId, studio.id, studio.title)
                            }
                          >
                            <Trash2Icon className="size-4" />
                            <T>Delete Studio</T>
                          </MenuItem>
                        </>
                      }
                    />
                  </SidebarMenuItem>
                );
              })}

              {studios.length === 0 ? (
                <SidebarMenuItem>
                  <SidebarCompactTooltip label={gt`New Studio`}>
                    <SidebarMenuButton
                      isActive={pathname === "/studios"}
                      onClick={() => openStudiosHome(true)}
                    >
                      <PlusIcon className="size-3.5 text-muted-foreground" />
                      <span className="flex-1 truncate text-muted-foreground">
                        <T>New Studio</T>
                      </span>
                    </SidebarMenuButton>
                  </SidebarCompactTooltip>
                </SidebarMenuItem>
              ) : null}
            </SidebarMenu>
          </div>
        </CollapsiblePanel>
      )}
    </Collapsible>
  );
}
