import {
  scopeProjectRef,
  scopedProjectKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  Building2Icon,
  ChevronsUpDownIcon,
  LayoutDashboardIcon,
  PlusIcon,
  SettingsIcon,
  SquarePenIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../components/ui/select";
import { Separator } from "../components/ui/separator";
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../components/ui/sidebar";
import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import { useClientSettings } from "../hooks/useSettings";
import { useVisibleThreadShells } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  isThreadRoutePathname,
} from "../threadRoutes";
import { McpAppPagesSidebarGroup } from "../mcpAppPages/McpAppPagesSidebarGroup";
import { usePrimaryUiSurfaces } from "../uiSurfaces";
import { PlanaLogo } from "./PlanaLogo";
import { PlanaThreadRow } from "./PlanaThreadRow";
import { populatedDraftIds } from "./planaDrafts";
import { useActiveProperty } from "./useActiveProperty";
import { useOpenPropertyOverview } from "./useOpenPropertyOverview";

function SectionHeader({
  title,
  addLabel,
  onAdd,
}: {
  title: string;
  addLabel?: string;
  onAdd?: () => void;
}): ReactNode {
  return (
    <div className="flex items-center justify-between px-2 py-1">
      <h2 className="text-xs font-medium text-muted-foreground">{title}</h2>
      {onAdd && addLabel ? (
        <Button aria-label={addLabel} onClick={onAdd} size="icon-xs" type="button" variant="ghost">
          <PlusIcon className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}

const CONVERSATION_ROW_LIMIT = 20;

type SidebarThread = ReturnType<typeof useVisibleThreadShells>[number];

/* oxlint-disable t3code/no-untranslated-copy -- Plana Swedish domain labels */
function DraftRow({
  draftId,
  active,
  onOpen,
}: {
  draftId: DraftId;
  active: boolean;
  onOpen: (draftId: DraftId) => void;
}): ReactNode {
  const prompt = useComposerDraftStore((store) => store.draftsByThreadKey[draftId]?.prompt ?? "");
  const title = prompt.trim().split("\n")[0] || "Utkast";
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={active} onClick={() => onOpen(draftId)}>
        <SquarePenIcon className="size-4" />
        <span className="flex-1 truncate">{title}</span>
        <Badge size="sm" variant="outline">
          Utkast
        </Badge>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function ConversationList({
  threads,
  draftIds,
  projectCwd,
  pathname,
  emptyLabel,
  onOpenThread,
  onOpenDraft,
}: {
  threads: ReadonlyArray<SidebarThread>;
  draftIds: ReadonlyArray<DraftId>;
  projectCwd: string | null;
  pathname: string;
  emptyLabel?: string;
  onOpenThread: (ref: ScopedThreadRef) => void;
  onOpenDraft: (draftId: DraftId) => void;
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  if (threads.length === 0 && draftIds.length === 0) {
    return emptyLabel ? (
      <p className="px-2 py-1 text-xs text-muted-foreground">{emptyLabel}</p>
    ) : null;
  }
  const visibleThreads = expanded ? threads : threads.slice(0, CONVERSATION_ROW_LIMIT);
  return (
    <>
      {draftIds.map((draftId) => (
        <DraftRow
          active={pathname === `/draft/${draftId}`}
          draftId={draftId}
          key={draftId}
          onOpen={onOpenDraft}
        />
      ))}
      {visibleThreads.map((thread) => {
        const ref = scopeThreadRef(thread.environmentId, thread.id);
        return (
          <PlanaThreadRow
            isActive={isThreadRoutePathname(pathname, ref)}
            key={`${thread.environmentId}:${thread.id}`}
            onOpen={() => onOpenThread(ref)}
            projectCwd={projectCwd}
            thread={thread}
          />
        );
      })}
      {threads.length > CONVERSATION_ROW_LIMIT ? (
        <SidebarMenuItem>
          <SidebarMenuButton onClick={() => setExpanded((value) => !value)}>
            <span className="flex-1 truncate text-muted-foreground">
              {expanded ? "Visa färre" : `Visa alla (${threads.length})`}
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : null}
    </>
  );
}

export function PlanaSidebar(): ReactNode {
  const gt = useGT();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { activeProperty, activePropertyRef, isPropertyOverview, properties, scratchProjectKeys } =
    useActiveProperty();
  const threads = useVisibleThreadShells();
  const handleNewThread = useNewThreadHandler();
  const threadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const devVisible = usePrimaryUiSurfaces().visible("dev");
  const openOverview = useOpenPropertyOverview();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId, startScratchThread } = useScratchProject();
  const scratchTargetEnvironmentId = scratchEnvironmentId(primaryEnvironmentId);

  const closeMobileSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };

  const openPortfolio = () => {
    closeMobileSidebar();
    void navigate({ to: "/" });
  };

  const openPropertyOverview = (project: EnvironmentProject) => {
    closeMobileSidebar();
    openOverview(project);
  };

  const startNewPropertyThread = () => {
    closeMobileSidebar();
    if (activePropertyRef) {
      void handleNewThread(activePropertyRef);
    } else {
      void navigate({ to: "/" });
    }
  };

  const startGeneralConversation = () => {
    closeMobileSidebar();
    if (scratchTargetEnvironmentId !== null) {
      void startScratchThread(scratchTargetEnvironmentId);
    }
  };

  const openThread = (ref: ScopedThreadRef) => {
    closeMobileSidebar();
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  const propertyThreads = activeProperty
    ? sortThreads(
        threads.filter(
          (thread) =>
            thread.environmentId === activeProperty.environmentId &&
            thread.projectId === activeProperty.id,
        ),
        threadSortOrder,
      )
    : [];

  const generalThreads =
    activeProperty === null
      ? sortThreads(
          threads.filter((thread) =>
            scratchProjectKeys.has(
              scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
            ),
          ),
          threadSortOrder,
        )
      : [];

  const draftProjectKeys = activeProperty
    ? new Set([scopedProjectKey(scopeProjectRef(activeProperty.environmentId, activeProperty.id))])
    : scratchProjectKeys;
  const draftIds = useComposerDraftStore(
    useShallow((store) => populatedDraftIds(store, draftProjectKeys)),
  );

  const openDraft = (draftId: DraftId) => {
    closeMobileSidebar();
    void navigate({ to: "/draft/$draftId", params: buildDraftThreadRouteParams(draftId) });
  };

  const isPortfolioHome = pathname === "/";
  const listedDraftActive = draftIds.some((draftId) => pathname === `/draft/${draftId}`);
  const activePropertyKey = activeProperty
    ? scopedProjectKey(scopeProjectRef(activeProperty.environmentId, activeProperty.id))
    : null;

  return (
    <>
      <div className="relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3">
        <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)+1px-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
          <SidebarTrigger
            variant="ghost"
            className="relative top-auto translate-y-0"
            aria-label={gt`Toggle main sidebar`}
          />
        </div>
        <div className="relative z-10 flex h-8 min-w-0 flex-1 items-center md:ml-[var(--workspace-titlebar-content-left)]">
          <button
            aria-label="Plana, alla fastigheter"
            className="flex cursor-pointer items-center rounded-md px-1 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={openPortfolio}
            type="button"
          >
            <PlanaLogo className="h-4 w-auto shrink-0 text-foreground" />
          </button>
        </div>
      </div>

      {activeProperty ? (
        <>
          <div className="flex flex-col gap-1 px-2 pb-2">
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton onClick={openPortfolio}>
                  <ArrowLeftIcon className="size-4" />
                  <span className="flex-1 truncate">Alla fastigheter</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>

            <Select
              onValueChange={(value) => {
                const next = properties.find(
                  (project) =>
                    scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === value,
                );
                if (next) openPropertyOverview(next);
              }}
              value={scopedProjectKey(
                scopeProjectRef(activeProperty.environmentId, activeProperty.id),
              )}
            >
              <SelectTrigger
                aria-label="Byt fastighet"
                className="w-full"
                icon={<ChevronsUpDownIcon className="size-4" />}
                variant="ghost"
              >
                <span className="grid min-w-0 flex-1">
                  <span className="truncate text-sm font-medium text-foreground">
                    {activeProperty.title}
                  </span>
                  {devVisible ? (
                    <span className="truncate text-xs text-muted-foreground">
                      {activeProperty.workspaceRoot}
                    </span>
                  ) : null}
                </span>
              </SelectTrigger>
              <SelectPopup>
                {properties.map((project) => {
                  const key = scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
                  return (
                    <SelectItem key={key} value={key}>
                      {project.title}
                    </SelectItem>
                  );
                })}
              </SelectPopup>
            </Select>

            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  isActive={isPropertyOverview && !listedDraftActive}
                  onClick={() => openPropertyOverview(activeProperty)}
                >
                  <LayoutDashboardIcon className="size-4" />
                  <span className="flex-1 truncate">Översikt</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </div>

          <div className="px-2">
            <Separator />
          </div>

          <SidebarContent>
            <SidebarGroup>
              <SectionHeader addLabel="Nytt samtal" onAdd={startNewPropertyThread} title="Samtal" />
              <SidebarMenu>
                <ConversationList
                  draftIds={draftIds}
                  emptyLabel="Inga samtal ännu"
                  key={activePropertyKey}
                  onOpenDraft={openDraft}
                  onOpenThread={openThread}
                  pathname={pathname}
                  projectCwd={activeProperty.workspaceRoot}
                  threads={propertyThreads}
                />
              </SidebarMenu>
            </SidebarGroup>
          </SidebarContent>
        </>
      ) : (
        <>
          <div className="flex flex-col gap-1 px-2 pb-2">
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton isActive={isPortfolioHome} onClick={openPortfolio}>
                  <Building2Icon className="size-4" />
                  <span className="flex-1 truncate">Fastigheter</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              {scratchTargetEnvironmentId !== null ? (
                <SidebarMenuItem>
                  <SidebarMenuButton
                    isActive={pathname.startsWith("/draft/") && !listedDraftActive}
                    onClick={startGeneralConversation}
                  >
                    <SquarePenIcon className="size-4" />
                    <span className="flex-1 truncate">Ny konversation</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ) : null}
            </SidebarMenu>
          </div>

          <div className="px-2">
            <Separator />
          </div>

          <SidebarContent>
            <McpAppPagesSidebarGroup onNavigate={closeMobileSidebar} />

            {properties.length > 0 ? (
              <SidebarGroup>
                <SectionHeader title="Fastigheter" />
                <SidebarMenu>
                  {properties.map((project) => {
                    const key = scopedProjectKey(
                      scopeProjectRef(project.environmentId, project.id),
                    );
                    return (
                      <SidebarMenuItem key={key}>
                        <SidebarMenuButton onClick={() => openPropertyOverview(project)}>
                          <Building2Icon className="size-4" />
                          <span className="flex-1 truncate">{project.title}</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroup>
            ) : null}

            {generalThreads.length > 0 || draftIds.length > 0 ? (
              <SidebarGroup>
                <SectionHeader
                  {...(scratchTargetEnvironmentId !== null
                    ? { addLabel: "Ny konversation", onAdd: startGeneralConversation }
                    : {})}
                  title="Konversationer"
                />
                <SidebarMenu>
                  <ConversationList
                    draftIds={draftIds}
                    onOpenDraft={openDraft}
                    onOpenThread={openThread}
                    pathname={pathname}
                    projectCwd={null}
                    threads={generalThreads}
                  />
                </SidebarMenu>
              </SidebarGroup>
            ) : null}
          </SidebarContent>
        </>
      )}

      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={pathname.startsWith("/settings")}
              onClick={closeMobileSidebar}
              render={<Link to="/settings/general" />}
            >
              <SettingsIcon className="size-4" />
              <span>Inställningar</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </>
  );
}
/* oxlint-enable t3code/no-untranslated-copy */
