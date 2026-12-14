/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { CircleDotIcon, FlagIcon, SquareKanbanIcon } from "lucide-react";
import { lazy, Suspense, useContext, useState } from "react";

import { Dialog, DialogPopup } from "~/components/ui/dialog";
import { useSidebarMobile } from "~/components/ui/sidebar";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { cn } from "~/lib/utils";
import { goalAddress, type GoalView } from "../goals/goal";
import { productScope } from "../products/data";
import { STATE_DOT, type WorkRowView } from "../products/model";
import { findScope, lastScopeSlug, useProducts, useProject } from "../products/store";
import { ItemListContext, useWorkListChoice, WORK_LIST_FILTERS, workListOf } from "./itemList";
import { MilestoneView } from "./MilestoneView";
import { readOpenMode, setOpenMode, useOpenMode, type OpenMode } from "./openMode";
import { moorageSurface, type MoorageSurface } from "./surface";
import { findItem, itemKey, itemName } from "./workItem";

// It shares parts with T3 Code's pull request panel, which the app loads only when one opens.
const WorkItemView = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./WorkItemView").then((module) => ({ default: module.WorkItemView })),
  ),
);

export function MoorageSurfaceIcon({ surface }: { readonly surface: MoorageSurface }) {
  if (surface.view === "milestone") return <FlagIcon className="size-3 shrink-0" />;
  return surface.view === "work-item" ? (
    <CircleDotIcon className="size-3 shrink-0" />
  ) : (
    <SquareKanbanIcon className="size-3 shrink-0" />
  );
}

const itemSurface = (row: WorkRowView) => moorageSurface("work-item", itemKey(row), itemName(row));

/** Opens an item in the remembered size. With `replacedId` it takes that tab's place. */
export function openWorkItemBeside(
  threadRef: ScopedThreadRef,
  row: WorkRowView,
  replacedId?: string,
) {
  const store = useRightPanelStore.getState();
  store.openMoorage(threadRef, itemSurface(row), replacedId);
  // "Full" is T3 Code's maximized panel.
  if (replacedId === undefined) store.setMaximized(threadRef, readOpenMode() === "full");
}

function Gone({ children }: { readonly children: string }) {
  return <p className="p-4 text-sm text-muted-foreground">{children}</p>;
}

function WorkListSurface({
  slug,
  threadRef,
  selected = null,
}: {
  readonly slug: string;
  readonly threadRef: ScopedThreadRef;
  /** The open item, where it is shown over the list. */
  readonly selected?: string | null;
}) {
  const products = useProducts();
  const [choice, setChoice] = useWorkListChoice(threadRef, slug);
  const { project, rows } = workListOf(products, choice);
  if (!project) return <Gone>No projects yet. Add one under Settings, Products.</Gone>;
  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-sm">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1">
        <select
          className="h-7 rounded-md border bg-background px-1.5 text-xs"
          aria-label="Project"
          value={project.slug}
          onChange={(event) => setChoice({ slug: event.target.value })}
        >
          {products
            .flatMap((product) => product.projects)
            .map((entry) => (
              <option key={entry.slug} value={entry.slug}>
                {entry.product} / {entry.name}
              </option>
            ))}
        </select>
        {WORK_LIST_FILTERS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            aria-pressed={choice.filter === key}
            onClick={() => setChoice({ filter: key })}
            className={cn(
              "rounded-md px-1.5 py-1 text-xs text-muted-foreground",
              choice.filter === key && "bg-accent text-foreground",
            )}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {rows.slice(0, 200).map((row) => (
          <button
            key={row.number}
            type="button"
            aria-current={selected === itemKey(row) ? "true" : undefined}
            onClick={() => openWorkItemBeside(threadRef, row)}
            className={cn(
              "flex h-9 w-full items-center gap-2 border-b px-3 text-left hover:bg-accent/40",
              selected === itemKey(row) && "bg-accent/70 hover:bg-accent/70",
            )}
          >
            <span className={cn("size-2 shrink-0 rounded-full", STATE_DOT[row.state])} />
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="w-8 shrink-0 text-xs tabular-nums text-muted-foreground">
                {row.number}
              </span>
              <span className="min-w-0 flex-1 truncate">{row.title}</span>
            </span>
          </button>
        ))}
        {rows.length === 0 ? (
          <p className="px-4 py-6 text-center text-muted-foreground">
            Nothing matches this filter.
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** The thread's Work list as its tab would show it, or null when the thread has no such tab. */
function useThreadWorkList(threadRef: ScopedThreadRef) {
  const products = useProducts();
  const tab = useRightPanelStore((store) =>
    selectThreadRightPanelState(store.byThreadKey, threadRef).surfaces.find(
      (surface) => surface.kind === "moorage" && surface.view === "work-list",
    ),
  );
  const slug = tab?.kind === "moorage" ? tab.key : null;
  const [choice] = useWorkListChoice(threadRef, slug ?? "");
  return slug === null ? null : { slug, rows: workListOf(products, choice).rows };
}

export function WorkItemSurface({
  surface,
  threadRef,
}: {
  readonly surface: MoorageSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  const navigate = useNavigate();
  const pageList = useContext(ItemListContext);
  const threadList = useThreadWorkList(threadRef);
  const row = findItem(useProducts(), surface.key);
  const remembered = useOpenMode();
  const maximized = useRightPanelStore(
    (store) => selectThreadRightPanelState(store.byThreadKey, threadRef).maximized === true,
  );
  // A phone gives an item the whole screen whatever the choice, so it offers none.
  const { isMobile } = useSidebarMobile();
  if (!row) return <Gone>This item is gone.</Gone>;

  const modal = remembered === "modal" && !isMobile;
  const store = () => useRightPanelStore.getState();
  const onMode = (next: OpenMode) => {
    setOpenMode(next);
    store().setMaximized(threadRef, next === "full");
  };
  const move = (next: WorkRowView) => openWorkItemBeside(threadRef, next, surface.id);
  const openGoal = (goal: GoalView) => {
    // On a list page the item would stay over the Goal.
    if (pageList !== null && (modal || maximized || isMobile)) close();
    const here = findScope(lastScopeSlug());
    const shown = here && (here.product === null || here.product.slug === goal.product.slug);
    void navigate({
      to: "/products/$projectSlug",
      params: { projectSlug: shown ? here.slug : productScope(goal.product) },
      search: { view: "goals", goal: goalAddress(goal) },
    });
  };
  const close = () => {
    store().closeSurface(threadRef, surface.id);
    if (maximized) store().setMaximized(threadRef, false);
    if (!modal) return;
    // The next tab can be an item too, and closing one modal must not open another.
    const { surfaces } = selectThreadRightPanelState(store().byThreadKey, threadRef);
    const rest = surfaces.find((entry) => entry.kind !== "moorage" || entry.view !== "work-item");
    if (rest) store().activateSurface(threadRef, rest.id);
    else store().close(threadRef);
  };
  const view = (
    <Suspense>
      <WorkItemView
        row={row}
        list={pageList ?? threadList?.rows ?? []}
        mode={isMobile ? null : modal ? "modal" : maximized ? "full" : "panel"}
        onMode={onMode}
        onMove={move}
        onOpen={modal ? move : (next) => openWorkItemBeside(threadRef, next)}
        onOpenMilestone={(milestone) =>
          store().openMoorage(
            threadRef,
            moorageSurface("milestone", `${row.project.slug}:${milestone.key}`, milestone.title),
          )
        }
        onOpenGoal={openGoal}
        onClose={close}
      />
    </Suspense>
  );
  if (!modal) return view;
  return (
    <>
      {pageList === null && threadList !== null ? (
        <WorkListSurface slug={threadList.slug} threadRef={threadRef} selected={surface.key} />
      ) : null}
      <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
        <DialogPopup
          aria-label={itemName(row)}
          showCloseButton={false}
          className="h-[85vh] max-w-5xl"
        >
          {view}
        </DialogPopup>
      </Dialog>
    </>
  );
}

function MilestoneSurface({
  milestone,
  threadRef,
}: {
  readonly milestone: string;
  readonly threadRef: ScopedThreadRef;
}) {
  const [slug, ...rest] = milestone.split(":");
  const project = useProject(slug ?? "");
  const [group, setGroup] = useState<string | null>(null);
  if (!project) return <Gone>This Project was removed.</Gone>;
  return (
    <MilestoneView
      project={project}
      milestoneKey={rest.join(":")}
      threadRef={threadRef}
      group={group}
      onGroup={setGroup}
    />
  );
}

/** Draws a Moorage view inside T3 Code's right panel. */
export function MoorageSurfaceContent({
  surface,
  threadRef,
}: {
  readonly surface: MoorageSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  if (surface.view === "work-item")
    return <WorkItemSurface surface={surface} threadRef={threadRef} />;
  if (surface.view === "milestone")
    return <MilestoneSurface key={surface.key} milestone={surface.key} threadRef={threadRef} />;
  return <WorkListSurface slug={surface.key} threadRef={threadRef} />;
}
