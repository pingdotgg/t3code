import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, FleetRolloutBlockers } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ActivityIcon } from "lucide-react";
import { useState } from "react";

import { formatBytes } from "../../lib/formatBytes";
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

function BlockerRow({
  environmentId,
  blocker,
  onNavigate,
}: {
  environmentId: EnvironmentId;
  blocker: FleetRolloutBlockers[number];
  onNavigate: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const ref = scopeThreadRef(environmentId, blocker.threadId);
  const timestamp = blocker.startedAt ?? blocker.requestedAt;
  const since = timestamp === null ? NaN : Date.parse(timestamp);
  return (
    <li className="min-w-0">
      <InlineButton
        render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} />}
        onClick={onNavigate}
      >
        {blocker.title ?? gt`Untitled thread`}
      </InlineButton>
      <p className="text-muted-foreground text-2xs">
        {m(reasons[blocker.status])}
        {Number.isFinite(since) ? (
          <>
            {" · "}
            <HostActivityElapsed
              environmentId={environmentId}
              since={since}
              kind={blocker.startedAt === null ? "request" : "agent"}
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
  onNavigate,
}: {
  environment: EnvironmentPresentation;
  stats: boolean;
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
  const load = environment.serverConfig?.hostPressure?.measurements?.cpuLoadOne;
  const blockers = query.error === null ? query.data : null;
  return (
    <section className="space-y-1.5 py-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium">{label}</h3>
        {stats ? (
          <InlineButton
            render={<Link to="/settings/diagnostics" search={{ machine: environmentId }} />}
            onClick={onNavigate}
          >
            <T>Diagnostics</T>
          </InlineButton>
        ) : null}
      </div>
      {snapshot !== null ? (
        <p className="text-2xs text-muted-foreground">
          {gt`Memory ${{ used: formatBytes(snapshot.totalMemoryBytes - snapshot.availableMemoryBytes) }} of ${{ total: formatBytes(snapshot.totalMemoryBytes) }}`}
          {load == null ? null : gt` · CPU load ${{ load: load.toFixed(1) }}`}
          {snapshot.cpuUtilization === null
            ? null
            : gt` · ${{ busy: Math.round(snapshot.cpuUtilization * 100) }}% CPU in use`}
          {snapshot.diskFreeBytes == null
            ? null
            : gt` · ${{ free: formatBytes(snapshot.diskFreeBytes) }} disk free`}
        </p>
      ) : null}
      <p className="text-2xs text-muted-foreground">
        {!connected
          ? gt`Disconnected · update readiness unknown`
          : blockers === null
            ? query.isPending
              ? gt`Checking update blockers…`
              : gt`Update readiness unavailable`
            : blockers.length === 0
              ? gt`No fleet update blockers`
              : gt`${plural(
                  { count: blockers.length },
                  {
                    one: part`Fleet update blocked by one turn`,
                    other: part`Fleet update blocked by ${{ count: blockers.length }} turns`,
                  },
                )}`}
      </p>
      {blockers !== null && blockers.length > 0 ? (
        <ul className="space-y-1.5">
          {blockers.map((blocker) => (
            <BlockerRow
              key={blocker.runId}
              environmentId={environmentId}
              blocker={blocker}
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
        <PopoverPopup side="top" align="start" width="lg" padding="compact">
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
