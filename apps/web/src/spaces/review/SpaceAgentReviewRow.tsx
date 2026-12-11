import { useGT, T } from "gt-react";
import type { SpaceAgentReviewItem } from "@t2code/client-runtime/spaces";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

function ReviewText({ item }: { readonly item: SpaceAgentReviewItem }) {
  const gt = useGT();
  const { change, before, after } = item;
  const empty = gt`Block without text`;
  if (change.change === "changed" && before !== after)
    return (
      <>
        <span className="line-clamp-2 text-muted-foreground line-through">{before || empty}</span>
        <span className="line-clamp-2">{after || empty}</span>
      </>
    );
  return (
    <span className="line-clamp-2">{(change.change === "removed" ? before : after) || empty}</span>
  );
}

function ReviewState({ item }: { readonly item: SpaceAgentReviewItem }) {
  if (item.state === "kept")
    return (
      <Badge variant="success" size="sm">
        <T>Kept</T>
      </Badge>
    );
  if (item.state === "rejected")
    return (
      <Badge variant="secondary" size="sm">
        <T>Rejected</T>
      </Badge>
    );
  if (item.state !== "edited_since") return null;
  return (
    <Tooltip>
      <TooltipTrigger render={<span />}>
        <Badge variant="warning" size="sm">
          <T>Edited since</T>
        </Badge>
      </TooltipTrigger>
      <TooltipPopup side="left">
        <T>This block changed after the agent's edit</T>
      </TooltipPopup>
    </Tooltip>
  );
}

/** One changed block: what happened to it, the state of its review, and the actions that fit that state. */
export function SpaceAgentReviewRow({
  item,
  selected,
  locked,
  canReject,
  onSelect,
  onKeep,
  onUnkeep,
  onReject,
  onUndoReject,
}: {
  readonly item: SpaceAgentReviewItem;
  readonly selected: boolean;
  readonly locked: boolean;
  readonly canReject: boolean;
  readonly onSelect: () => void;
  readonly onKeep: () => void;
  readonly onUnkeep: () => void;
  readonly onReject: () => void;
  readonly onUndoReject: () => void;
}) {
  const gt = useGT();
  const kind =
    item.change.change === "added"
      ? gt`Added`
      : item.change.change === "removed"
        ? gt`Removed`
        : item.change.change === "moved"
          ? gt`Moved to another page`
          : gt`Changed`;
  return (
    <li
      className={cn(
        "flex flex-col gap-1 rounded-md px-2 py-1.5 text-sm",
        selected ? "bg-accent" : "hover:bg-accent/60",
      )}
    >
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={onSelect}
        className="flex min-w-0 flex-col items-start gap-0.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex w-full items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">{kind}</span>
          <ReviewState item={item} />
        </span>
        <ReviewText item={item} />
      </button>
      <span className="flex gap-1">
        {item.state === "pending" ? (
          <>
            <Button size="xs" variant="outline" disabled={locked} onClick={onKeep}>
              <T>Keep</T>
            </Button>
            <Button size="xs" variant="outline" disabled={locked || !canReject} onClick={onReject}>
              <T>Reject</T>
            </Button>
          </>
        ) : item.state === "kept" ? (
          <Button size="xs" variant="ghost" disabled={locked} onClick={onUnkeep}>
            <T>Undo</T>
          </Button>
        ) : item.state === "rejected" ? (
          <Button size="xs" variant="ghost" disabled={locked || !canReject} onClick={onUndoReject}>
            <T>Undo</T>
          </Button>
        ) : null}
      </span>
    </li>
  );
}
