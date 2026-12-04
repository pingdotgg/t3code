import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { PairCard } from "./PairCard";
import { PairStartCard } from "./PairStartCard";
import { useDispatchPairSnapshot, usePairForThread } from "./pairState";

/**
 * A planner's dispatch pair at the end of its timeline: the start card while it is proposed, the
 * pair card afterwards, and one quiet line for a declined pair, which never had seats to show.
 * Seats and threads without a pair show nothing.
 */
export function PairTimelineSlot(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const gt = useGT();
  const found = usePairForThread(environmentId, threadId);
  const snapshot = useDispatchPairSnapshot(environmentId);
  if (found === null || found.role !== "planner") return null;
  const { pair } = found;
  const unreadable = snapshot !== null && snapshot.status !== "ready";
  const staleText = gt("Dispatch can't be read right now. Showing what it last reported.");

  return (
    <div className="chat-content-lane">
      {pair.lifecycle === "proposed" ? (
        <PairStartCard environmentId={environmentId} plannerThreadId={threadId} pair={pair} />
      ) : pair.lifecycle === "declined" ? (
        <p data-pair-declined="" className="px-1 py-1.5 text-xs text-muted-foreground">
          {gt("The {initiative} pair isn't running from this chat.", {
            initiative: pair.initiative,
          })}
        </p>
      ) : (
        <PairCard environmentId={environmentId} pair={pair} />
      )}
      {unreadable ? (
        <p role="status" data-pair-stale="" className="px-1 pb-2 text-xs text-muted-foreground">
          {snapshot.detail === "" ? (
            staleText
          ) : (
            <SharedTooltipTrigger render={<span />} label={snapshot.detail}>
              {staleText}
            </SharedTooltipTrigger>
          )}
        </p>
      ) : null}
    </div>
  );
}
