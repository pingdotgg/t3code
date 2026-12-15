/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { MoorageWorkThreadTie, ScopedThreadRef } from "@t3tools/contracts";
import { EllipsisIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import { useQuietThreadShell } from "~/state/entities";
import type { WorkRowView } from "../products/model";
import { useProducts } from "../products/store";
import { StatusBadge } from "../shared/WorkItemRow";
import type { OpenMode } from "./openMode";
import { PanelHeader } from "./PanelHeader";
import { itemKey, itemName } from "./workItem";
import { isBare, NothingWritten, WorkItemFolds, WorkItemMain } from "./WorkItemOverview";
import { WorkItemStrip } from "./WorkItemStrip";
import { confirmDone, DecideDialog, EditDialog, MilestoneDialog } from "./WorkDialogs";
import { tiedTo } from "./threadTies";
import { tieThread, untieThread, useMayChangeWork, useWholeRow } from "./workActions";
import { usePlaces, WorkItemWhere, type WhereActions } from "./WorkItemWhere";

const PRIORITY = { p0: "Urgent", p1: "High priority", p2: "Medium priority", p3: "Low priority" };

type Opened = "edit" | "milestone" | "reject" | null;

/** Adds the item to the thread it is shown in, or takes off the tie it has to it. */
async function changeTie(
  row: WorkRowView,
  thread: ScopedThreadRef,
  tie: MoorageWorkThreadTie | undefined,
) {
  const problem = tie ? await untieThread(row, tie) : await tieThread(row, thread, "worked_on");
  if (problem)
    toastManager.add({
      type: "error",
      title: `${itemName(row)} was not ${tie ? "taken off" : "added to"} this thread`,
      description: problem.problem,
    });
}

/** What changes the item beyond the next step the strip names. */
function ItemMenu({
  row,
  threadRef,
  onOpen,
}: {
  readonly row: WorkRowView;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly onOpen: (opened: Exclude<Opened, null>) => void;
}) {
  const finished = row.state === "done" || row.state === "rejected";
  const tie = threadRef && row.threads?.find(tiedTo(threadRef));
  // A draft is no thread yet: Work on it ties its item once the first message is sent.
  const isThread = useQuietThreadShell(threadRef ?? null) !== null;
  // A Proposed item's Reject is beside Accept.
  const rejects = row.state === "accepted" || row.state === "in_progress";
  return (
    <Menu>
      <MenuTrigger render={<Button size="icon-sm" variant="ghost" />} aria-label="Change the item">
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem disabled={finished || !row.item} onClick={() => onOpen("edit")}>
          Edit…
        </MenuItem>
        <MenuItem disabled={finished} onClick={() => onOpen("milestone")}>
          Milestone…
        </MenuItem>
        {rejects ? <MenuItem onClick={() => onOpen("reject")}>Reject…</MenuItem> : null}
        {/* Until releases are followed, a merged item would otherwise never reach Done. */}
        {row.state === "landed" || row.state === "on_dev" ? (
          <MenuItem onClick={() => void confirmDone(row)}>Mark done</MenuItem>
        ) : null}
        {threadRef && (tie || isThread) ? (
          <MenuItem onClick={() => void changeTie(row, threadRef, tie)}>
            {tie ? "Take off this thread" : "Add to this thread"}
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

/**
 * One Work Item, the same wherever it stands: beside a list, over it, in a window, or in a thread's
 * right panel. Its host decides what each size means there.
 */
export function WorkItemView({
  row: listed,
  list,
  mode,
  covers = false,
  threadRef,
  onMode,
  onMove,
  onClose,
  ...where
}: WhereActions & {
  readonly row: WorkRowView;
  /** The thread whose right panel shows it. */
  readonly threadRef?: ScopedThreadRef;
  /** The list it was opened from, as the person sees it: the arrows walk this. */
  readonly list: ReadonlyArray<WorkRowView>;
  /** Null where there is no room for another size. */
  readonly mode: OpenMode | null;
  /** It stands in the place of the list, so its way out is back to it. */
  readonly covers?: boolean;
  readonly onMode: (mode: OpenMode) => void;
  readonly onMove: (row: WorkRowView) => void;
  readonly onClose: () => void;
}) {
  const { row, loading } = useWholeRow(listed);
  const [opened, setOpened] = useState<Opened>(null);
  const mayChange = useMayChangeWork();
  const areas = useProducts().find((product) => product.name === row.project.product)?.areas ?? [];
  const key = itemKey(row);
  const index = list.findIndex((entry) => itemKey(entry) === key);
  const previous = list[index - 1];
  const next = index < 0 ? undefined : list[index + 1];
  const places = usePlaces(row, where);
  const { area } = row;

  return (
    <article aria-label={itemName(row)} className="@container/item h-full min-h-0 bg-background">
      <div className="mx-auto flex h-full max-w-5xl flex-col @min-[64.5rem]/item:border-x">
        <PanelHeader
          project={row.project.name}
          name={itemName(row)}
          noun="item"
          position={index < 0 || list.length < 2 ? null : { at: index + 1, of: list.length }}
          onPrevious={previous && (() => onMove(previous))}
          onNext={next && (() => onMove(next))}
          mode={mode}
          covers={covers}
          onMode={onMode}
          onClose={onClose}
          actions={
            mayChange ? <ItemMenu row={row} threadRef={threadRef} onOpen={setOpened} /> : null
          }
        />
        <EditDialog
          row={row}
          areas={areas}
          open={opened === "edit"}
          onClose={() => setOpened(null)}
        />
        <MilestoneDialog row={row} open={opened === "milestone"} onClose={() => setOpened(null)} />
        <DecideDialog
          row={row}
          decision={opened === "reject" ? "reject" : null}
          onClose={() => setOpened(null)}
        />

        <div key={key} className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
          <header className="px-4 pt-1 pb-4 @lg/item:px-5">
            <h2 className="text-xl leading-snug font-semibold [overflow-wrap:anywhere]">
              {row.title}
            </h2>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground sm:text-xs">
              <StatusBadge row={row} />
              <span>{PRIORITY[row.priority]}</span>
              {row.size ? <span>Size {row.size.toUpperCase()}</span> : null}
              {area ? <span>{area.charAt(0).toUpperCase() + area.slice(1)}</span> : null}
            </div>
          </header>
          <WorkItemStrip row={row} />
          <div className="flex-1 @3xl/item:grid @3xl/item:grid-cols-[minmax(0,1fr)_21rem] @3xl/item:grid-rows-[auto_1fr]">
            <div className="min-w-0">
              {!loading && isBare(row) ? <NothingWritten row={row} /> : null}
              <WorkItemMain row={row} onOpen={where.onOpen} />
            </div>
            {places.length > 0 ? (
              <div className="min-w-0 border-t px-4 py-4 @lg/item:px-5 @3xl/item:col-start-2 @3xl/item:row-span-2 @3xl/item:row-start-1 @3xl/item:border-t-0 @3xl/item:border-l">
                <WorkItemWhere places={places} />
              </div>
            ) : null}
            <div className="min-w-0 pb-6 @3xl/item:col-start-1">
              <WorkItemFolds row={row} onOpen={where.onOpen} />
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}
