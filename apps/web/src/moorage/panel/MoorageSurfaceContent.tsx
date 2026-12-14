/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { CircleDotIcon, FlagIcon, SquareKanbanIcon } from "lucide-react";
import { useState } from "react";

import { Dialog, DialogPopup } from "~/components/ui/dialog";
import { useRightPanelStore } from "~/rightPanelStore";
import { cn } from "~/lib/utils";
import type { ProjectEntry } from "../products/data";
import { useProducts, useProject } from "../products/store";
import { workOf } from "../products/model";
import { setOpenMode, useOpenMode, type OpenMode } from "./openMode";
import { moorageSurface, type MoorageSurface } from "./surface";
import { MilestoneView } from "./MilestoneView";
import { WorkItemView } from "./WorkItemView";

export function MoorageSurfaceIcon({ surface }: { readonly surface: MoorageSurface }) {
  if (surface.view === "milestone") return <FlagIcon className="size-3 shrink-0" />;
  return surface.view === "work-item" ? (
    <CircleDotIcon className="size-3 shrink-0" />
  ) : (
    <SquareKanbanIcon className="size-3 shrink-0" />
  );
}

export function openWorkItemBeside(
  threadRef: ScopedThreadRef,
  project: ProjectEntry,
  row: { number: number; title: string },
) {
  const store = useRightPanelStore.getState();
  store.openMoorage(
    threadRef,
    moorageSurface("work-item", `${project.slug}:${row.number}`, `${row.number} ${row.title}`),
  );
  // The remembered "Full" opens it using the whole area, as T3 Code's maximized panel.
  store.setMaximized(
    threadRef,
    globalThis.localStorage?.getItem("moorage:work-item-open-mode") === "full",
  );
}

function Gone({ children }: { readonly children: string }) {
  return <p className="p-4 text-sm text-muted-foreground">{children}</p>;
}

const STATE_DOT: Record<string, string> = {
  proposed: "bg-muted-foreground/50",
  accepted: "bg-info",
  in_progress: "bg-warning",
};

function WorkListSurface({
  slug,
  threadRef,
}: {
  readonly slug: string;
  readonly threadRef: ScopedThreadRef;
}) {
  const products = useProducts();
  const [projectSlug, setProjectSlug] = useState(slug);
  const project = useProject(projectSlug) ?? products.flatMap((product) => product.projects)[0];
  const { rows } = workOf(project ? [project] : []);
  const [filter, setFilter] = useState<"open" | "accepted" | "in_progress" | "proposed">("open");
  const shown = rows.filter((row) => filter === "open" || row.state === filter);
  if (!project) return <Gone>No projects yet. Add one under Settings, Products.</Gone>;
  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-sm">
      <div className="flex h-10 shrink-0 items-center gap-1 border-b px-2">
        <select
          className="h-7 rounded-md border bg-background px-1.5 text-xs"
          aria-label="Project"
          value={project.slug}
          onChange={(event) => setProjectSlug(event.target.value)}
        >
          {products
            .flatMap((product) => product.projects)
            .map((entry) => (
              <option key={entry.slug} value={entry.slug}>
                {entry.product} / {entry.name}
              </option>
            ))}
        </select>
        {(["open", "accepted", "in_progress", "proposed"] as const).map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={cn(
              "rounded-md px-1.5 py-1 text-xs text-muted-foreground",
              filter === key && "bg-accent text-foreground",
            )}
          >
            {key === "open"
              ? "Open"
              : key === "accepted"
                ? "Ready"
                : key === "in_progress"
                  ? "In progress"
                  : "Proposed"}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {shown.slice(0, 200).map((row) => (
          <button
            key={row.number}
            type="button"
            onClick={() => openWorkItemBeside(threadRef, project, row)}
            className="flex h-9 w-full items-center gap-2 border-b px-3 text-left hover:bg-accent/40"
          >
            <span className="w-10 shrink-0 text-xs tabular-nums text-muted-foreground">
              {row.number}
            </span>
            <span
              className={cn(
                "size-2 shrink-0 rounded-full",
                STATE_DOT[row.state] ?? "bg-muted-foreground/50",
              )}
            />
            <span className="min-w-0 flex-1 truncate">{row.title}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function WorkItemSurface({
  itemKey,
  threadRef,
}: {
  readonly itemKey: string;
  readonly threadRef: ScopedThreadRef;
}) {
  const [slug, numberText] = itemKey.split(":");
  const project = useProject(slug ?? "");
  const mode = useOpenMode();
  const [number, setNumber] = useState(Number(numberText));
  if (!project) return <Gone>This Project was removed.</Gone>;
  const { allRows } = workOf([project]);
  const surfaceId = `moorage:work-item:${itemKey}` as const;
  const onMode = (next: OpenMode) => {
    setOpenMode(next);
    useRightPanelStore.getState().setMaximized(threadRef, next === "full");
  };
  const view = (
    <WorkItemView
      project={project}
      number={number}
      rows={allRows}
      mode={mode}
      onMode={onMode}
      onNavigate={setNumber}
      onClose={() => {
        if (mode === "modal") onMode("panel");
        else useRightPanelStore.getState().closeSurface(threadRef, surfaceId);
      }}
    />
  );
  return (
    <>
      {view}
      <Dialog open={mode === "modal"} onOpenChange={(open) => (open ? undefined : onMode("panel"))}>
        <DialogPopup className="h-[85vh] max-w-6xl">{view}</DialogPopup>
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
  if (!project) return <Gone>This Project was removed.</Gone>;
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
  if (surface.view === "work-item")
    return <WorkItemSurface key={surface.key} itemKey={surface.key} threadRef={threadRef} />;
  if (surface.view === "milestone")
    return <MilestoneSurface key={surface.key} milestone={surface.key} threadRef={threadRef} />;
  return <WorkListSurface slug={surface.key} threadRef={threadRef} />;
}
