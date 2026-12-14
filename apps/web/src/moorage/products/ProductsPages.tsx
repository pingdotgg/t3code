/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { BoxesIcon, FlagIcon, GoalIcon, PlayIcon, PlusIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";

import { PageEmptyState } from "~/components/PageEmptyState";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SidebarInset, useSidebarMobile } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { cn } from "~/lib/utils";
import { openWorkItemBeside } from "../panel/MoorageSurfaceContent";
import { ProductsRightPanel, projectPanelRef, useProductsPanel } from "../panel/ProjectPanel";
import { ALL_SCOPE, type WorkScope } from "./data";
import { openCommandPalette } from "~/commandPaletteBus";
import { ScopeItems } from "./Crumbs";
import { setFirstStart } from "./firstStart";
import { PageCrumb, useScopeNavigation } from "./PageCrumb";
import { lastScopeSlug, useProducts, useScope } from "./store";
import { checkoutsOf, chooseScope, defaultCheckout } from "./scope";
import { useRightPanelStore } from "~/rightPanelStore";
import { goalAddress, goalRows, goalsOf } from "../goals/goal";
import { GoalsSidebar } from "../goals/GoalsSidebar";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { pretend } from "../panel/pretend";
import { ItemListContext } from "../panel/itemList";
import { MilestoneView, milestoneRows } from "../panel/MilestoneView";
import { PageSidebar, PageSidebarChoices, PageSidebarSection } from "../sidebar/PageSidebar";
import {
  STATE_DOT,
  stateVariant,
  workOf,
  type MilestoneView as MilestoneEntry,
  type WorkRowView,
} from "./model";

// Its sections are those of T3 Code's pull request panel, which the app loads only when needed.
const GoalView = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("../goals/GoalView").then((module) => ({ default: module.GoalView })),
  ),
);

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

function NoGoals() {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <PageEmptyState
        icon={<GoalIcon />}
        title="No Goals yet"
        description="A Goal says what should always be true of a Product, such as that it opens fast, and shows how it is going."
      >
        <Button size="sm" onClick={() => pretend("New Goal")}>
          New Goal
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

const FILTERS = [
  { key: "all", label: "All open" },
  { key: "accepted", label: "Ready" },
  { key: "in_progress", label: "In progress" },
  { key: "proposed", label: "Proposed" },
] as const;
type Filter = (typeof FILTERS)[number]["key"];

const PRIORITY_LABEL: Record<string, string> = {
  p0: "Urgent",
  p1: "High",
  p2: "Medium",
  p3: "Low",
};

function ago(hours: number) {
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function StateMark({ state }: { readonly state: Filter }) {
  return (
    <span className="grid size-4 shrink-0 place-items-center">
      <span
        className={cn(
          "size-2 rounded-full",
          state === "all" ? "border border-muted-foreground" : STATE_DOT[state],
        )}
      />
    </span>
  );
}

/** Columns past State show only when the list has room, such as with no item docked beside it. */
const WIDE = "hidden @3xl/list:block";

const GRID =
  "grid grid-cols-[3.5rem_minmax(0,1fr)_6.5rem] @max-lg/list:grid-cols-[minmax(0,1fr)_auto] @max-lg/list:gap-y-0.5 @3xl/list:grid-cols-[4rem_minmax(0,1fr)_6.5rem_6.5rem_4.5rem_2.5rem_3.5rem] items-center gap-x-3 px-4";

const GRID_WITH_PROJECT =
  "@3xl/list:grid-cols-[4rem_minmax(0,1fr)_7.5rem_6.5rem_6.5rem_4.5rem_2.5rem_3.5rem]";

function WorkTable({
  shown,
  selected,
  empty,
  showProject,
  onOpen,
  onStart,
}: {
  readonly shown: ReadonlyArray<WorkRowView>;
  readonly empty: string;
  /** The open item, as `project:number`: two Projects can use the same number. */
  readonly selected: string | null;
  readonly showProject: boolean;
  readonly onOpen: (row: WorkRowView) => void;
  readonly onStart: (row: WorkRowView) => void;
}) {
  const grid = cn(GRID, showProject && GRID_WITH_PROJECT);
  return (
    <div className="@container/list text-sm">
      <div
        className={cn(
          grid,
          "sticky top-0 z-[1] h-9 border-b @max-lg/list:hidden bg-background text-xs text-muted-foreground",
        )}
      >
        <span>ID</span>
        <span>Title</span>
        {showProject ? <span className={WIDE}>Project</span> : null}
        <span>State</span>
        <span className={WIDE}>Area</span>
        <span className={WIDE}>Priority</span>
        <span className={WIDE}>Size</span>
        <span className={WIDE}>Updated</span>
      </div>
      {shown.slice(0, 200).map((row) => (
        <div
          key={`${row.project.slug}:${row.number}`}
          role="button"
          tabIndex={0}
          aria-current={selected === `${row.project.slug}:${row.number}` ? "true" : undefined}
          onClick={() => onOpen(row)}
          onKeyDown={(event) => (event.key === "Enter" ? onOpen(row) : undefined)}
          className={cn(
            grid,
            // Too narrow for columns, a row stacks: number and state above a title of up to two lines.
            "group relative h-10 cursor-pointer border-b hover:bg-accent/40 @max-lg/list:h-auto @max-lg/list:py-2.5",
            selected === `${row.project.slug}:${row.number}` && "bg-accent/70 hover:bg-accent/70",
          )}
        >
          <span className="tabular-nums text-muted-foreground @max-lg/list:text-xs">
            {row.number}
            <span className="capitalize @lg/list:hidden"> · {row.kind}</span>
            {showProject ? <span className="@lg/list:hidden"> · {row.project.name}</span> : null}
          </span>
          <span className="flex min-w-0 items-baseline gap-2 @max-lg/list:order-last @max-lg/list:col-span-2">
            <span className="w-12 shrink-0 text-xs capitalize text-muted-foreground @max-lg/list:hidden">
              {row.kind}
            </span>
            <span className="truncate @max-lg/list:line-clamp-2 @max-lg/list:whitespace-normal">
              {row.title}
            </span>
          </span>
          {showProject ? (
            <span className={cn(WIDE, "truncate text-muted-foreground")}>{row.project.name}</span>
          ) : null}
          <span className="flex items-center gap-2 @max-lg/list:text-xs">
            <span className={cn("size-2 rounded-full", STATE_DOT[row.state])} />
            {row.stateLabel}
          </span>
          <span className={cn(WIDE, "truncate text-muted-foreground")}>{row.area}</span>
          <span className={cn(WIDE, "text-muted-foreground")}>{PRIORITY_LABEL[row.priority]}</span>
          <span className={cn(WIDE, "uppercase text-muted-foreground")}>{row.size}</span>
          <span className={cn(WIDE, "text-muted-foreground")}>{ago(row.hoursAgo)}</span>
          <span
            className="absolute inset-y-0 right-3 flex items-center @max-lg/list:hidden opacity-0 group-hover:opacity-100 focus-within:opacity-100"
            onClick={(event) => event.stopPropagation()}
          >
            {row.kind === "feature" ? null : row.state === "accepted" ? (
              <Button size="xs" variant="outline" onClick={() => onStart(row)}>
                <PlayIcon />
                Start
              </Button>
            ) : row.state === "proposed" ? (
              <Button size="xs" variant="outline" onClick={() => onStart(row)}>
                Work on it
              </Button>
            ) : null}
          </span>
        </div>
      ))}
      {shown.length === 0 ? (
        <p className="px-4 py-6 text-center text-muted-foreground">{empty}</p>
      ) : null}
      {shown.length > 200 ? (
        <p className="px-4 py-2 text-xs text-muted-foreground">
          Showing the first 200 of {shown.length}. Narrow the list on the left to see the rest.
        </p>
      ) : null}
    </div>
  );
}

type Pending =
  | { kind: "item"; row: WorkRowView }
  | { kind: "pick-item" }
  | { kind: "milestone"; milestone: MilestoneEntry }
  | { kind: "pick-milestone" };

function StartDialog({
  pending,
  rows,
  milestones,
  onClose,
  onPick,
}: {
  readonly pending: Pending | null;
  readonly rows: ReadonlyArray<WorkRowView>;
  readonly milestones: ReadonlyArray<MilestoneEntry>;
  readonly onClose: () => void;
  readonly onPick: (next: Pending) => void;
}) {
  const ready = rows.filter((row) => row.state === "accepted" && row.kind !== "feature");
  const confirm = (title: string, description: string) => {
    toastManager.add({ type: "success", title, description });
    onClose();
  };
  let body: ReactNode = null;
  if (pending?.kind === "pick-item") {
    body = (
      <>
        <DialogHeader>
          <DialogTitle>Start an item</DialogTitle>
          <DialogDescription>
            Ready Stories and Bugs. Start builds one with nobody steering.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-1">
            {ready.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing is Ready.</p>
            ) : (
              ready.slice(0, 12).map((row) => (
                <button
                  key={`${row.project.slug}:${row.number}`}
                  type="button"
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent"
                  onClick={() => onPick({ kind: "item", row })}
                >
                  <span className="text-xs tabular-nums text-muted-foreground">#{row.number}</span>
                  <span className="truncate">{row.title}</span>
                </button>
              ))
            )}
          </div>
        </DialogPanel>
      </>
    );
  } else if (pending?.kind === "item") {
    const proposed = pending.row.state === "proposed";
    body = (
      <>
        <DialogHeader>
          <DialogTitle>
            {proposed ? "Work on" : "Start"} #{pending.row.number}
          </DialogTitle>
          <DialogDescription>{pending.row.title}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="text-sm">
            {proposed ? (
              <p>
                Opens a thread on its own branch with this item, for you to steer. Choosing this
                accepts the item.
              </p>
            ) : (
              <ol className="flex flex-col gap-1.5">
                {[
                  "A child thread builds it on its own branch",
                  "The Project's checks run",
                  "Codex reviews it",
                  "A pull request opens",
                  "You get the merge question",
                ].map((step, index) => (
                  <li key={step} className="flex gap-2">
                    <span className="w-4 text-muted-foreground tabular-nums">{index + 1}</span>
                    {step}
                  </li>
                ))}
              </ol>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={() =>
              confirm(
                proposed ? `Accepted #${pending.row.number}` : `Started #${pending.row.number}`,
                "Prototype: the thread isn't created yet.",
              )
            }
          >
            {proposed ? "Accept and open a thread" : "Start"}
          </Button>
        </DialogFooter>
      </>
    );
  } else if (pending?.kind === "pick-milestone") {
    body = (
      <>
        <DialogHeader>
          <DialogTitle>Run a Milestone</DialogTitle>
          <DialogDescription>
            Each item goes to its own child thread, in an order that avoids overlap.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-1">
            {milestones.length === 0 ? (
              <p className="text-sm text-muted-foreground">No open Milestones.</p>
            ) : null}
            {milestones.slice(0, 12).map((m) => (
              <button
                key={m.key}
                type="button"
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent"
                onClick={() => onPick({ kind: "milestone", milestone: m })}
              >
                <FlagIcon className="size-3.5 text-muted-foreground" />
                <span className="truncate">{m.title}</span>
                <span className="ml-auto text-xs text-muted-foreground">{m.numbers.length}</span>
              </button>
            ))}
          </div>
        </DialogPanel>
      </>
    );
  } else if (pending?.kind === "milestone") {
    const members = rows.filter(
      (row) =>
        row.project.slug === pending.milestone.project.slug &&
        pending.milestone.numbers.includes(row.number),
    );
    const proposed = members.filter((row) => row.state === "proposed");
    body = (
      <>
        <DialogHeader>
          <DialogTitle>Run: {pending.milestone.title}</DialogTitle>
          <DialogDescription>
            {proposed.length > 0
              ? `Confirming accepts the ${proposed.length === 1 ? "Proposed item" : `${proposed.length} Proposed items`} below and starts the run.`
              : "Every item is accepted. Confirming starts the run."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-1 text-sm">
            {members.map((row) => (
              <div key={row.number} className="flex items-center gap-2">
                <span className="text-xs tabular-nums text-muted-foreground">#{row.number}</span>
                <span className="min-w-0 flex-1 truncate">{row.title}</span>
                <Badge variant={stateVariant(row.state)}>{row.stateLabel}</Badge>
              </div>
            ))}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={() =>
              confirm(
                `Running ${pending.milestone.title}`,
                "Prototype: the orchestrator thread isn't created yet.",
              )
            }
          >
            {proposed.length > 0 ? `Accept ${proposed.length} and run` : "Run"}
          </Button>
        </DialogFooter>
      </>
    );
  }
  return (
    <Dialog open={pending !== null} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-lg">{body}</DialogPopup>
    </Dialog>
  );
}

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
  const nav = useScopeNavigation(view);
  const [filter, setFilter] = useState<Filter>("all");
  const [group, setGroup] = useState<{ milestone: string; key: string } | null>(null);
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
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = rows.filter(
    (row) =>
      (filter === "all" || row.state === filter) &&
      (needle === "" ||
        String(row.number).startsWith(needle) ||
        row.title.toLowerCase().includes(needle)),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- this page's address names the Project, so a link, Back and Forward bring back its scope
  useEffect(() => {
    chooseScope(slug);
  }, [slug]);
  const milestone = milestones.find((entry) => entry.key === chosen) ?? milestones[0] ?? null;
  const groupKey = group !== null && group.milestone === milestone?.key ? group.key : null;
  const goals = goalsOf(useProducts(), scope);
  const goal =
    goals.find((entry) => goalAddress(entry) === chosen) ??
    goals.find((entry) => !entry.goal.retired) ??
    null;
  const listed =
    view === "work"
      ? shown
      : view === "goals"
        ? goal
          ? goalRows(goal, scope)
          : []
        : milestone
          ? milestoneRows(
              allRows.filter((row) => row.project.slug === milestone.project.slug),
              milestone,
              groupKey,
            )
          : [];

  // On a phone an opened item covers the page, so choosing something else has to uncover it.
  const { isMobile } = useSidebarMobile();
  const uncover = () => {
    if (isMobile) useRightPanelStore.getState().closeAllSurfaces(panelRef);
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
          <>
            <PageSidebarSection>
              <Input
                size="sm"
                aria-label="Find work by number or title"
                placeholder="Find by number or title"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </PageSidebarSection>
            <PageSidebarChoices
              title="State"
              value={filter}
              options={FILTERS.map((entry) => ({
                value: entry.key,
                label: entry.label,
                icon: <StateMark state={entry.key} />,
                count:
                  entry.key === "all"
                    ? rows.length
                    : rows.filter((row) => row.state === entry.key).length,
              }))}
              onChange={(next) => {
                uncover();
                setFilter(next);
              }}
            />
          </>
        ) : view === "goals" ? (
          <GoalsSidebar
            goals={goals}
            chosen={goal}
            byProduct={scope.product === null}
            onChoose={(address) => {
              uncover();
              void navigate({
                to: "/products/$projectSlug",
                params: { projectSlug: slug },
                search: { view: "goals", goal: address },
              });
            }}
          />
        ) : (
          projects.map((owner) => {
            const own = milestones.filter((entry) => entry.project.slug === owner.slug);
            return own.length === 0 ? null : (
              <PageSidebarChoices
                key={owner.slug}
                title={project ? "Open Milestones" : owner.name}
                wrap
                value={milestone?.key ?? null}
                options={own.map((entry) => ({
                  value: entry.key,
                  label: entry.title,
                  icon: <FlagIcon className="size-4" />,
                  count: entry.numbers.length,
                }))}
                onChange={(key) => {
                  uncover();
                  void navigate({
                    to: "/products/$projectSlug",
                    params: { projectSlug: slug },
                    search: { view: "milestones", milestone: key },
                  });
                }}
              />
            );
          })
        )}
      </PageSidebar>
      <WorkspacePageHeader electron={isElectron} className="gap-2 border-b">
        <WorkspaceBreadcrumb ariaLabel="Project" className="min-w-0">
          <ScopeItems scope={scope} onPick={nav.switchProject} />
          <WorkspaceBreadcrumbItem current>
            <h1 className="min-w-0">
              <PageCrumb
                page={view}
                onPick={(target) => {
                  uncover();
                  nav.goToPage(target, slug);
                }}
              />
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <div className="min-w-0 flex-1" />
        <Button size="xs" variant="ghost" onClick={() => setPending({ kind: "pick-milestone" })}>
          <FlagIcon />
          <span className="max-md:sr-only">Run a Milestone</span>
        </Button>
        <Button size="xs" variant="outline" onClick={() => setPending({ kind: "pick-item" })}>
          <PlayIcon />
          <span className="max-md:sr-only">Start an item</span>
        </Button>
        <Button size="xs" onClick={newThread}>
          <PlusIcon />
          <span className="max-md:sr-only">New thread</span>
        </Button>
      </WorkspacePageHeader>

      <div className="relative flex min-h-0 flex-1">
        {panel.maximized ? null : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {projects.length === 0 ? (
              <NoProjects />
            ) : view === "work" ? (
              <ScrollArea className="min-h-0 flex-1">
                <WorkTable
                  shown={shown}
                  empty={rows.length === 0 ? "No open work." : "Nothing matches these filters."}
                  selected={openKey}
                  showProject={project === null}
                  onOpen={(row) => openWorkItemBeside(panelRef, row)}
                  onStart={(row) => setPending({ kind: "item", row })}
                />
              </ScrollArea>
            ) : view === "goals" ? (
              goal ? (
                <Suspense>
                  <GoalView
                    key={goalAddress(goal)}
                    entry={goal}
                    scope={scope}
                    selected={openKey}
                    onOpen={(row) => openWorkItemBeside(panelRef, row)}
                  />
                </Suspense>
              ) : (
                <NoGoals />
              )
            ) : milestone ? (
              <MilestoneView
                key={milestone.key}
                project={milestone.project}
                milestoneKey={milestone.key}
                threadRef={panelRef}
                group={groupKey}
                onGroup={(next) =>
                  setGroup(next === null ? null : { milestone: milestone.key, key: next })
                }
                selected={openKey}
                onRun={() =>
                  setPending({
                    kind: "milestone",
                    milestone,
                  })
                }
              />
            ) : (
              <p className="p-4 text-sm text-muted-foreground">No open Milestones.</p>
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
