/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { Navigate, useNavigate, useRouter } from "@tanstack/react-router";
import { BoxesIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { PageEmptyState } from "~/components/PageEmptyState";
import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { goalAddress, goalRows, goalsOf } from "../goals/goal";
import { GoalsSidebar } from "../goals/GoalsSidebar";
import { ArtifactsMain, ArtifactsSidebar, PageArtifactPanel } from "../artifacts/ArtifactsPage";
import { filterArtifacts, projectOf, type Show } from "../artifacts/sample";
import { useArtifacts } from "../artifacts/store";
import { useArtifactsOfThread } from "../artifacts/thread/useArtifactsOfThread";
import { GoalsMain } from "../pages/GoalsPage";
import { MilestonesMain, MilestonesSidebar } from "../pages/MilestonesPage";
import { PageTopBar } from "../pages/PageTopBar";
import { StartDialog, type Pending } from "../pages/StartDialog";
import { WorkMain, WorkSidebar } from "../pages/WorkPage";
import { milestoneRows } from "../panel/milestone";
import { goalPage } from "../panel/MoorageSurfaceContent";
import { pagePanelRef, registerPageOpener } from "../panel/pageItem";
import { PageItemPanel } from "../panel/PageItemPanel";
import { useItemPlace } from "../panel/PagePanel";
import { keyOfNumber } from "../panel/workItem";
import { KIND_ICON } from "../shared/look";
import { filterWork, type WorkFilter } from "../shared/workFilter";
import { PageSidebar } from "../sidebar/PageSidebar";
import { ALL_SCOPE, type WorkScope } from "./data";
import { setFirstStart } from "./firstStart";
import { workOf, type WorkRowView } from "./model";
import type { ProjectSearch } from "./projectSearch";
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

const GONE = {
  goal: { name: "Goal", owner: "Product", others: "See the other Goals" },
  milestone: { name: "Milestone", owner: "Project", others: "See the other Milestones" },
} as const;

/** A Goal or Milestone the address names and the chosen Projects don't have. */
function GoneFromHere({
  kind,
  onOthers,
}: {
  readonly kind: keyof typeof GONE;
  readonly onOthers: () => void;
}) {
  const { name, owner, others } = GONE[kind];
  const Icon = KIND_ICON[kind];
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <PageEmptyState
        icon={<Icon />}
        title={`This ${name} is gone`}
        description={`It was removed, or it belongs to another ${owner}.`}
      >
        <Button size="sm" variant="outline" onClick={onOthers}>
          {others}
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

export function ProjectPage({
  projectSlug,
  address,
}: {
  readonly projectSlug: string;
  readonly address: ProjectSearch;
}) {
  const scope = useScope(projectSlug);
  // The address of a Project that was removed, such as one in the browser's history.
  if (!scope)
    return <Navigate to="/products/$projectSlug" params={{ projectSlug: ALL_SCOPE }} replace />;
  return <ProjectPageFor key={projectSlug} scope={scope} address={address} />;
}

/**
 * The page's open item or artifact. The address holds its number, so a link, Back and a reload all
 * find it.
 */
function useOpenItem(slug: string, address: ProjectSearch, field: "item" | "artifact") {
  const navigate = useNavigate();
  const router = useRouter();
  const go = (
    number: number | undefined,
    how: { replace: boolean; depth: number | undefined },
    also: ProjectSearch = {},
  ) =>
    void navigate({
      to: "/products/$projectSlug",
      params: { projectSlug: slug },
      search: { ...address, ...also, [field]: number },
      replace: how.replace,
      state: how.depth === undefined ? {} : { moorageItemDepth: how.depth },
    });
  const depth = () => router.state.location.state.moorageItemDepth;
  const isOpen = address[field] !== undefined;
  return {
    /** From the list. It takes the place of the open item, so Back goes to the list. */
    choose: (row: { readonly number: number }, also?: ProjectSearch) =>
      go(row.number, { replace: isOpen, depth: isOpen ? depth() : 1 }, also),
    /** From within an item, where Back returns to that item. */
    follow: (row: { readonly number: number }) => {
      const steps = depth();
      go(row.number, { replace: false, depth: steps === undefined ? undefined : steps + 1 });
    },
    close: () => {
      const steps = depth();
      // Opened from this page: going back keeps a later Back from opening it again.
      if (steps !== undefined) router.history.go(-steps);
      else go(undefined, { replace: true, depth: undefined });
    },
  };
}

function ProjectPageFor({
  scope,
  address,
}: {
  readonly scope: WorkScope;
  readonly address: ProjectSearch;
}) {
  const { project, projects, slug } = scope;
  const view = address.view ?? "work";
  const filter: WorkFilter = address.filter ?? "open";
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const folders = useProjects();
  const checkouts = checkoutsOf(projects, folders);
  const local = defaultCheckout(checkouts, primaryEnvironmentId);
  const { allRows, milestones } = workOf(projects);
  const products = useProducts();
  const openKey = address.item === undefined ? null : keyOfNumber(products, address.item);
  const { handleNewThread } = useHandleNewThread();
  const panelRef = pagePanelRef(slug);
  const place = useItemPlace(
    view === "artifacts" ? (address.artifact === undefined ? null : "artifact") : openKey,
  );
  const item = useOpenItem(slug, address, "item");
  const artifact = useOpenItem(slug, address, "artifact");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- this page's address names the Project, so a link, Back and Forward bring back its scope
  useEffect(() => {
    chooseScope(slug);
  }, [slug]);
  const chooseItem = useEffectEvent((row: WorkRowView) => item.choose(row));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lists that open items through the panel's ref, such as a Milestone's, reach this page's address from outside React
  useEffect(() => registerPageOpener((row) => chooseItem(row)), []);
  const shown = filterWork(allRows, filter, query);
  // An address that names one never shows another: without it, the page says that it is gone.
  const milestone =
    (address.milestone === undefined
      ? milestones[0]
      : milestones.find((entry) => Number(entry.key) === address.milestone)) ?? null;
  const goals = goalsOf(products, scope);
  const goal =
    goals.find((entry) =>
      address.goal === undefined ? !entry.goal.retired : goalAddress(entry) === address.goal,
    ) ?? null;
  const everyArtifact = useArtifacts();
  const ofThread = useArtifactsOfThread(address.thread);
  const artifacts =
    ofThread?.artifacts ??
    everyArtifact.filter((entry) => projects.some((owner) => owner.slug === projectOf(entry)));
  const artifactsShown = filterArtifacts(artifacts, address.show ?? "all", query);
  /** What the arrows of an open item walk: the list beside it. */
  const listed = {
    artifacts: () => [],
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

  // Another Goal or Milestone is another place, so the open item doesn't come along.
  const show = (search: ProjectSearch, { projectSlug = slug, replace = false } = {}) =>
    void navigate({ to: "/products/$projectSlug", params: { projectSlug }, search, replace });
  const choices = {
    rows: allRows,
    filter,
    query,
    onQuery: setQuery,
    onFilter: (next: WorkFilter) =>
      void navigate({
        to: "/products/$projectSlug",
        params: { projectSlug: slug },
        search: {
          filter: next === "open" ? undefined : next,
          // An item over the list would hide what was just chosen.
          item: place?.covers ? undefined : address.item,
        },
        replace: true,
      }),
  };

  const artifactChoices = {
    all: artifacts,
    show: address.show ?? "all",
    query,
    onQuery: setQuery,
    onShow: (next: Show) =>
      show(
        {
          view: "artifacts",
          show: next === "all" ? undefined : next,
          thread: address.thread,
          artifact: place?.covers ? undefined : address.artifact,
        },
        { replace: true },
      ),
  } as const;

  const newThread = () => {
    if (scope.product && checkouts.length === 0) setFirstStart(projects);
    else if (project && local) void handleNewThread(scopeProjectRef(local.environmentId, local.id));
    else openCommandPalette({ open: "new-thread-in" });
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <PageSidebar>
        {view === "artifacts" ? (
          <ArtifactsSidebar {...artifactChoices} />
        ) : view === "work" ? (
          <WorkSidebar {...choices} />
        ) : view === "goals" ? (
          <GoalsSidebar
            goals={goals}
            chosen={goal}
            byProduct={scope.product === null}
            onChoose={(chosen) => show({ view: "goals", goal: chosen })}
          />
        ) : (
          <MilestonesSidebar
            scope={scope}
            milestones={milestones}
            chosen={milestone}
            onChoose={(key) => show({ view: "milestones", milestone: Number(key) })}
          />
        )}
      </PageSidebar>
      <PageTopBar scope={scope} view={view} onNewThread={newThread} />

      <div className="relative flex min-h-0 flex-1">
        {/* Kept behind an item that covers it, so it comes back where it was left. */}
        <div
          {...workspaceAreaProps("products", 1, "List")}
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col outline-none",
            place?.covers && "invisible absolute inset-0",
          )}
        >
          {projects.length === 0 ? (
            <NoProjects />
          ) : view === "artifacts" ? (
            <ArtifactsMain
              {...artifactChoices}
              shown={artifactsShown}
              project={(project ?? projects[0]!).slug}
              selected={address.artifact}
              onOpen={(next) => artifact.choose(next)}
              onOpenNew={(number) => {
                setQuery("");
                // The list may show only another kind or one thread, which would hide it.
                artifact.choose({ number }, { show: undefined, thread: undefined });
              }}
              thread={ofThread?.title}
              onAllThreads={() => show({ view: "artifacts", show: address.show })}
            />
          ) : view === "work" ? (
            <WorkMain {...choices} shown={shown} selected={openKey} onOpen={item.choose} />
          ) : view === "goals" &&
            goal === null &&
            address.goal !== undefined &&
            goals.length > 0 ? (
            <GoneFromHere kind="goal" onOthers={() => show({ view: "goals" }, { replace: true })} />
          ) : view === "goals" ? (
            <GoalsMain goal={goal} scope={scope} selected={openKey} onOpen={item.choose} />
          ) : milestone === null && milestones.length > 0 ? (
            <GoneFromHere
              kind="milestone"
              onOthers={() => show({ view: "milestones" }, { replace: true })}
            />
          ) : (
            <MilestonesMain
              milestone={milestone}
              panelRef={panelRef}
              selected={openKey}
              onRun={(entry) => setPending({ kind: "milestone", milestone: entry })}
            />
          )}
        </div>
        {address.artifact !== undefined && place !== null ? (
          <PageArtifactPanel
            number={address.artifact}
            all={artifacts}
            list={artifactsShown}
            threadRef={ofThread?.threadRef ?? null}
            place={place}
            onMove={(next) => artifact.choose(next)}
            onClose={artifact.close}
          />
        ) : null}
        {openKey !== null && place !== null ? (
          <PageItemPanel
            openKey={openKey}
            place={place}
            list={listed}
            onMove={item.choose}
            onOpen={item.follow}
            onOpenMilestone={(entry) =>
              show(
                { view: "milestones", milestone: Number(entry.key) },
                projects.some((owner) => owner.slug === entry.project.slug)
                  ? {}
                  : { projectSlug: entry.project.slug },
              )
            }
            onOpenGoal={(entry) => void navigate(goalPage(entry))}
            onClose={item.close}
          />
        ) : null}
      </div>

      <StartDialog pending={pending} onClose={() => setPending(null)} />
    </SidebarInset>
  );
}
