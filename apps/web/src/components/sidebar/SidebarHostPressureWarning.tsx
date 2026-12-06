import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  canHideHostPressureUntilClear,
  type HostPressureHide,
  HostPressureDismissals,
  hideHostPressure,
  shownHostPressureKinds,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  type EnvironmentId,
  HOST_PRESSURE_KINDS,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  hostPressureRanking,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, plural, part } from "gt-react";
import {
  CalendarClockIcon,
  CircleCheckIcon,
  ClockIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { memo, useId } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { formatBytes } from "../../lib/formatBytes";
import { useHostPressures, useServerConfigs, useThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useForceStopThread } from "../chat/useForceStopThread";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type GT = ReturnType<typeof useGT>;
type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  /** Severe kinds this device has not hidden, most actionable first. */
  readonly kinds: ReadonlyArray<HostPressureKind>;
};

const DISMISSALS_KEY = "t3code:host-pressure-dismissals";

/** Only severe pressure earns a warning: a machine that is merely busy is working as intended. */
export const SidebarHostPressureWarning = memo(function SidebarHostPressureWarning() {
  const gt = useGT();
  const dismissLabelId = useId();
  const configs = useServerConfigs();
  const hostPressures = useHostPressures();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [dismissals, setDismissals] = useLocalStorage(DISMISSALS_KEY, [], HostPressureDismissals);
  // A timed hide ends on the minute it is due.
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const strained = [...configs].flatMap(([environmentId, config]): ReadonlyArray<Strained> => {
    const pressure = hostPressures.get(environmentId);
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
  // One notice however many machines are strained, so the sidebar never fills with warnings.
  const fullTitle =
    only === null ? machinesTitle(gt, strained) : kindTitle(gt, only.kinds[0]!, only.label);
  const compactLabel =
    only === null ? compactMachinesLabel(gt, strained) : compactKindLabel(gt, only.kinds[0]!);
  const compactDetail =
    only === null
      ? gt`${plural(
          { count: strained.length },
          {
            one: part`${{ count: strained.length }} machine`,
            other: part`${{ count: strained.length }} machines`,
          },
        )}`
      : configs.size > 1
        ? only.label
        : null;
  // The click time, not the minute tick, so an hour is a full hour.
  const hide = (choice: HostPressureHide) =>
    setDismissals((current) => hideHostPressure(current, strained, choice, Date.now()));
  const canHideUntilClear = canHideHostPressureUntilClear(strained);
  return (
    <Popover>
      <div className="group/host-pressure relative flex shrink-0">
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="compact"
                  data-host-pressure={strained.map((entry) => entry.environmentId).join(" ")}
                  className="w-full justify-start"
                />
              }
            />
          }
          label={fullTitle}
          align="start"
        >
          <TriangleAlertIcon className="text-warning-foreground" />
          <span className="me-5 flex min-w-0 flex-1 items-baseline gap-1.5">
            <span className="shrink-0">{compactLabel}</span>
            {compactDetail !== null ? (
              <span className="min-w-0 truncate text-dim-foreground">{compactDetail}</span>
            ) : null}
          </span>
        </SharedTooltipTrigger>
        {/* Same default as mobile's swipe; the popover still offers every duration. */}
        <span className="absolute inset-y-0 right-1 flex items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover/host-pressure:opacity-100 pointer-coarse:opacity-100">
          <Button
            variant="bare"
            size="icon-micro"
            aria-label={gt`Dismiss notice`}
            onClick={() => hide(canHideUntilClear ? "untilClear" : "hour")}
          >
            <XIcon />
          </Button>
        </span>
      </div>
      <PopoverPopup side="top" align="start" padding="compact" width="md">
        {only === null ? (
          <MachinesDetails strained={strained} />
        ) : (
          <>
            <KindExplanations
              kinds={only.kinds}
              pressure={only.pressure}
              machineName={only.label}
            />
            <AgentList environmentId={only.environmentId} pressure={only.pressure} />
          </>
        )}
        <div
          role="group"
          aria-labelledby={dismissLabelId}
          className="mt-3 border-t border-divider pt-2"
        >
          <p id={dismissLabelId} className="text-meta text-muted-foreground">
            <T>Dismiss notice</T>
          </p>
          {/* Menu-like ghost rows whose hover fill reaches into the popover's padding. */}
          <div className="-mx-2 mt-1 flex flex-col">
            {canHideUntilClear ? (
              <Button
                variant="ghost"
                size="compact"
                className="w-full justify-start"
                onClick={() => hide("untilClear")}
              >
                <CircleCheckIcon />
                <T>Until it clears</T>
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="compact"
              className="w-full justify-start"
              onClick={() => hide("hour")}
            >
              <ClockIcon />
              <T>For 1 hour</T>
            </Button>
            <Button
              variant="ghost"
              size="compact"
              className="w-full justify-start"
              onClick={() => hide("tomorrow")}
            >
              <CalendarClockIcon />
              <T>Until tomorrow</T>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
});

/** Overload covers both CPU and storage stalls, which share one title. */
const titleGroup = (kind: HostPressureKind) => (kind === "io" ? "cpu" : kind);
const startsTitleGroup = (kinds: ReadonlyArray<HostPressureKind>, index: number) =>
  index === 0 || titleGroup(kinds[index]!) !== titleGroup(kinds[index - 1]!);

function compactKindLabel(gt: GT, kind: HostPressureKind): string {
  switch (kind) {
    case "memory":
      return gt`High memory`;
    case "disk":
      return gt`Low disk space`;
    case "cpu":
    case "io":
      return gt`High load`;
  }
}

function compactMachinesLabel(gt: GT, strained: ReadonlyArray<Strained>): string {
  const groups = new Set(strained.map((entry) => titleGroup(entry.kinds[0]!)));
  if (groups.size > 1) return gt`System pressure`;
  return compactKindLabel(gt, strained[0]!.kinds[0]!);
}

function machinesTitle(gt: GT, strained: ReadonlyArray<Strained>): string {
  const count = strained.length;
  const groups = new Set(strained.map((entry) => titleGroup(entry.kinds[0]!)));
  if (groups.size > 1) return gt`${{ count }} machines need attention`;
  switch ([...groups][0]!) {
    case "memory":
      return gt`Memory is slowing agents on ${{ count }} machines`;
    case "disk":
      return gt`${{ count }} machines are almost out of disk space`;
    default:
      return gt`${{ count }} machines are overloaded`;
  }
}

function kindTitle(gt: GT, kind: HostPressureKind, name: string | null): string {
  switch (kind) {
    case "memory":
      return name === null
        ? gt`Memory is slowing agents down`
        : gt`Memory is slowing agents on ${{ name }}`;
    case "disk":
      return name === null
        ? gt`Almost out of disk space`
        : gt`${{ name }} is almost out of disk space`;
    case "cpu":
    case "io":
      return name === null ? gt`Machine overloaded` : gt`${{ name }} is overloaded`;
  }
}

/** Without a single machine's reading, the disk explanation leaves out the free space. */
function kindExplanation(gt: GT, kind: HostPressureKind, pressure: HostPressure | null): string {
  switch (kind) {
    case "memory":
      return gt`Agents keep waiting while the system frees up memory, so they may stop responding. Stopping the largest agent helps the rest.`;
    case "disk":
      return pressure === null || pressure.diskFreeBytes === null
        ? gt`Agents fail once the disk is full. Remove worktrees you no longer need.`
        : gt`${{ free: formatBytes(pressure.diskFreeBytes) }} left where T3 Code keeps its data and worktrees. Agents fail once it is full. Remove worktrees you no longer need.`;
    case "cpu":
      return gt`Work waits for a free CPU most of the time, so agents and builds run slowly.`;
    case "io":
      return gt`Work waits on disk reads and writes most of the time, so agents run slowly.`;
  }
}

function KindExplanations(props: {
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly pressure: HostPressure | null;
  readonly machineName: string | null;
}) {
  const gt = useGT();
  return props.kinds.map((kind, index) => (
    <div key={kind} className={index === 0 ? undefined : "mt-3"}>
      {startsTitleGroup(props.kinds, index) ? (
        <PopoverTitle>{kindTitle(gt, kind, props.machineName)}</PopoverTitle>
      ) : null}
      <p className="mt-1 max-w-64 text-caption text-muted-foreground">
        {kindExplanation(gt, kind, props.pressure)}
      </p>
    </div>
  ));
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function MachinesDetails(props: { readonly strained: ReadonlyArray<Strained> }) {
  const gt = useGT();
  const kinds = HOST_PRESSURE_KINDS.filter((kind) =>
    props.strained.some((entry) => entry.kinds.includes(kind)),
  );
  return (
    <>
      <KindExplanations kinds={kinds} pressure={null} machineName={null} />
      {props.strained.map((entry) => (
        <section key={entry.environmentId} className="mt-3 border-t border-divider pt-2">
          <p className="truncate text-meta">{entry.label}</p>
          {kinds.length > 1 ? (
            <ul className="mt-0.5 text-caption text-muted-foreground">
              {[...new Set(entry.kinds.map((kind) => kindTitle(gt, kind, null)))].map((title) => (
                <li key={title}>{title}</li>
              ))}
            </ul>
          ) : null}
          <AgentList environmentId={entry.environmentId} pressure={entry.pressure} />
        </section>
      ))}
    </>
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
  const thread = useThreadShell(threadRef);
  const forceStop = useForceStopThread(props.environmentId);
  const name =
    thread?.title ??
    (threadId === null ? gt`${{ agent: props.agent.agent }} (shared)` : props.agent.agent);
  return (
    <li className="flex min-w-0 items-center gap-2 text-meta">
      {threadRef === null ? (
        <span className="min-w-0 flex-1 truncate">{name}</span>
      ) : (
        <span className="min-w-0 flex-1 truncate">
          <InlineButton
            className="max-w-full"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              })
            }
          >
            <span className="truncate">{name}</span>
          </InlineButton>
        </span>
      )}
      <span className="shrink-0 text-muted-foreground tabular-nums">
        {hostPressureAgentUsage(gt, props.agent, props.rankedBy)}
      </span>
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
