import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { EyeIcon, HardHatIcon } from "lucide-react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { openSideThread } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "~/threadRoutes";

import { TOP_STATUS_ICONS, TopStatusIcon } from "../../sidebar/SidebarThreadRow";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { EnvironmentSubagentAvatar } from "../V2LifecycleRow";
import { usePairRoleLabel, usePairSeatStatusLabel } from "./pairCopy";
import type { PairSeatStatusKind, PairSeatView } from "./pairView.logic";
import { formatUsd } from "./usePairActions";

/** The sidebar row's icons and tones, so a seat reads the same in both places. */
const SEAT_STATUS_STYLE: Record<
  PairSeatStatusKind,
  { readonly icon: keyof typeof TOP_STATUS_ICONS; readonly className: string }
> = {
  starting: { icon: "working", className: "text-muted-foreground" },
  working: { icon: "working", className: "text-info-foreground" },
  idle: { icon: "waiting", className: "text-muted-foreground" },
  decision: { icon: "decision", className: "text-warning-foreground" },
  paused: { icon: "waiting", className: "text-muted-foreground" },
  late: { icon: "waiting", className: "text-warning-foreground" },
  stuck: { icon: "failed", className: "text-warning-foreground" },
  failed: { icon: "failed", className: "text-error-foreground" },
  stopped: { icon: "waiting", className: "text-muted-foreground" },
  done: { icon: "done", className: "text-success-foreground" },
};

const rowClassName =
  "group/seat col-span-full grid grid-cols-subgrid items-center gap-y-0.5 rounded-md px-2 py-1.5 text-left";

/**
 * One seat of a pair, laid on the card's shared grid: avatar, role and status, then spend and what
 * the seat is doing. Below the card's narrow width the status drops under the role.
 */
export function PairSeatRow(props: {
  readonly environmentId: EnvironmentId;
  readonly plannerThreadId: ThreadId | null;
  readonly view: PairSeatView;
  /** Replaces the seat's step, such as the question a decision waits on. */
  readonly detail: string;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly machine: string | null;
}) {
  const { environmentId, view } = props;
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const roleLabel = usePairRoleLabel()(view.role);
  const status: PairSeatStatusKind = view.threadId === null ? "starting" : view.status;
  const statusLabel = usePairSeatStatusLabel()(status);
  const style = SEAT_STATUS_STYLE[status];
  const RoleIcon = view.role === "driver" ? HardHatIcon : EyeIcon;
  const startedMs = status === "working" && view.since !== null ? Date.parse(view.since) : NaN;
  // Minutes are the finest unit shown, so the row and its description change once a minute.
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const duration = Number.isNaN(startedMs)
    ? null
    : formatWorkingDurationLabel(toServerClock(environmentId, nowMs) - startedMs, messages);
  const statusText = duration === null ? statusLabel : `${statusLabel} ${duration}`;
  const description =
    props.machine === null
      ? gt("{role} · {status} · {model}", {
          role: roleLabel,
          status: statusText,
          model: view.model,
        })
      : gt("{role} · {status} · {model} on {machine}", {
          role: roleLabel,
          status: statusText,
          model: view.model,
          machine: props.machine,
        });

  const content = (
    <>
      <span className="row-span-2 flex self-start @max-md/pair-card:row-span-3">
        {props.providerInstanceId === null ? (
          <span aria-hidden className="size-6" />
        ) : (
          <EnvironmentSubagentAvatar
            environmentId={environmentId}
            providerInstanceId={props.providerInstanceId}
          />
        )}
      </span>
      <span
        data-seat-role=""
        className="col-start-2 row-start-1 flex shrink-0 items-center gap-1 text-xs font-medium whitespace-nowrap text-foreground"
      >
        <RoleIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        {roleLabel}
      </span>
      <span
        data-seat-status={status}
        className={cn(
          "col-start-3 row-start-1 flex min-w-0 flex-wrap items-center justify-end gap-x-1 text-xs font-medium",
          "@max-md/pair-card:col-start-2 @max-md/pair-card:row-start-2 @max-md/pair-card:justify-start",
          style.className,
        )}
      >
        <TopStatusIcon icon={style.icon} className="size-3" />
        <span className="whitespace-nowrap">{statusLabel}</span>
        {duration === null ? null : (
          <span className="whitespace-nowrap tabular-nums">{duration}</span>
        )}
      </span>
      <span
        data-seat-detail=""
        className="col-[2/-1] row-start-2 min-w-0 text-2xs leading-relaxed text-muted-foreground wrap-anywhere @max-md/pair-card:row-start-3"
      >
        <span className="tabular-nums">{formatUsd(view.spendUsd)}</span>
        {props.detail === "" ? null : ` · ${props.detail}`}
      </span>
    </>
  );

  const threadId = view.threadId;
  const plannerThreadId = props.plannerThreadId;
  const open =
    threadId === null
      ? null
      : (intent: Parameters<typeof openSideThread>[0]["intent"]) =>
          openSideThread({
            threadRef: scopeThreadRef(environmentId, threadId),
            panelRef:
              plannerThreadId === null ? null : scopeThreadRef(environmentId, plannerThreadId),
            intent,
            navigate: (threadRef) =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              }),
          });

  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          open === null ? (
            <div data-seat={view.role} aria-description={description} className={rowClassName} />
          ) : (
            <button
              type="button"
              data-seat={view.role}
              aria-label={description}
              {...trigger(open)}
              className={cn(
                rowClassName,
                "cursor-pointer transition-colors hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              )}
            />
          )
        }
      >
        {content}
      </TooltipTrigger>
      <TooltipPopup>{description}</TooltipPopup>
    </Tooltip>
  );
}
