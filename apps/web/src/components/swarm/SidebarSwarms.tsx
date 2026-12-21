import { AuthOrchestrationReadScope, type EnvironmentId, type Swarm } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, NetworkIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import { SwarmPeerState } from "./SwarmPeerState";

interface Props {
  environmentId: EnvironmentId;
  scopedProjectKeys?: ReadonlySet<string> | null;
  environmentLabel?: string | undefined;
  onNavigate?: () => void;
}

export function SidebarSwarms(props: Props) {
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  return canRead ? <EnvironmentSwarms {...props} /> : null;
}

function EnvironmentSwarms({
  environmentId,
  scopedProjectKeys,
  environmentLabel,
  onNavigate,
}: Props) {
  const gt = useGT();
  const [showSettled, setShowSettled] = useState(false);
  const target = { environmentId, input: {} };
  const list = useEnvironmentQuery(serverEnvironment.swarmList(target));
  const live = useEnvironmentQuery(serverEnvironment.swarmUpdates(target));
  const swarms =
    list.data?.filter(
      (s) => !scopedProjectKeys || scopedProjectKeys.has(`${environmentId}:${s.projectId}`),
    ) ?? [];
  const active = swarms.filter((s) => s.status === "active");
  const settled = swarms.filter((s) => s.status === "settled");
  const error = list.error ?? live.error;
  if (!error && swarms.length === 0) return null;
  const row = (swarm: Swarm) => (
    <SwarmGroup
      key={swarm.swarmId}
      swarm={swarm}
      environmentId={environmentId}
      onNavigate={onNavigate}
    />
  );
  return (
    <section aria-label={gt`Swarms`} className="mb-1 text-sm">
      {environmentLabel && <div className="px-2.5 pt-1">{environmentLabel}</div>}
      {error && (
        <div role="alert" className="px-2.5 text-destructive-foreground wrap-anywhere">
          {error}{" "}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              list.refresh();
              live.refresh();
            }}
          >
            <T>Retry</T>
          </Button>
        </div>
      )}
      {active.map(row)}
      {settled.length > 0 && (
        <>
          <button
            type="button"
            className="flex h-9 w-full cursor-pointer items-center gap-2 rounded-md ps-1.5 hover:bg-sidebar-row-hover"
            aria-expanded={showSettled}
            onClick={() => setShowSettled(!showSettled)}
          >
            <ChevronRightIcon aria-hidden className={showSettled ? "size-3 rotate-90" : "size-3"} />
            <T>Settled swarms</T> {settled.length}
          </button>
          {showSettled && settled.map(row)}
        </>
      )}
    </section>
  );
}

function SwarmGroup({
  environmentId,
  swarm,
  onNavigate,
}: {
  environmentId: EnvironmentId;
  swarm: Swarm;
  onNavigate: (() => void) | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { swarmId, title } = swarm;
  const peers = useEnvironmentQuery(
    open ? serverEnvironment.swarmDetails({ environmentId, input: { swarmId } }) : null,
  );
  return (
    <>
      <div className="flex h-9 items-center rounded-md font-medium hover:bg-sidebar-row-hover has-[[data-status=active]]:bg-sidebar-row-active">
        <button
          type="button"
          aria-label={gt`Peers in ${{ title }}`}
          aria-expanded={open}
          className="flex h-full w-6 shrink-0 cursor-pointer items-center justify-center"
          onClick={() => setOpen(!open)}
        >
          <ChevronRightIcon aria-hidden className={open ? "size-3 rotate-90" : "size-3"} />
        </button>
        <Link
          to="/swarms/$swarmId"
          params={{ swarmId }}
          search={{ env: environmentId }}
          onClick={onNavigate}
          className="flex h-full min-w-0 flex-1 items-center gap-2 pe-2.5"
        >
          <NetworkIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
          <span className="truncate">
            <T>Swarm</T> {title}
          </span>
        </Link>
      </div>
      {open && peers.error && (
        <div role="alert" className="ps-6 text-destructive-foreground wrap-anywhere">
          {peers.error}{" "}
          <Button size="sm" variant="ghost" onClick={peers.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      )}
      {open &&
        peers.data?.peers.map((peer) => (
          <Link
            key={peer.name}
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(peer)}
            onClick={onNavigate}
            className="flex h-9 items-center justify-between gap-2 rounded-md ps-12 pe-2.5 hover:bg-sidebar-row-hover data-[status=active]:bg-sidebar-row-active"
          >
            <span className="truncate">{peer.name}</span>
            <span className="flex text-xs">
              <SwarmPeerState peer={peer} />
            </span>
          </Link>
        ))}
    </>
  );
}
