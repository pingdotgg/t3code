/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { BoxesIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { PageEmptyState } from "~/components/PageEmptyState";
import { Button } from "~/components/ui/button";
import { SidebarInset, useSidebarMobile } from "~/components/ui/sidebar";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { goalAddress, goalRows, goalsOf } from "../goals/goal";
import { GoalsSidebar } from "../goals/GoalsSidebar";
import { GoalsMain } from "../pages/GoalsPage";
import { MilestonesMain, MilestonesSidebar } from "../pages/MilestonesPage";
import { PageTopBar } from "../pages/PageTopBar";
import { StartDialog, type Pending } from "../pages/StartDialog";
import { filterWork, WorkMain, WorkSidebar, type WorkFilter } from "../pages/WorkPage";
import { ItemListContext } from "../panel/itemList";
import { milestoneRows } from "../panel/MilestoneView";
import { openWorkItemBeside } from "../panel/MoorageSurfaceContent";
import { ProductsRightPanel, projectPanelRef, useProductsPanel } from "../panel/ProjectPanel";
import { PageSidebar } from "../sidebar/PageSidebar";
import { ALL_SCOPE, type WorkScope } from "./data";
import { setFirstStart } from "./firstStart";
import { workOf, type WorkRowView } from "./model";
import { checkoutsOf, chooseScope, defaultCheckout } from "./scope";
import { lastScopeSlug, useProducts, useScope } from "./store";

function NoProjects() {
  const navigate = useNavigate();
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <PageEmptyState
        icon={<BoxesIcon />}
        title="No projects yet"
        description="Add a product and its projects, and their work shows here."
      >
        <Button size="sm" onClick={() => void navigate({ to: "/settings/products", search: {} })}>
          Open Products settings
        </Button>
      </PageEmptyState>
    </div>
  );
}

/** No list page of its own: Work opens on the scope used last. */
export function ProductsPage() {
  const slug = lastScopeSlug();
  return <Navigate to="/products/$projectSlug" params={{ projectSlug: slug }} replace />;
}

type View = "work" | "goals" | "milestones";

export function ProjectPage({
  projectSlug,
  view,
  chosen,
}: {
  readonly projectSlug: string;
  readonly view: View;
  /** The Goal or Milestone the address names. */
  readonly chosen: string | null;
}) {
  const scope = useScope(projectSlug);
  // The address of a Project that was removed, such as one in the browser's history.
  if (!scope)
    return <Navigate to="/products/$projectSlug" params={{ projectSlug: ALL_SCOPE }} replace />;
  return <ProjectPageFor key={projectSlug} scope={scope} view={view} chosen={chosen} />;
}

function ProjectPageFor({
  scope,
  view,
  chosen,
}: {
  readonly scope: WorkScope;
  readonly view: View;
  readonly chosen: string | null;
}) {
  const { project, projects, slug } = scope;
  const navigate = useNavigate();
  const [filter, setFilter] = useState<WorkFilter>("all");
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const folders = useProjects();
  const checkouts = checkoutsOf(projects, folders);
  const local = defaultCheckout(checkouts, primaryEnvironmentId);
  const { rows, allRows, milestones } = workOf(projects);
  const { handleNewThread } = useHandleNewThread();
  const panelRef = projectPanelRef(slug);
  const panel = useProductsPanel(panelRef);
  const openKey = panel.surface?.view === "work-item" ? panel.surface.key : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- this page's address names the Project, so a link, Back and Forward bring back its scope
  useEffect(() => {
    chooseScope(slug);
  }, [slug]);
  const shown = filterWork(rows, filter, query);
  const milestone = milestones.find((entry) => entry.key === chosen) ?? milestones[0] ?? null;
  const goals = goalsOf(useProducts(), scope);
  const goal =
    goals.find((entry) => goalAddress(entry) === chosen) ??
    goals.find((entry) => !entry.goal.retired) ??
    null;
  /** What the arrows of an open item walk: the list beside it. */
  const listed = {
    work: () => shown,
    goals: () => (goal ? goalRows(goal, scope) : []),
    milestones: () =>
      milestone
        ? milestoneRows(
            allRows.filter((row) => row.project.slug === milestone.project.slug),
            milestone,
            null,
          )
        : [],
  }[view]();

  // On a phone an opened item covers the page, so choosing something else has to uncover it.
  const { isMobile } = useSidebarMobile();
  const uncover = () => {
    if (isMobile) useRightPanelStore.getState().closeAllSurfaces(panelRef);
  };
  const open = (row: WorkRowView) => openWorkItemBeside(panelRef, row);
  const choose = (
    search: { view: "goals"; goal: string } | { view: "milestones"; milestone: string },
  ) => {
    uncover();
    void navigate({ to: "/products/$projectSlug", params: { projectSlug: slug }, search });
  };

  const newThread = () => {
    if (scope.product && checkouts.length === 0) setFirstStart(projects);
    else if (project && local) void handleNewThread(scopeProjectRef(local.environmentId, local.id));
    else openCommandPalette({ open: "new-thread-in" });
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <PageSidebar>
        {view === "work" ? (
          <WorkSidebar
            rows={rows}
            filter={filter}
            query={query}
            onFilter={(next) => {
              uncover();
              setFilter(next);
            }}
            onQuery={setQuery}
          />
        ) : view === "goals" ? (
          <GoalsSidebar
            goals={goals}
            chosen={goal}
            byProduct={scope.product === null}
            onChoose={(address) => choose({ view: "goals", goal: address })}
          />
        ) : (
          <MilestonesSidebar
            scope={scope}
            milestones={milestones}
            chosen={milestone}
            onChoose={(key) => choose({ view: "milestones", milestone: key })}
          />
        )}
      </PageSidebar>
      <PageTopBar scope={scope} view={view} onLeave={uncover} onNewThread={newThread} />

      <div className="relative flex min-h-0 flex-1">
        {panel.maximized ? null : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {projects.length === 0 ? (
              <NoProjects />
            ) : view === "work" ? (
              <WorkMain
                rows={rows}
                shown={shown}
                selected={openKey}
                showProject={project === null}
                onOpen={open}
              />
            ) : view === "goals" ? (
              <GoalsMain goal={goal} scope={scope} selected={openKey} onOpen={open} />
            ) : (
              <MilestonesMain
                milestone={milestone}
                panelRef={panelRef}
                selected={openKey}
                onRun={(entry) => setPending({ kind: "milestone", milestone: entry })}
              />
            )}
          </div>
        )}
        <ItemListContext value={listed}>
          <ProductsRightPanel panelRef={panelRef} />
        </ItemListContext>
      </div>

      <StartDialog
        pending={pending}
        rows={rows}
        milestones={milestones}
        onClose={() => setPending(null)}
        onPick={setPending}
      />
    </SidebarInset>
  );
}
