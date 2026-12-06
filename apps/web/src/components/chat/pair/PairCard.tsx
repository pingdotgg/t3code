import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { DispatchPair, DispatchPairRole, EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";

import { useThreadShell } from "../../../state/entities";
import { environmentPresentations } from "../../../state/presentation";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { EnvironmentSubagentAvatar } from "../V2LifecycleRow";
import { WorkLogBlock } from "../WorkLog";
import { PairLoadFooter, PartsLine, type LinePart } from "./PairLoadFooter";
import { PairMenu } from "./PairMenu";
import { PairSeatRow } from "./PairSeatRow";
import {
  pairElapsedMs,
  pairSeatViews,
  pairShowsLoadFooter,
  pairSpendTone,
  type PairSeatThreadState,
} from "./pairView.logic";
import { formatUsd } from "./usePairActions";

export function pairSeatThreadState(
  shell: EnvironmentThreadShell | null,
): PairSeatThreadState | null {
  if (shell === null) return null;
  return {
    running: threadRuntimeIsActive(shell.runtime),
    runStartedAt: resolveThreadWorkingStartedAt(shell),
    errored: shell.runtime?.status === "failed",
    errorMessage: shell.runtime?.lastError ?? null,
  };
}

function useSeatShell(environmentId: EnvironmentId, pair: DispatchPair, role: DispatchPairRole) {
  const threadId = pair.seats.find((seat) => seat.role === role)?.threadId ?? null;
  return useThreadShell(threadId === null ? null : scopeThreadRef(environmentId, threadId));
}

/** A dispatch pair started from this chat: its progress, spend, both seats and the machine. */
export function PairCard(props: {
  readonly environmentId: EnvironmentId;
  readonly pair: DispatchPair;
}) {
  const { environmentId, pair } = props;
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(true);
  const driverShell = useSeatShell(environmentId, pair, "driver");
  const supervisorShell = useSeatShell(environmentId, pair, "supervisor");
  const machine = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.entry.target.label ?? null,
  );
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);

  const views = pairSeatViews(pair, {
    driver: pairSeatThreadState(driverShell),
    supervisor: pairSeatThreadState(supervisorShell),
  });
  const shells = { driver: driverShell, supervisor: supervisorShell };
  const decision = pair.decisions.find((candidate) => candidate.needsPerson) ?? null;
  const tone = pairSpendTone(pair);
  const elapsedMs = pairElapsedMs(pair, toServerClock(environmentId, nowMs));
  const { wave, wavesTotal, partsMerged, partsTotal } = pair.progress;
  const progress: Array<LinePart> = [
    { key: "wave", node: gt("Wave {wave} of {total}", { wave, total: wavesTotal }) },
    {
      key: "parts",
      node: gt("{merged} of {total} parts merged", { merged: partsMerged, total: partsTotal }),
    },
  ];
  if (elapsedMs !== null) {
    progress.push({ key: "elapsed", node: formatWorkingDurationLabel(elapsedMs, messages) });
  }
  const spendNote =
    tone === "reached"
      ? gt("Ceiling reached")
      : tone === "near"
        ? gt("{percent}% of ceiling", { percent: Math.floor(pair.spend.fraction * 100) })
        : null;
  const avatars = views.flatMap((view) => {
    const instanceId = shells[view.role]?.modelSelection.instanceId;
    return instanceId === undefined ? [] : [{ role: view.role, instanceId }];
  });

  return (
    <WorkLogBlock>
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        data-pair-card=""
        className="group/pair-card @container/pair-card"
      >
        <div className="flex min-w-0 items-start gap-1">
          <CollapsibleTrigger className="flex min-w-0 flex-1 items-start gap-2.5 rounded-md py-1.5 pe-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70">
            {avatars.length > 0 ? (
              <span aria-hidden className="flex shrink-0 items-center -space-x-1.5">
                {avatars.map(({ role, instanceId }) => (
                  <EnvironmentSubagentAvatar
                    key={role}
                    environmentId={environmentId}
                    providerInstanceId={instanceId}
                  />
                ))}
              </span>
            ) : null}
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-baseline justify-between gap-x-2.5">
                <span
                  data-pair-slug=""
                  className="text-xs font-semibold whitespace-nowrap text-foreground"
                >
                  {pair.initiative}
                </span>
                <span
                  data-pair-spend=""
                  className="flex flex-wrap items-center gap-x-1.5 text-xs font-medium tabular-nums"
                >
                  <span className="whitespace-nowrap text-foreground">
                    {gt("{total} of {ceiling}", {
                      total: formatUsd(pair.spend.totalUsd),
                      ceiling: formatUsd(pair.spend.ceilingUsd),
                    })}
                  </span>
                  {spendNote === null ? null : (
                    <span
                      data-pair-spend-note=""
                      className="flex items-center gap-1 whitespace-nowrap text-warning-foreground"
                    >
                      <TriangleAlertIcon aria-hidden className="size-3 shrink-0" />
                      {spendNote}
                    </span>
                  )}
                </span>
              </span>
              <span
                data-pair-progress=""
                className="block text-2xs text-muted-foreground tabular-nums"
              >
                <PartsLine parts={progress} />
              </span>
            </span>
            <ChevronDownIcon
              aria-hidden
              className={cn("mt-0.5 size-3.5 shrink-0 text-muted-foreground", open && "rotate-180")}
            />
          </CollapsibleTrigger>
          <PairMenu environmentId={environmentId} pair={pair} />
        </div>
        <CollapsiblePanel animate={false}>
          <div className="mt-1 mb-1 rounded-lg border border-border/60 bg-card/30 p-1">
            <div className="grid grid-cols-[auto_max-content_minmax(0,1fr)] gap-x-2.5 @max-md/pair-card:grid-cols-[auto_minmax(0,1fr)]">
              {views.map((view) => (
                <PairSeatRow
                  key={view.role}
                  environmentId={environmentId}
                  plannerThreadId={pair.parentThreadId}
                  view={view}
                  detail={
                    view.status === "decision" && decision !== null ? decision.question : view.step
                  }
                  providerInstanceId={shells[view.role]?.modelSelection.instanceId ?? null}
                  machine={machine}
                />
              ))}
            </div>
            {pairShowsLoadFooter(pair) ? <PairLoadFooter environmentId={environmentId} /> : null}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </WorkLogBlock>
  );
}
