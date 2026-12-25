import { useGT, T } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { SpaceAgentRun } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useRelativeText } from "../SpacePageEditedBy";
import { useSpaceAgentActor } from "../history/useSpaceActorName";
import { SpaceAgentReviewPane } from "./SpaceAgentReviewPane";
import { SpaceAgentReviewRow } from "./SpaceAgentReviewRow";
import { spaceAgentReviewAtom, type SpaceAgentReviewTarget } from "./reviewState";
import { useSpaceAgentReview } from "./useSpaceAgentReview";

function ReviewSubtitle({
  environmentId,
  run,
  createdAt,
}: {
  readonly environmentId: EnvironmentId;
  readonly run: SpaceAgentRun;
  readonly createdAt: string;
}) {
  const gt = useGT();
  const { name, threadRef } = useSpaceAgentActor(environmentId, run.actor);
  const when = useRelativeText(createdAt);
  return (
    <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
      <span>{gt`By ${{ name }} · ${{ when }}`}</span>
      {threadRef === null ? null : (
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(threadRef)}
          className="underline-offset-2 hover:text-foreground hover:underline"
        >
          <T>Open session</T>
        </Link>
      )}
    </p>
  );
}

export function SpaceAgentReviewHost() {
  const target = useAtomValue(spaceAgentReviewAtom);
  if (target === null) return null;
  return (
    <SpaceAgentReviewDialog
      key={JSON.stringify([target.environmentId, target.pageId])}
      target={target}
      onClose={() => appAtomRegistry.set(spaceAgentReviewAtom, null)}
    />
  );
}

function SpaceAgentReviewDialog({
  target,
  onClose,
}: {
  readonly target: SpaceAgentReviewTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { environmentId, pageId } = target;
  const review = useSpaceAgentReview(target);
  const { run, diff, items, revisions, diffQuery } = review;
  const [picked, setPicked] = useState<string | null>(null);
  const selected = items.find((item) => item.change.blockId === picked) ?? items[0];
  const locked = review.busy || !review.settled;
  const createdAt = revisions.data?.entries.find(
    (entry) => entry.revision === run?.last,
  )?.createdAt;

  const note = (text: string, role: "status" | "alert" = "status") => (
    <p role={role} className="text-sm text-muted-foreground">
      {text}
    </p>
  );
  const body = () => {
    if (!review.supported || (revisions.data !== null && run === null))
      return note(gt`No agent changes to review on this page.`);
    if (run === null || diff === null)
      return diffQuery.error !== null || revisions.error !== null
        ? note(diffQuery.error ?? revisions.error ?? "", "alert")
        : note(gt`Loading changes…`);
    if (diff.status === "unavailable")
      return note(gt`These changes are no longer kept in version history.`, "alert");
    if (items.length === 0) return note(gt`No agent changes to review on this page.`);
    return (
      <div className="flex flex-col gap-3">
        {review.pending.length > 0 ? (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={locked} onClick={review.keepAll}>
              <T>Keep all</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={locked || !review.canReject || review.rejectAllDisabled}
              onClick={() => void review.rejectAll()}
            >
              <T>Reject all</T>
            </Button>
          </div>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-[16rem_minmax(0,1fr)]">
          <ul
            aria-label={gt`Changes`}
            className="flex max-h-[28vh] sm:max-h-[55vh] flex-col gap-1 overflow-y-auto"
          >
            {items.map((item) => (
              <SpaceAgentReviewRow
                key={item.change.blockId}
                item={item}
                selected={item === selected}
                locked={locked}
                canReject={review.canReject}
                onSelect={() => setPicked(item.change.blockId)}
                onKeep={() => review.keep(item)}
                onUnkeep={() => review.unkeep(item)}
                onReject={() => void review.reject(item)}
                onUndoReject={() => void review.undoReject(item)}
              />
            ))}
          </ul>
          <div className="max-h-[28vh] sm:max-h-[55vh] min-w-0 overflow-y-auto">
            {selected === undefined ? null : (
              <SpaceAgentReviewPane key={selected.change.blockId} pageId={pageId} item={selected} />
            )}
          </div>
        </div>
        {diff.truncated
          ? note(gt`Showing the first ${{ count: String(diff.changes.length) }} changes`)
          : null}
        {run.complete ? null : note(gt`Earlier edits from this run are no longer kept.`)}
        {review.pending.length > 0 && review.rejectAllDisabled
          ? note(gt`Too many changes to reject at once. Use Version history.`)
          : null}
        {review.message === null ? null : note(review.message, "alert")}
      </div>
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            <T>Review changes</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Undo an agent's edits block by block. Rejecting brings back the earlier content as
              your edit, and you can undo it.
            </T>
          </DialogDescription>
          {run === null || createdAt === undefined ? null : (
            <ReviewSubtitle environmentId={environmentId} run={run} createdAt={createdAt} />
          )}
        </DialogHeader>
        <DialogPanel>{body()}</DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
