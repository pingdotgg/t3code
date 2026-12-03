import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  resolveThreadWorkingStartedAt,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, FleetRolloutBlockers } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ActivityIcon } from "lucide-react";
import { useState } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { useThreadShells } from "../../state/entities";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { HostActivityElapsed } from "./SidebarHostPressureWarning";

const reasons = {
  preparing: msg("Preparing to start"),
  starting: msg("Still starting"),
  waiting: msg("Waiting for your input"),
  running: msg("Cannot safely resume after restart"),
  queued: msg("Queued to start"),
} as const;

const phases = {
  queued: msg("Queued"),
  preparing: msg("Preparing"),
  starting: msg("Starting"),
  running: msg("Running"),
  waiting: msg("Waiting"),
} as const;

function ThreadActivityRow({
  environmentId,
  thread,
  blocker,
  onNavigate,
}: {
  environmentId: EnvironmentId;
  thread?: EnvironmentThreadShell | undefined;
  blocker?: FleetRolloutBlockers[number];
  onNavigate: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const threadId = thread?.id ?? blocker?.threadId;
  if (threadId === undefined) return null;
  const ref = scopeThreadRef(environmentId, threadId);
  const phase = thread?.runtime?.status ?? blocker?.status;
  const workflow = thread?.workflowRun;
  const requestedOnly = blocker
    ? blocker.startedAt === null
    : thread?.latestRun?.startedAt == null &&
      (phase === "queued" || phase === "preparing" || phase === "starting");
  const timestamp = blocker
    ? (blocker.startedAt ?? blocker.requestedAt)
    : thread &&
      ((requestedOnly ? thread.latestRun?.requestedAt : resolveThreadWorkingStartedAt(thread)) ??
        thread.latestRun?.requestedAt);
  const since = timestamp ? Date.parse(timestamp) : NaN;
  return (
    <li className="min-w-0">
      <InlineButton
        render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} />}
        onClick={onNavigate}
      >
        {thread?.title ?? blocker?.title ?? gt`Untitled thread`}
      </InlineButton>
      <p className="text-muted-foreground text-2xs">
        {phase && phase in phases ? m(phases[phase as keyof typeof phases]) : null}
        {blocker ? (
          <>
            {" · "}
            {m(reasons[blocker.status])}
          </>
        ) : null}
        {workflow ? (
          <>
            {" · "}
            <InlineButton
              render={
                <Link
                  to="/workflows"
                  search={{ env: workflow.environmentId, run: workflow.runId }}
                />
              }
              onClick={onNavigate}
            >
              {gt`${{ workflow: workflow.workflow }} · ${{ step: workflow.step }}`}
            </InlineButton>
          </>
        ) : null}
        {Number.isFinite(since) ? (
          <>
            {" · "}
            <HostActivityElapsed
              environmentId={environmentId}
              since={since}
              kind={requestedOnly ? "request" : "agent"}
            />
          </>
        ) : null}
      </p>
    </li>
  );
}

function HostRow({
  environment,
  stats,
  activeThreads,
  onNavigate,
}: {
  environment: EnvironmentPresentation;
  stats: boolean;
  activeThreads: ReadonlyArray<EnvironmentThreadShell>;
  onNavigate: () => void;
}) {
  const gt = useGT();
  const { environmentId, label } = environment;
  const connected = environment.connection.phase === "connected";
  const query = useEnvironmentQuery(
    connected ? serverEnvironment.fleetRolloutBlockers({ environmentId, input: {} }) : null,
  );
  const snapshot = useEnvironmentQuery(
    stats && connected ? serverEnvironment.liveHostResources({ environmentId, input: {} }) : null,
  ).data;
  const blockers = query.error === null && connected ? query.data : null;
  const hasBlockers = blockers !== null && blockers.length > 0;
  const blockerThreadIds = new Set(blockers?.map(({ threadId }) => threadId));
  const otherThreads = connected ? activeThreads.filter(({ id }) => !blockerThreadIds.has(id)) : [];
  if (!stats && !hasBlockers) return null;
  return (
    <section className="space-y-1.5 py-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h3 className="text-xs font-medium">
          {stats ? (
            <InlineButton
              render={<Link to="/settings/diagnostics" search={{ machine: environmentId }} />}
              onClick={onNavigate}
            >
              {label}
            </InlineButton>
          ) : (
            label
          )}
        </h3>
        {!connected ? (
          <span className="text-2xs text-muted-foreground">{gt`Disconnected`}</span>
        ) : snapshot !== null ? (
          <p className="text-2xs text-muted-foreground">
            {gt`Mem ${{ used: ((snapshot.totalMemoryBytes - snapshot.availableMemoryBytes) / 1024 ** 3).toFixed(1) }} of ${{ total: (snapshot.totalMemoryBytes / 1024 ** 3).toFixed(1) }} GB`}
            {snapshot.cpuUtilization === null
              ? null
              : gt` · ${{ busy: Math.round(snapshot.cpuUtilization * 100) }}% CPU`}
            {snapshot.diskFreeBytes == null
              ? null
              : gt` · ${{ free: formatBytes(snapshot.diskFreeBytes) }} disk free`}
          </p>
        ) : null}
      </div>
      {hasBlockers ? (
        <div>
          <p className="text-2xs text-muted-foreground">
            {gt`${plural(
              { count: blockers.length },
              {
                one: part`Fleet update blocked by one turn`,
                other: part`Fleet update blocked by ${{ count: blockers.length }} turns`,
              },
            )}`}
          </p>
          <ul className="space-y-1.5">
            {blockers.map((blocker) => (
              <ThreadActivityRow
                key={blocker.runId}
                environmentId={environmentId}
                thread={activeThreads.find(({ id }) => id === blocker.threadId)}
                blocker={blocker}
                onNavigate={onNavigate}
              />
            ))}
          </ul>
        </div>
      ) : null}
      {otherThreads.length > 0 ? (
        <ul className="space-y-1.5">
          {otherThreads.map((thread) => (
            <ThreadActivityRow
              key={thread.id}
              environmentId={environmentId}
              thread={thread}
              onNavigate={onNavigate}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function FleetHostRows({
  stats = false,
  onNavigate,
}: {
  stats?: boolean;
  onNavigate: () => void;
}) {
  const { environments } = useEnvironments();
  const activeByHost = new Map<EnvironmentId, EnvironmentThreadShell[]>();
  for (const thread of useThreadShells(stats)) {
    if (!threadRuntimeIsActive(thread.runtime)) continue;
    const active = activeByHost.get(thread.environmentId);
    if (active) active.push(thread);
    else activeByHost.set(thread.environmentId, [thread]);
  }
  if (environments.length === 0)
    return (
      <p className="text-2xs">
        <T>No hosts connected</T>
      </p>
    );
  return (
    <div className="divide-y divide-border/60">
      {environments.map((environment) => (
        <HostRow
          key={environment.environmentId}
          environment={environment}
          stats={stats}
          activeThreads={activeByHost.get(environment.environmentId) ?? []}
          onNavigate={onNavigate}
        />
      ))}
    </div>
  );
}

export function SidebarHostStats() {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          label={gt`Host stats`}
          render={
            <PopoverTrigger render={<SidebarMenuButton aria-label={gt`Host stats`} size="icon" />}>
              <ActivityIcon />
            </PopoverTrigger>
          }
        />
        <PopoverPopup
          side="top"
          align="start"
          className="w-[30rem] max-w-[calc(100vw-2rem)]"
          padding="compact"
        >
          <PopoverTitle>
            <T>Host stats</T>
          </PopoverTitle>
          {open ? (
            <FleetHostRows
              stats
              onNavigate={() => {
                setOpen(false);
                if (isMobile) setOpenMobile(false);
              }}
            />
          ) : null}
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
