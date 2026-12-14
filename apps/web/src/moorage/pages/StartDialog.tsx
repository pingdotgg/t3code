/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { FlagIcon } from "lucide-react";
import type { ReactNode } from "react";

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
import { toastManager } from "~/components/ui/toast";
import {
  stateVariant,
  type MilestoneView as MilestoneEntry,
  type WorkRowView,
} from "../products/model";

export type Pending =
  | { kind: "item"; row: WorkRowView }
  | { kind: "pick-item" }
  | { kind: "milestone"; milestone: MilestoneEntry }
  | { kind: "pick-milestone" };

export function StartDialog({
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
