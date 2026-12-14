/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { PlayIcon } from "lucide-react";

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
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { buildOf, milestoneWork } from "../panel/milestone";
import { pretend } from "../panel/pretend";
import { itemKey, itemName, linesToAgree } from "../panel/workItem";
import type { MilestoneView as MilestoneEntry, WorkRowView } from "../products/model";
import { itemStatus, KIND_ICON, STATUS_LOOK } from "../shared/look";
import { StatusBadge } from "../shared/WorkItemRow";

export type Pending =
  | { readonly kind: "item"; readonly row: WorkRowView }
  | { readonly kind: "milestone"; readonly milestone: MilestoneEntry };

const counted = (count: number) => `${count} ${count === 1 ? "item" : "items"}`;

/** The spec lines that accepting an item also agrees to. */
function AgreedLines({ row }: { readonly row: WorkRowView }) {
  const lines = linesToAgree(row);
  if (lines.length === 0) return null;
  return (
    <div className="text-xs text-muted-foreground">
      <p>
        Accepting also agrees to {lines.length === 1 ? "this line" : "these lines"} of its spec:
      </p>
      <ul className="mt-1 flex list-disc flex-col gap-1 pl-4">
        {lines.map((line) => (
          <li key={line.number}>{line.text}</li>
        ))}
      </ul>
    </div>
  );
}

function ItemQuestion({
  row,
  onClose,
}: {
  readonly row: WorkRowView;
  readonly onClose: () => void;
}) {
  const proposed = row.state === "proposed";
  const name = itemName(row);
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {proposed ? "Work on" : "Start"} {name}
        </DialogTitle>
        <DialogDescription>{row.title}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <StatusBadge row={row} />
        {proposed ? (
          <>
            <p className="text-sm">
              Opens a thread on its own branch with this item, for you to steer. Choosing this
              accepts the item.
            </p>
            <AgreedLines row={row} />
          </>
        ) : (
          <ol className="flex flex-col gap-1.5 text-sm">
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
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={() => {
            pretend(`${proposed ? "Accepted" : "Started"} ${name}`);
            onClose();
          }}
        >
          {proposed ? "Accept and open a thread" : "Start"}
        </Button>
      </DialogFooter>
    </>
  );
}

function RunGroup({
  title,
  rows,
}: {
  readonly title: string;
  readonly rows: ReadonlyArray<WorkRowView>;
}) {
  if (rows.length === 0) return null;
  return (
    <section aria-label={title}>
      <h3 className="pb-1 text-xs font-medium text-muted-foreground">
        {title} · {rows.length}
      </h3>
      <ul className="flex flex-col">
        {rows.map((row) => {
          const Icon = KIND_ICON[row.kind];
          return (
            <li key={itemKey(row)} className="flex items-start gap-2.5 py-1.5">
              <Icon
                aria-hidden
                className={cn("mt-0.5 size-4 shrink-0", STATUS_LOOK[itemStatus(row).key].text)}
              />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-baseline gap-1.5">
                  <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                    {row.number}
                  </span>
                  <SharedTooltipTrigger
                    render={<span className="min-w-0 flex-1 truncate text-sm" />}
                    label={row.title}
                  >
                    {row.title}
                  </SharedTooltipTrigger>
                  {row.state === "in_progress" ? (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {buildOf(row)?.by}
                    </span>
                  ) : null}
                </div>
                <div className="mt-1 empty:hidden">
                  <AgreedLines row={row} />
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function RunQuestion({
  milestone,
  onClose,
}: {
  readonly milestone: MilestoneEntry;
  readonly onClose: () => void;
}) {
  const { rows, toAccept, toStart, building } = milestoneWork(milestone);
  const accepts = toAccept.length;
  const starts = toStart.length + toAccept.filter((row) => row.kind !== "feature").length;
  const does = [
    ...(accepts > 0 ? [`accepts ${counted(accepts)}`] : []),
    ...(starts > 0 ? [`starts ${counted(starts)}`] : []),
  ].join(" and ");
  const openFeature = rows.some(
    (row) => row.kind === "feature" && (row.state === "proposed" || row.state === "accepted"),
  );
  return (
    <>
      <DialogHeader>
        <DialogTitle>Run this Milestone?</DialogTitle>
        <DialogDescription>
          {milestone.title}. Running it {does}
          {starts > 0 ? `, ${starts === 1 ? "" : "each "}in a thread of its own` : ""}.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <RunGroup title="Needs your yes" rows={toAccept} />
        <RunGroup title="Will start" rows={toStart} />
        <RunGroup title="Already running" rows={building} />
        {openFeature ? (
          <p className="text-xs text-muted-foreground">
            A Feature is built through its Stories, so it never starts by itself.
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={() => {
            pretend(`Running ${milestone.title}`);
            onClose();
          }}
        >
          <PlayIcon />
          {accepts > 0 ? `Accept ${accepts} and run` : "Run"}
        </Button>
      </DialogFooter>
    </>
  );
}

/** The question before an item or a Milestone starts. Only its answer accepts or starts anything. */
export function StartDialog({
  pending,
  onClose,
}: {
  readonly pending: Pending | null;
  readonly onClose: () => void;
  /** Not used any more: the lists to pick from are gone. The page still passes these. */
  readonly rows?: ReadonlyArray<WorkRowView>;
  readonly milestones?: ReadonlyArray<MilestoneEntry>;
  readonly onPick?: (next: Pending) => void;
}) {
  return (
    <Dialog open={pending !== null} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-lg">
        {pending?.kind === "item" ? (
          <ItemQuestion row={pending.row} onClose={onClose} />
        ) : pending?.kind === "milestone" ? (
          <RunQuestion milestone={pending.milestone} onClose={onClose} />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
