/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { FlagIcon, PackageIcon, SquareKanbanIcon } from "lucide-react";
import { lazy, Suspense } from "react";

import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { ThreadArtifactsPanel } from "../artifacts/thread/ThreadArtifactsPanel";
import { goalAddress, type GoalView } from "../goals/goal";
import { productScope } from "../products/data";
import { workOf, type WorkRowView } from "../products/model";
import {
  findScope,
  lastScopeSlug,
  useProducts,
  useProductsState,
  useProject,
} from "../products/store";
import { KIND_ICON } from "../shared/look";
import { WorkFilterSelect } from "../shared/workFilter";
import { WorkItemRow } from "../shared/WorkItemRow";
import { useWorkListChoice, workListOf } from "./itemList";
import { MilestoneView } from "./MilestoneView";
import { readOpenMode, setOpenMode, useOpenMode, type OpenMode } from "./openMode";
import { openOnPage } from "./pageItem";
import { PanelWindow } from "./PagePanel";
import { moorageSurface, type MoorageSurface } from "./surface";
import { HOW_LABEL, tiedTo } from "./threadTies";
import { findItem, itemKey, itemName } from "./workItem";

// It shares parts with T3 Code's pull request panel, which the app loads only when one opens.
export const WorkItemView = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./WorkItemView").then((module) => ({ default: module.WorkItemView })),
  ),
);

export function MoorageSurfaceIcon({ surface }: { readonly surface: MoorageSurface }) {
  const row = findItem(useProducts(), surface.view === "work-item" ? surface.key : "");
  const Icon = surface.view.startsWith("artifact")
    ? PackageIcon
    : surface.view === "milestone"
      ? FlagIcon
      : row
        ? KIND_ICON[row.kind]
        : SquareKanbanIcon;
  return <Icon className="size-3 shrink-0" />;
}

/**
 * Opens an item beside what shows it, in the place of the one that is open: on a page through its
 * address, in a thread as the panel's one item tab.
 */
export function openWorkItemBeside(threadRef: ScopedThreadRef, row: WorkRowView) {
  if (openOnPage(threadRef, row)) return;
  const store = useRightPanelStore.getState();
  const open = selectThreadRightPanelState(store.byThreadKey, threadRef).surfaces.find(
    (surface) => surface.kind === "moorage" && surface.view === "work-item",
  );
  store.openMoorage(threadRef, moorageSurface("work-item", itemKey(row), itemName(row)), open?.id);
  // "Full size" is T3 Code's maximized panel.
  if (open === undefined) store.setMaximized(threadRef, readOpenMode() === "full");
}

const GROUP_HEADING = "px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground";

export function Gone({ children }: { readonly children: string }) {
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
  const { products, loading } = useProductsState();
  const [choice, setChoice] = useWorkListChoice(threadRef, slug);
  const { project, all, rows } = workListOf(products, choice);
  const here = tiedTo(threadRef);
  // Its own items, from every Project, whatever the list below shows.
  const tied = workOf(products.flatMap((product) => product.projects)).allRows.flatMap((row) => {
    const tie = row.threads?.find(here);
    return tie ? [{ row, tie }] : [];
  });
  const open = (next: WorkRowView) => openWorkItemBeside(threadRef, next);
  if (!project)
    return loading ? null : <Gone>No projects yet. Add one under Settings, Products.</Gone>;
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="grid shrink-0 grid-cols-2 gap-2 border-b p-2">
        <Select
          value={project.slug}
          onValueChange={(next) => (next === null ? undefined : setChoice({ slug: next }))}
        >
          <SelectTrigger size="sm" aria-label="Project" className="min-w-0">
            <SelectValue>{project.name}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {products
              .flatMap((product) => product.projects)
              .map((entry) => (
                <SelectItem key={entry.slug} value={entry.slug} hideIndicator>
                  {entry.name}
                </SelectItem>
              ))}
          </SelectPopup>
        </Select>
        <WorkFilterSelect
          rows={all}
          value={choice.filter}
          onChange={(filter) => setChoice({ filter })}
        />
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {tied.length > 0 ? (
          <>
            <section aria-label="In this thread">
              <h3 className={GROUP_HEADING}>In this thread</h3>
              {tied.map(({ row, tie }) => (
                <WorkItemRow
                  key={itemKey(row)}
                  row={row}
                  selected={selected === itemKey(row)}
                  aside={<span className="text-muted-foreground">{HOW_LABEL[tie.how]}</span>}
                  onOpen={open}
                />
              ))}
            </section>
            <h3 className={GROUP_HEADING}>{project.name}</h3>
          </>
        ) : null}
        <div>
          {rows.map((row) => (
            <WorkItemRow
              key={itemKey(row)}
              row={row}
              selected={selected === itemKey(row)}
              onOpen={open}
            />
          ))}
        </div>
        {rows.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            Nothing matches this filter.
          </p>
        ) : null}
      </ScrollArea>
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

/** Where a Goal opens: under the scope in use when that shows it, else under its Product. */
export function goalPage(goal: GoalView) {
  const here = findScope(lastScopeSlug());
  const shown = here && (here.product === null || here.product.slug === goal.product.slug);
  return {
    to: "/products/$projectSlug",
    params: { projectSlug: shown ? here.slug : productScope(goal.product) },
    search: { view: "goals", goal: goalAddress(goal) },
  } as const;
}

/** An item in a thread's right panel. */
function WorkItemSurface({
  surface,
  threadRef,
}: {
  readonly surface: MoorageSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  const navigate = useNavigate();
  const threadList = useThreadWorkList(threadRef);
  const row = findItem(useProducts(), surface.key);
  const { loading } = useProductsState();
  const remembered = useOpenMode();
  const maximized = useRightPanelStore(
    (store) => selectThreadRightPanelState(store.byThreadKey, threadRef).maximized === true,
  );
  // Below this a panel, a window and the full size come to the same, so there is no choice.
  const narrow = useMediaQuery("max-lg");
  if (!row) return loading ? null : <Gone>This item is gone.</Gone>;

  const modal = remembered === "modal" && !narrow;
  const store = () => useRightPanelStore.getState();
  const onMode = (next: OpenMode) => {
    setOpenMode(next);
    store().setMaximized(threadRef, next === "full");
  };
  const open = (next: WorkRowView) => openWorkItemBeside(threadRef, next);
  const close = () => {
    store().closeSurface(threadRef, surface.id);
    if (maximized) store().setMaximized(threadRef, false);
  };
  const view = (
    <Suspense>
      <WorkItemView
        row={row}
        list={threadList?.rows ?? []}
        threadRef={threadRef}
        mode={narrow ? null : modal ? "modal" : maximized ? "full" : "panel"}
        onMode={onMode}
        onMove={open}
        onOpen={open}
        onOpenMilestone={(milestone) =>
          store().openMoorage(
            threadRef,
            moorageSurface("milestone", `${row.project.slug}:${milestone.key}`, milestone.title),
          )
        }
        onOpenGoal={(goal) => void navigate(goalPage(goal))}
        onClose={close}
      />
    </Suspense>
  );
  if (!modal) return view;
  return (
    <>
      {threadList !== null ? (
        <WorkListSurface slug={threadList.slug} threadRef={threadRef} selected={surface.key} />
      ) : null}
      <PanelWindow label={itemName(row)} onClose={close}>
        {view}
      </PanelWindow>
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
  const { loading } = useProductsState();
  if (!project) return loading ? null : <Gone>This Project was removed.</Gone>;
  return <MilestoneView project={project} milestoneKey={rest.join(":")} threadRef={threadRef} />;
}

/** Draws a Moorage view inside T3 Code's right panel. */
export function MoorageSurfaceContent({
  surface,
  threadRef,
}: {
  readonly surface: MoorageSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  if (surface.view.startsWith("artifact"))
    return <ThreadArtifactsPanel surface={surface} threadRef={threadRef} />;
  if (surface.view === "work-item")
    return <WorkItemSurface surface={surface} threadRef={threadRef} />;
  if (surface.view === "milestone")
    return <MilestoneSurface key={surface.key} milestone={surface.key} threadRef={threadRef} />;
  return <WorkListSurface slug={surface.key} threadRef={threadRef} />;
}
