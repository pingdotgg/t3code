import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  canHideHostPressureUntilClear,
  type HostPressureHide,
  HostPressureDismissals,
  hideHostPressure,
  shownHostPressureKinds,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  type EnvironmentThreadShell,
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import {
  type EnvironmentId,
  hostPressureRanking,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  type ThreadId,
  threadIssueKeyOf,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useLocale, useMessages, plural, part } from "gt-react";
import { TriangleAlertIcon, XIcon } from "lucide-react";
import { memo } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useNowSecond } from "../../hooks/useNowSecond";
import { formatBytes } from "../../lib/formatBytes";
import { useServerConfigs, useThreadShells } from "../../state/entities";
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
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [dismissals, setDismissals] = useLocalStorage(DISMISSALS_KEY, [], HostPressureDismissals);
  // A timed hide ends on the minute it is due.
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const strained = [...configs].flatMap(([environmentId, config]): ReadonlyArray<Strained> => {
    const pressure = config.hostPressure;
    // A disconnected machine's last sample is stale, not a current warning.
    const connected = presentations.get(environmentId)?.connection.phase === "connected";
    if (!connected || pressure === undefined) return [];
    const kinds = shownHostPressureKinds(dismissals, { environmentId, pressure }, now);
    return kinds.length > 0
      ? [{ environmentId, label: config.environment.label, pressure, kinds }]
      : [];
  });
  if (strained.length === 0) return null;
  const pillTitle = strained
    .map(({ label, pressure }) => {
      const used = pressure.measurements?.memoryUsedBytes;
      const memory = used == null ? gt`n/a` : formatBytes(used);
      const load = pressure.measurements?.cpuLoadOne?.toFixed(1) ?? gt`n/a`;
      return gt`${{ label }} mem:${{ memory }} cpu:${{ load }}`;
    })
    .join(" · ");
  // The click time, not the minute tick, so an hour is a full hour.
  const hide = (choice: HostPressureHide) =>
    setDismissals((current) => hideHostPressure(current, strained, choice, Date.now()));
  const canHideUntilClear = canHideHostPressureUntilClear(strained);
  return (
    <Popover>
      <div className="group/host-pressure relative mx-(--sidebar-row-content-inset) shrink-0">
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  variant="warning-outline"
                  size="compact"
                  data-host-pressure={strained.map((entry) => entry.environmentId).join(" ")}
                  className="w-full justify-start"
                />
              }
            />
          }
          label={pillTitle}
          align="start"
        >
          <TriangleAlertIcon />
          <span className="mr-5 min-w-0 truncate">{pillTitle}</span>
        </SharedTooltipTrigger>
        {/* Same default as mobile's swipe; the popover still offers every duration. */}
        <span className="absolute inset-y-0 right-1 flex items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover/host-pressure:opacity-100 pointer-coarse:opacity-100">
          <Button
            variant="ghost-warning"
            size="icon-tiny"
            aria-label={gt`Dismiss notice`}
            onClick={() => hide(canHideUntilClear ? "untilClear" : "hour")}
          >
            <XIcon className="size-3" />
          </Button>
        </span>
      </div>
      <PopoverPopup side="top" align="start" padding="compact" width="lg">
        <PressureDetails strained={strained} />
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-xs">
          <span className="text-muted-foreground">
            <T>Dismiss notice</T>
          </span>
          {canHideUntilClear ? (
            <InlineButton onClick={() => hide("untilClear")}>
              <T>Until it clears</T>
            </InlineButton>
          ) : null}
          <InlineButton onClick={() => hide("hour")}>
            <T>For 1 hour</T>
          </InlineButton>
          <InlineButton onClick={() => hide("tomorrow")}>
            <T>Until tomorrow</T>
          </InlineButton>
        </div>
      </PopoverPopup>
    </Popover>
  );
});

function pressureKindLabel(gt: GT, kind: HostPressureKind): string {
  switch (kind) {
    case "memory":
      return gt`Memory pressure`;
    case "cpu":
      return gt`CPU contention`;
    case "io":
      return gt`Storage I/O stalls`;
    case "disk":
      return gt`Low disk space`;
  }
}

function pressureMeasurements(gt: GT, kind: HostPressureKind, pressure: HostPressure): string[] {
  const values = pressure.measurements;
  switch (kind) {
    case "memory": {
      const used = values?.memoryUsedBytes;
      const total = values?.memoryTotalBytes;
      const stalled = values?.memoryStalledPercent;
      const agentStalled = values?.agentMemoryStalledPercent;
      return [
        ...(used != null && total != null
          ? [gt`${{ used: formatBytes(used) }} used of ${{ total: formatBytes(total) }}`]
          : []),
        ...(stalled != null
          ? [gt`Host fully stalled on memory ${{ stalled }}% of the time (10-second average)`]
          : []),
        ...(agentStalled != null
          ? [
              gt`Agents fully stalled on memory ${{ agentStalled }}% of the time (10-second average)`,
            ]
          : []),
      ];
    }
    case "cpu": {
      const load = values?.cpuLoadOne;
      const busy = values?.cpuBusyPercent;
      const waiting = values?.cpuWaitingPercent;
      return [
        ...(values !== undefined && load != null
          ? [
              gt`1-minute load ${{ load: load.toFixed(1) }} · ${{ count: values.cpuCount }} CPUs available`,
            ]
          : []),
        ...(busy != null ? [gt`${{ busy }}% CPU capacity in use`] : []),
        ...(waiting != null
          ? [gt`${{ waiting }}% of time waiting for CPU (1-minute average)`]
          : []),
      ];
    }
    case "io": {
      const stalled = values?.ioStalledPercent;
      return stalled != null
        ? [gt`${{ stalled }}% of time fully stalled waiting on I/O (1-minute average)`]
        : [];
    }
    case "disk": {
      if (pressure.diskFreeBytes === null) return [];
      const free = formatBytes(pressure.diskFreeBytes);
      const total = values?.diskTotalBytes;
      return [
        total == null
          ? gt`${{ free }} free`
          : gt`${{ free }} free of ${{ total: formatBytes(total) }}`,
      ];
    }
  }
}

export function HostActivityElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly since: number | null;
  readonly kind: "pressure" | "agent" | "request";
}) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const now = useNowSecond();
  const since = props.since;
  if (since === null) return <T>Start time unavailable</T>;
  const date = new Date(since);
  const started = date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  const duration = formatWorkingDurationLabel(
    toServerClock(props.environmentId, now) - since,
    messages,
  );
  return (
    <time dateTime={date.toISOString()}>
      {props.kind === "pressure"
        ? gt`Severe since ${{ started }} · ${{ duration }}`
        : props.kind === "request"
          ? gt`Requested ${{ started }} · ${{ duration }}`
          : gt`Started ${{ started }} · ${{ duration }}`}
    </time>
  );
}

function PressureDetails(props: { readonly strained: ReadonlyArray<Strained> }) {
  const gt = useGT();
  const threads = useThreadShells();
  const only = props.strained.length === 1 ? props.strained[0] : undefined;
  return (
    <>
      <PopoverTitle>
        {only ? gt`${{ host: only.label }} is under pressure` : gt`Hosts under pressure`}
      </PopoverTitle>
      {props.strained.map((entry) => (
        <section key={entry.environmentId} className="mt-3 space-y-3">
          {only === undefined ? <h3 className="text-xs font-medium">{entry.label}</h3> : null}
          <dl className="space-y-2">
            {entry.kinds.map((kind) => {
              const readings = pressureMeasurements(gt, kind, entry.pressure);
              return (
                <div key={kind}>
                  <dt className="text-xs font-medium">{pressureKindLabel(gt, kind)}</dt>
                  <dd className="text-2xs text-muted-foreground">
                    <div>
                      {readings.length ? readings.join(" · ") : gt`Measurement unavailable`}
                    </div>
                    <HostActivityElapsed
                      environmentId={entry.environmentId}
                      since={entry.pressure.severeSince?.[kind] ?? null}
                      kind="pressure"
                    />
                  </dd>
                </div>
              );
            })}
          </dl>
          <AgentList entry={entry} threads={threads} />
        </section>
      ))}
    </>
  );
}

function AgentList(props: {
  readonly entry: Strained;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const gt = useGT();
  const { entry } = props;
  const threads = new Map(
    props.threads
      .filter((thread) => thread.environmentId === entry.environmentId)
      .map((thread) => [thread.id, thread]),
  );
  const running = [...threads.values()]
    .filter((thread) => thread.runtime?.status === "running")
    .map((thread) => {
      const started = resolveThreadWorkingStartedAt(thread);
      return { thread, since: started === null ? null : Date.parse(started) };
    })
    .sort((a, b) => (a.since ?? Infinity) - (b.since ?? Infinity));
  const rankedBy = hostPressureRanking(entry.pressure);
  const forceStop = useForceStopThread(entry.environmentId);
  const heavy = new Map(entry.pressure.heaviestAgents.map((agent) => [agent.threadId, agent]));
  const runningIds = new Set(running.map(({ thread }) => thread.id));
  const otherHeavy = entry.pressure.heaviestAgents.filter(
    (agent) => agent.threadId === null || !runningIds.has(agent.threadId),
  );
  return (
    <>
      <div>
        <h3 className="text-xs font-medium">
          {gt`${plural(
            { count: running.length },
            {
              one: part`1 agent running`,
              other: part`${{ count: running.length }} agents running`,
            },
          )}`}
        </h3>
        {running.length > 0 ? (
          <ul className="mt-1 space-y-2">
            {running.map(({ thread, since }) => (
              <HostPressureAgentRow
                key={thread.id}
                environmentId={entry.environmentId}
                threadId={thread.id}
                thread={thread}
                agent={heavy.get(thread.id)}
                rankedBy={rankedBy}
                forceStop={forceStop}
                started={{ since }}
              />
            ))}
          </ul>
        ) : null}
      </div>
      {otherHeavy.length > 0 ? (
        <div>
          <h3 className="text-xs font-medium">
            <T>Other agent resource use</T>
          </h3>
          <ul className="mt-1 space-y-1">
            {otherHeavy.map((agent, index) => (
              <HostPressureAgentRow
                key={agent.threadId ?? `${agent.agent}:${index}`}
                environmentId={entry.environmentId}
                threadId={agent.threadId}
                thread={agent.threadId === null ? undefined : threads.get(agent.threadId)}
                agent={agent}
                rankedBy={rankedBy}
                forceStop={forceStop}
              />
            ))}
          </ul>
        </div>
      ) : null}
    </>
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
  readonly threadId: ThreadId | null;
  readonly thread: EnvironmentThreadShell | undefined;
  readonly agent: HostPressureAgent | undefined;
  readonly rankedBy: "memory" | "cpu";
  readonly forceStop: ReturnType<typeof useForceStopThread>;
  readonly started?: { readonly since: number | null };
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { threadId, agent, thread, forceStop } = props;
  const threadRef = threadId === null ? null : scopeThreadRef(props.environmentId, threadId);
  const name =
    thread?.title ??
    (threadId === null && agent !== undefined
      ? gt`${{ agent: agent.agent }} (shared)`
      : agent?.agent);
  return (
    <li className="min-w-0">
      <div className="flex min-w-0 items-center gap-2 text-2xs">
        {threadRef === null ? (
          <span className="min-w-0 flex-1 truncate">{name}</span>
        ) : (
          <span className="min-w-0 flex-1 truncate">
            <InlineButton
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(threadRef),
                })
              }
            >
              {name}
            </InlineButton>
          </span>
        )}
        {agent !== undefined ? (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {hostPressureAgentUsage(gt, agent, props.rankedBy)}
          </span>
        ) : null}
        {agent !== undefined && threadId !== null && forceStop.canForceStop ? (
          <InlineButton
            tone="muted"
            disabled={forceStop.stoppingThreadId === threadId}
            onClick={() => void forceStop.forceStopThread(threadId)}
          >
            {forceStop.stoppingThreadId === threadId ? <T>Force stopping...</T> : <T>Force stop</T>}
          </InlineButton>
        ) : null}
      </div>
      {props.started !== undefined ? (
        <div className="text-2xs text-muted-foreground">
          <HostActivityElapsed
            environmentId={props.environmentId}
            since={props.started.since}
            kind="agent"
          />
          {thread?.issues?.map((issue) => (
            <div key={threadIssueKeyOf(issue)} className="wrap-anywhere">
              <span className="text-foreground">
                {issue.tracker === "github"
                  ? `${issue.scope}${issue.displayKey}`
                  : issue.displayKey}
              </span>
              {" · "}
              {issue.title}
            </div>
          ))}
        </div>
      ) : null}
    </li>
  );
}
