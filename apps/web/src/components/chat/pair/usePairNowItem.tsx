import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/models";
import type { DispatchPair, DispatchPairRole, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CirclePauseIcon,
  CircleStopIcon,
  ClockAlertIcon,
  RotateCwIcon,
  SignpostIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatShortTimestamp } from "~/timestampFormat";

import { useThreadShell } from "../../../state/entities";
import { InlineButton } from "../../ui/button";
import type { ThreadNowItem } from "../ThreadNow";
import { pairSeatThreadState } from "./PairCard";
import { dispatchPairAtoms, usePairForThread } from "./pairState";
import { pairNow, type PairAction } from "./pairView.logic";
import { RaiseCeilingDialog } from "./RaiseCeilingDialog";
import {
  formatUsd,
  usePairActionLabel,
  usePairActions,
  useReportPairCommand,
} from "./usePairActions";

function seatThreadId(pair: DispatchPair | null, role: DispatchPairRole): ThreadId | null {
  return pair?.seats.find((seat) => seat.role === role)?.threadId ?? null;
}

/**
 * The one line a planner's pair puts at the end of its timeline: the state that most needs the
 * person, with the action that helps. Null on any thread that is not the pair's planner.
 */
export function usePairNowItem(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadNowItem | null {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const found = usePairForThread(environmentId, threadId);
  const pair = found?.role === "planner" ? found.pair : null;
  const driverThreadId = seatThreadId(pair, "driver");
  const driverShell = useThreadShell(
    driverThreadId === null ? null : scopeThreadRef(environmentId, driverThreadId),
  );
  const { run, busy, allowed } = usePairActions(environmentId, pair);
  const label = usePairActionLabel();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const answerDecision = useAtomCommand(dispatchPairAtoms.answerDecision, {
    reportFailure: false,
  });
  const canAnswer =
    useAtomValue(dispatchPairAtoms.answerDecision.permissionAtom(environmentId)) === true;
  const report = useReportPairCommand();
  const [answering, setAnswering] = useState(false);
  const nowMs = toServerClock(environmentId, Date.parse(`${useNowMinute()}:00Z`));

  if (pair === null) return null;
  const now = pairNow(pair, pairSeatThreadState(driverShell));
  if (now === null) return null;

  const id = `pair:${pair.initiative}:${now.kind}`;
  const ceiling = formatUsd(pair.spend.ceilingUsd);
  const time = (iso: string | null) =>
    iso === null ? null : formatShortTimestamp(iso, timestampFormat) || null;
  const warning = (text: string) => <span className="text-warning-foreground">{text}</span>;
  const action = (target: PairAction) => (
    <InlineButton disabled={busy !== null || !allowed(target)} onClick={() => void run(target)}>
      {label(target)}
    </InlineButton>
  );
  const openSeat = (role: DispatchPairRole, text: string) => {
    const seatId = seatThreadId(pair, role);
    return (
      <InlineButton
        disabled={seatId === null}
        onClick={() => {
          if (seatId === null) return;
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(environmentId, seatId)),
          });
        }}
      >
        {text}
      </InlineButton>
    );
  };
  const raiseCeiling = <RaiseCeilingDialog environmentId={environmentId} pair={pair} />;

  switch (now.kind) {
    case "at-ceiling": {
      const since = time(now.since);
      const partsLeft = Math.max(0, pair.progress.partsTotal - pair.progress.partsMerged);
      return {
        id,
        icon: <CirclePauseIcon className="text-warning-foreground" />,
        title: warning(
          since === null
            ? gt("Paused at the {ceiling} ceiling", { ceiling })
            : gt("Paused at the {ceiling} ceiling since {time}", { ceiling, time: since }),
        ),
        description:
          partsLeft === 0
            ? undefined
            : gt("{count, plural, one {{count} part left.} other {{count} parts left.}}", {
                count: partsLeft,
              }),
        actions: raiseCeiling,
        needsPerson: true,
      };
    }
    case "near-ceiling":
      return {
        id,
        icon: <TriangleAlertIcon className="text-warning-foreground" />,
        title: warning(
          gt("{percent}% of the {ceiling} ceiling spent", {
            percent: now.fractionPercent,
            ceiling,
          }),
        ),
        description: gt("Dispatch pauses the pair at {ceiling}.", { ceiling }),
        actions: raiseCeiling,
      };
    case "driver-failed":
      return {
        id,
        icon: <CircleAlertIcon className="text-error-foreground" />,
        title: <span className="text-error-foreground">{gt("Driver stopped with an error")}</span>,
        description: now.errorMessage ?? undefined,
        actions: openSeat("driver", gt("Message driver")),
        needsPerson: true,
      };
    case "gate-failing":
      return {
        id,
        icon: <TriangleAlertIcon className="text-warning-foreground" />,
        title: warning(gt("Driver stuck on {part}", { part: now.part })),
        description: now.detail === "" ? undefined : now.detail,
        actions: action("check-in"),
      };
    case "missed-checkin": {
      const lastMs = Date.parse(pair.supervision.lastCheckinAt ?? now.since ?? "");
      return {
        id,
        icon: <ClockAlertIcon className="text-warning-foreground" />,
        title: warning(
          Number.isNaN(lastMs)
            ? gt("Supervisor hasn't checked in")
            : gt("Supervisor hasn't checked in for {duration}", {
                duration: formatWorkingDurationLabel(nowMs - lastMs, messages),
              }),
        ),
        description: gt("The driver is still working unsupervised."),
        actions: action("check-in"),
      };
    }
    case "restarting": {
      const at = time(now.since);
      return {
        id,
        icon: <RotateCwIcon className="text-info-foreground" />,
        title: (
          <span className="text-info-foreground">
            {at === null ? gt("RuCode restarted") : gt("RuCode restarted at {time}", { time: at })}
          </span>
        ),
        description: gt("Dispatch is checking which parts finished before the driver continues."),
      };
    }
    case "continued": {
      const at = time(now.since);
      return {
        id,
        icon: <CircleCheckIcon />,
        title:
          at === null
            ? gt("Continued after the restart")
            : gt("Continued at {time} after the restart", { time: at }),
      };
    }
    case "degraded":
    case "needs-person":
      return {
        id,
        icon: <TriangleAlertIcon className="text-warning-foreground" />,
        title: warning(
          now.kind === "degraded"
            ? gt("Dispatch reports a problem with this pair")
            : gt("The supervisor needs you"),
        ),
        description: now.detail === "" ? undefined : now.detail,
        actions: openSeat("supervisor", gt("Open supervisor")),
        needsPerson: true,
      };
    case "decision": {
      const { decision } = now;
      const options = [
        ...decision.options.filter((option) => option.key === decision.recommended),
        ...decision.options.filter((option) => option.key !== decision.recommended),
      ];
      const answer = async (optionKey: string) => {
        setAnswering(true);
        const result = await answerDecision({
          environmentId,
          input: { slug: pair.initiative, decisionId: decision.id, optionKey },
        });
        setAnswering(false);
        report(result);
      };
      return {
        id: `${id}:${decision.id}`,
        icon: <SignpostIcon className="text-warning-foreground" />,
        title: warning(decision.question),
        actions: options.map((option) => (
          <InlineButton
            key={option.key}
            disabled={answering || !canAnswer}
            onClick={() => void answer(option.key)}
          >
            {option.label}
          </InlineButton>
        )),
        needsPerson: true,
      };
    }
    case "supervision-paused":
      return {
        id,
        icon: <CirclePauseIcon />,
        title: gt("Supervision paused"),
        description: gt("The driver keeps working; no check-ins until you resume."),
        actions: action("resume-supervision"),
      };
    case "stopped": {
      const at = time(now.at);
      return {
        id,
        icon: <CircleStopIcon />,
        title: at === null ? gt("Pair stopped") : gt("Pair stopped at {time}", { time: at }),
        actions: action("settle"),
      };
    }
  }
}
