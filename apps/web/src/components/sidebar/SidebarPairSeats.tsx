import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { dispatchPairForThread } from "@t3tools/client-runtime/state/dispatch-pair";
import {
  formatWorkingDurationLabel,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { EyeIcon, HardHatIcon } from "lucide-react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { SidebarMenuSub, SidebarMenuSubButton, SidebarMenuSubItem } from "~/components/ui/sidebar";
import { useThreadShell } from "~/state/entities";

import { dispatchPairAtoms, usePairForThread } from "../chat/pair/pairState";
import { usePairRoleLabel, usePairSeatStatusLabel } from "../chat/pair/pairCopy";
import {
  pairSeatViews,
  type PairSeatStatusKind,
  type PairSeatThreadState,
  type PairSeatView,
} from "../chat/pair/pairView.logic";
import { resolveWorkingStartedAt } from "../Sidebar.logic";
import { TOP_STATUS_ICONS, TopStatusIcon, WorkingDuration } from "./SidebarThreadRow";

export interface SidebarPairSeatIndex {
  /** Scoped thread keys of the seat threads the pair snapshots list. */
  readonly seatKeys: ReadonlySet<string>;
  /** Scoped thread keys of the planner threads that have seats to draw under them. */
  readonly plannerKeys: ReadonlySet<string>;
}

const EMPTY_INDEX: SidebarPairSeatIndex = { seatKeys: new Set(), plannerKeys: new Set() };

function sameKeys(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...right].every((key) => left.has(key));
}

const pairSeatIndexAtom = Atom.family((key: string) => {
  const environmentIds: ReadonlyArray<EnvironmentId> = JSON.parse(key);
  return Atom.make((get): SidebarPairSeatIndex => {
    const seatKeys = new Set<string>();
    const plannerKeys = new Set<string>();
    for (const environmentId of environmentIds) {
      const result = get(dispatchPairAtoms.snapshot({ environmentId, input: {} }));
      if (!AsyncResult.isSuccess(result)) continue;
      const plannerIds = new Set(result.value.pairs.flatMap((pair) => pair.parentThreadId ?? []));
      for (const plannerId of plannerIds) {
        // The pair the planner's card shows, so a settled one never hides a newer pair's seats.
        const pair = dispatchPairForThread(result.value, plannerId)?.pair;
        for (const seat of pair?.seats ?? []) {
          if (seat.threadId === null) continue;
          seatKeys.add(scopedThreadKey(scopeThreadRef(environmentId, seat.threadId)));
          plannerKeys.add(scopedThreadKey(scopeThreadRef(environmentId, plannerId)));
        }
      }
    }
    if (seatKeys.size === 0) return EMPTY_INDEX;
    const previous = get.self<SidebarPairSeatIndex>();
    return Option.isSome(previous) &&
      sameKeys(previous.value.seatKeys, seatKeys) &&
      sameKeys(previous.value.plannerKeys, plannerKeys)
      ? previous.value
      : { seatKeys, plannerKeys };
  });
});

export function useSidebarPairSeatIndex(
  environmentIds: ReadonlyArray<EnvironmentId>,
): SidebarPairSeatIndex {
  return useAtomValue(pairSeatIndexAtom(JSON.stringify(environmentIds)));
}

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

function seatThreadState(shell: EnvironmentThreadShell | null): PairSeatThreadState | null {
  if (shell === null) return null;
  return {
    running: threadRuntimeIsActive(shell.runtime),
    runStartedAt: resolveWorkingStartedAt(shell),
    errored: shell.runtime?.status === "failed",
    errorMessage: shell.runtime?.lastError ?? null,
  };
}

type SeatRequest = "approval" | "input";

const SEAT_REQUEST_ICON = { approval: "approval", input: "input" } as const;

function seatRequest(shell: EnvironmentThreadShell | null): SeatRequest | null {
  if (shell === null) return null;
  if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") return "approval";
  if (shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input") return "input";
  return null;
}

function seatThreadRef(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ScopedThreadRef | null {
  return threadId === null ? null : scopeThreadRef(environmentId, threadId);
}

function SeatRow(props: {
  environmentId: EnvironmentId;
  plannerKey: string;
  view: PairSeatView & { readonly threadId: ThreadId };
  request: SeatRequest | null;
  machineLabel: string | null;
  isActive: boolean;
  onActivate: (threadRef: ScopedThreadRef) => void;
}) {
  const { environmentId, view } = props;
  const gt = useGT();
  const messages = useMessages();
  const roleLabel = usePairRoleLabel()(view.role);
  const seatStatusLabel = usePairSeatStatusLabel()(view.status);
  const { request } = props;
  const statusLabel =
    request === "approval"
      ? gt("Approval", { $context: "thread status: needs approval" })
      : request === "input"
        ? gt("Input", { $context: "thread status: needs user input" })
        : seatStatusLabel;
  const style =
    request === null
      ? SEAT_STATUS_STYLE[view.status]
      : {
          icon: SEAT_REQUEST_ICON[request],
          className:
            request === "approval"
              ? "text-warning-foreground"
              : "text-indigo-600 dark:text-indigo-300",
        };
  const RoleIcon = view.role === "driver" ? HardHatIcon : EyeIcon;
  const threadRef = scopeThreadRef(environmentId, view.threadId);
  const threadKey = scopedThreadKey(threadRef);
  const startedMs =
    request === null && view.status === "working" && view.since !== null
      ? Date.parse(view.since)
      : NaN;
  const hasDuration = !Number.isNaN(startedMs);
  // A minute clock: the name read out and shown in the tooltip should not change every second.
  const minute = useNowMinute();
  const nowMs = Date.parse(`${minute}:00Z`);
  const duration = hasDuration
    ? formatWorkingDurationLabel(toServerClock(environmentId, nowMs) - startedMs, messages)
    : null;
  const statusWithDuration = duration === null ? statusLabel : `${statusLabel} ${duration}`;
  const name =
    props.machineLabel === null
      ? gt("{role} · {status} · {model}", {
          role: roleLabel,
          status: statusWithDuration,
          model: view.model,
        })
      : gt("{role} · {status} · {model} on {machine}", {
          role: roleLabel,
          status: statusWithDuration,
          model: view.model,
          machine: props.machineLabel,
        });

  return (
    <SidebarMenuSubItem>
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuSubButton
              render={<button type="button" />}
              isActive={props.isActive}
              aria-label={name}
              aria-current={props.isActive ? "page" : undefined}
              data-sidebar-row={threadKey}
              data-sidebar-parent={props.plannerKey}
              onClick={() => props.onActivate(threadRef)}
              className="w-full text-left"
            />
          }
        >
          <RoleIcon aria-hidden className="size-3.5" />
          <span className="shrink-0 font-medium">{roleLabel}</span>
          {/* One line tall and clipped, so what does not fit wraps out of sight: the duration
              goes first, then the word, with no widths to tune. Every item is a full line tall
              (16px) so a wrapped one starts below the box. */}
          <span
            className={cn(
              "flex h-4 min-w-0 flex-1 flex-wrap content-start items-center gap-x-1 overflow-hidden text-xs font-medium",
              style.className,
            )}
          >
            <TopStatusIcon icon={style.icon} className="my-0.5 size-3" />
            <span className="whitespace-nowrap">{statusLabel}</span>
            {hasDuration ? (
              <span className="whitespace-nowrap" aria-hidden>
                <WorkingDuration environmentId={environmentId} startedAt={view.since} />
              </span>
            ) : null}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="right" align="center">
          {name}
        </TooltipPopup>
      </Tooltip>
    </SidebarMenuSubItem>
  );
}

/** The driver and supervisor of the pair a planner row started, listed under that row. */
export function SidebarPairSeats(props: {
  environmentId: EnvironmentId;
  plannerThreadId: ThreadId;
  machineLabel: string | null;
  activeThreadKey: string | null;
  onActivate: (threadRef: ScopedThreadRef) => void;
}) {
  const { environmentId } = props;
  const found = usePairForThread(environmentId, props.plannerThreadId);
  const pair = found?.role === "planner" ? found.pair : null;
  const driverThreadId = pair?.seats.find((seat) => seat.role === "driver")?.threadId ?? null;
  const supervisorThreadId =
    pair?.seats.find((seat) => seat.role === "supervisor")?.threadId ?? null;
  const driverShell = useThreadShell(seatThreadRef(environmentId, driverThreadId));
  const supervisorShell = useThreadShell(seatThreadRef(environmentId, supervisorThreadId));
  if (pair === null) return null;

  const plannerKey = scopedThreadKey(scopeThreadRef(environmentId, props.plannerThreadId));
  const views = pairSeatViews(pair, {
    driver: seatThreadState(driverShell),
    supervisor: seatThreadState(supervisorShell),
  }).flatMap((view) => (view.threadId === null ? [] : [{ ...view, threadId: view.threadId }]));
  if (views.length === 0) return null;

  return (
    <SidebarMenuSub>
      {views.map((view) => (
        <SeatRow
          key={view.role}
          environmentId={environmentId}
          plannerKey={plannerKey}
          view={view}
          request={seatRequest(view.role === "driver" ? driverShell : supervisorShell)}
          machineLabel={props.machineLabel}
          isActive={
            props.activeThreadKey === scopedThreadKey(scopeThreadRef(environmentId, view.threadId))
          }
          onActivate={props.onActivate}
        />
      ))}
    </SidebarMenuSub>
  );
}
