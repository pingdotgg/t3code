import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DISK_CLEANUP_FAILED_TITLE,
  DISK_CLEANUP_LABEL,
  diskCleanupFailureMessage,
  diskCleanupLabelFor,
} from "@t3tools/client-runtime/state/disk-cleanup";
import { hostReportsMoveBlockers, threadCanMoveNow } from "@t3tools/client-runtime/state/peerLinks";
import {
  canHideHostPressureUntilClear,
  type HostPressureHide,
  HostPressureDismissals,
  hideHostPressure,
  hostPressureExplanation,
  hostPressureSummary,
  hostPressureTitle,
  macOSMemoryMessage,
  shownHostPressureKinds,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  HOST_PRESSURE_KINDS,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  hostPressureRanking,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { CalendarClockIcon, CircleCheckIcon, ClockIcon, TriangleAlertIcon } from "lucide-react";
import { memo, useId, useRef, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { formatBytes } from "../../lib/formatBytes";
import { startDiskCleanup } from "../../state/diskCleanup";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { useEnvironmentScope } from "../../state/session";
import { canMoveThreadsAtom, openThreadHandoffDialog } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useForceStopThread } from "../chat/useForceStopThread";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";

type GT = ReturnType<typeof useGT>;
type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  /** Visible warnings, most actionable first. */
  readonly kinds: ReadonlyArray<HostPressureKind>;
};

const DISMISSALS_KEY = "t3code:host-pressure-dismissals";

export const SidebarHostPressureWarning = memo(function SidebarHostPressureWarning() {
  const m = useMessages();
  const dismissLabelId = useId();
  // Not `open` state: it would outlive a notice that clears, and the next one would open by itself.
  const popoverActions = useRef<{ close: () => void; unmount: () => void } | null>(null);
  const closePopover = () => popoverActions.current?.close();
  const configs = useServerConfigs();
  const pressures = useAtomValue(environmentHostPressureAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [dismissals, setDismissals] = useLocalStorage(DISMISSALS_KEY, [], HostPressureDismissals);
  // A timed hide ends on the minute it is due.
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const strained = [...configs].flatMap(([environmentId, config]): ReadonlyArray<Strained> => {
    const pressure = pressures.get(environmentId);
    // A disconnected machine's last sample is stale, not a current warning.
    const connected = presentations.get(environmentId)?.connection.phase === "connected";
    if (!connected || pressure === undefined) return [];
    const kinds = shownHostPressureKinds(dismissals, { environmentId, pressure }, now);
    return kinds.length > 0
      ? [{ environmentId, label: config.environment.label, pressure, kinds }]
      : [];
  });
  const only = strained.length === 1 ? strained[0]! : null;
  if (strained.length === 0) return null;
  // One icon in the footer utility row, so warnings never shift the thread list above.
  const fullTitle = m(
    only === null ? hostPressureSummary(strained) : hostPressureTitle(only.kinds[0]!, only.label),
  );
  // The click time, not the minute tick, so an hour is a full hour.
  const hide = (choice: HostPressureHide) =>
    setDismissals((current) => hideHostPressure(current, strained, choice, Date.now()));
  const canHideUntilClear = canHideHostPressureUntilClear(strained);
  return (
    <SidebarMenuItem className="ms-auto shrink-0 [[data-sidebar-update]+&]:ms-0 @max-[14.5rem]:[[data-sidebar-update]+&]:-ms-0.5">
      <Popover actionsRef={popoverActions}>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  type="button"
                  aria-label={fullTitle}
                  data-host-pressure={strained.map((entry) => entry.environmentId).join(" ")}
                />
              }
            />
          }
          label={fullTitle}
        >
          <span className="inline-flex text-warning-foreground">
            <TriangleAlertIcon className="size-4" />
          </span>
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="md">
          {only === null ? (
            <MachinesDetails strained={strained} onCleanupStarted={closePopover} />
          ) : (
            <>
              <KindExplanations
                kinds={only.kinds}
                pressure={only.pressure}
                machineName={only.label}
              />
              {only.kinds.includes("disk") ? (
                <DiskCleanupButton
                  environmentId={only.environmentId}
                  machineName={null}
                  onStarted={closePopover}
                />
              ) : null}
              <AgentList environmentId={only.environmentId} pressure={only.pressure} />
            </>
          )}
          <div
            role="group"
            aria-labelledby={dismissLabelId}
            className="mt-3 border-t border-border/60 pt-2"
          >
            <p id={dismissLabelId} className="text-xs text-muted-foreground">
              <T>Dismiss notice</T>
            </p>
            <div className="-mx-2 mt-1 flex flex-col">
              {canHideUntilClear ? (
                <Button variant="ghost" size="compact" onClick={() => hide("untilClear")}>
                  <CircleCheckIcon />
                  <span className="me-auto">
                    <T>Until it clears</T>
                  </span>
                </Button>
              ) : null}
              <Button variant="ghost" size="compact" onClick={() => hide("hour")}>
                <ClockIcon />
                <span className="me-auto">
                  <T>For 1 hour</T>
                </span>
              </Button>
              <Button variant="ghost" size="compact" onClick={() => hide("tomorrow")}>
                <CalendarClockIcon />
                <span className="me-auto">
                  <T>Until tomorrow</T>
                </span>
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});

function KindExplanations(props: {
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly pressure: HostPressure | null;
  readonly machineName: string | null;
}) {
  const m = useMessages();
  return props.kinds.map((kind, index) => (
    <div key={kind} className={index === 0 ? undefined : "mt-3"}>
      <PopoverTitle>
        <span className="wrap-anywhere">{m(hostPressureTitle(kind, props.machineName))}</span>
      </PopoverTitle>
      <p className="mt-1 max-w-64 text-2xs text-muted-foreground">
        {m(hostPressureExplanation(kind, props.pressure, formatBytes))}
      </p>
    </div>
  ));
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function MachinesDetails(props: {
  readonly strained: ReadonlyArray<Strained>;
  readonly onCleanupStarted: () => void;
}) {
  const m = useMessages();
  const kinds = HOST_PRESSURE_KINDS.filter((kind) =>
    props.strained.some((entry) => entry.kinds.includes(kind)),
  );
  return (
    <>
      <KindExplanations kinds={kinds} pressure={null} machineName={null} />
      {props.strained.map((entry) => (
        <section key={entry.environmentId} className="mt-3 border-t border-border/60 pt-2">
          <p dir="auto" className="truncate text-xs font-medium">
            {entry.label}
          </p>
          {kinds.length > 1 ? (
            <p className="mt-0.5 text-2xs text-muted-foreground">
              {entry.kinds.map((kind) => m(hostPressureTitle(kind, null))).join(" · ")}
            </p>
          ) : null}
          {entry.kinds.includes("memory") && entry.pressure.macOSMemory ? (
            <p className="mt-1 text-2xs text-muted-foreground">
              {m(macOSMemoryMessage(entry.pressure.macOSMemory, formatBytes))}
            </p>
          ) : null}
          {entry.kinds.includes("disk") ? (
            <DiskCleanupButton
              environmentId={entry.environmentId}
              machineName={entry.label}
              onStarted={props.onCleanupStarted}
            />
          ) : null}
          <AgentList environmentId={entry.environmentId} pressure={entry.pressure} />
        </section>
      ))}
    </>
  );
}

/** Starts a cleanup agent on the machine, or opens the one already at work there. */
function DiskCleanupButton(props: {
  readonly environmentId: EnvironmentId;
  /** Named only when several machines show, to tell their buttons apart. */
  readonly machineName: string | null;
  readonly onStarted: () => void;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const canStart = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const start = useAtomCommand(startDiskCleanup, { reportFailure: false });
  const [starting, setStarting] = useState(false);
  if (!canStart) return null;
  const run = async () => {
    const page = window.location.href;
    setStarting(true);
    const result = await start({ environmentId: props.environmentId, creationSource: "web" });
    setStarting(false);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(DISK_CLEANUP_FAILED_TITLE),
          description: diskCleanupFailureMessage(result, m),
          timeout: 0,
        }),
      );
      return;
    }
    // The user went elsewhere while it started; the chat waits in the thread list.
    if (window.location.href !== page) return;
    props.onStarted();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(result.value),
    });
  };
  return (
    <div className="mt-2">
      <Button
        variant="outline"
        size="compact"
        disabled={starting}
        aria-label={
          props.machineName === null || starting
            ? undefined
            : m(diskCleanupLabelFor(props.machineName))
        }
        onClick={() => void run()}
      >
        {m(starting ? msg("Starting…") : DISK_CLEANUP_LABEL)}
      </Button>
    </div>
  );
}

function AgentList(props: {
  readonly environmentId: EnvironmentId;
  readonly pressure: HostPressure;
}) {
  const rankedBy = hostPressureRanking(props.pressure);
  if (props.pressure.heaviestAgents.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-col gap-1">
      {props.pressure.heaviestAgents.map((agent, index) => (
        <HostPressureAgentRow
          key={agent.threadId ?? `${agent.agent}:${index}`}
          environmentId={props.environmentId}
          agent={agent}
          rankedBy={rankedBy}
        />
      ))}
    </ul>
  );
}

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  gt: GT,
  agent: HostPressureAgent,
  rankedBy: "memory" | "cpu",
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes)
    : gt`${plural(
        { count: agent.cpuCores },
        {
          one: part`${{ count: agent.cpuCores }} core`,
          other: part`${{ count: agent.cpuCores }} cores`,
        },
      )}`;
}

function HostPressureAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
  readonly rankedBy: "memory" | "cpu";
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const threadId = props.agent.threadId;
  const threadRef = threadId === null ? null : scopeThreadRef(props.environmentId, threadId);
  const thread = useQuietThreadShell(threadRef);
  const forceStop = useForceStopThread(props.environmentId);
  const reportsBlockers = hostReportsMoveBlockers(useServerConfigs().get(props.environmentId));
  const canMove =
    useAtomValue(canMoveThreadsAtom(props.environmentId)) &&
    reportsBlockers &&
    thread !== null &&
    threadCanMoveNow(thread);
  const name =
    thread?.title ??
    (threadId === null ? gt`${{ agent: props.agent.agent }} (shared)` : props.agent.agent);
  return (
    <li className="flex min-w-0 items-center gap-2 text-xs">
      {threadRef === null ? (
        <span dir="auto" className="min-w-0 flex-1 truncate">
          {name}
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate *:max-w-full">
          <InlineButton
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              })
            }
          >
            <span dir={textDirection(name)} className="truncate">
              {name}
            </span>
          </InlineButton>
        </span>
      )}
      <span className="shrink-0 text-muted-foreground tabular-nums">
        {hostPressureAgentUsage(gt, props.agent, props.rankedBy)}
      </span>
      {threadRef !== null && canMove ? (
        <PopoverClose
          render={<InlineButton tone="muted" />}
          onClick={() => openThreadHandoffDialog(threadRef)}
        >
          <T>Move</T>
        </PopoverClose>
      ) : null}
      {threadId !== null && forceStop.canForceStop ? (
        <InlineButton
          tone="muted"
          disabled={forceStop.stoppingThreadId === threadId}
          onClick={() => void forceStop.forceStopThread(threadId)}
        >
          {forceStop.stoppingThreadId === threadId ? <T>Force stopping...</T> : <T>Force stop</T>}
        </InlineButton>
      ) : null}
    </li>
  );
}
