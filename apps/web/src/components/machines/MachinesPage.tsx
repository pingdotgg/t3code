import { useAtomValue } from "@effect/atom-react";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, plural, part, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";

import { isElectron } from "../../env";
import { useDocumentVisible } from "../../hooks/useDocumentVisible";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import {
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
} from "../../providerInstances";
import {
  type EnvironmentPresentation,
  useEnvironmentMachines,
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { environmentThreadShells } from "../../state/threads";
import { formatElapsedDurationLabel } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { MachineLoadRows, useLiveMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { UsageRow } from "../chat/ThreadDetailsUsage";
import { ConnectionStatusDot, connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

const isConnected = (environment: EnvironmentPresentation) =>
  environment.connection.phase === "connected";

export function MachinesPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const machineById = useEnvironmentMachines();
  const documentVisible = useDocumentVisible();
  // This computer first, then online machines, so the ones that can report sit on top.
  const machines = environments
    .filter((environment) => environment.entry.enabled)
    .toSorted(
      (left, right) =>
        Number(right.environmentId === primaryId) - Number(left.environmentId === primaryId) ||
        Number(isConnected(right)) - Number(isConnected(left)) ||
        left.label.localeCompare(right.label),
    );
  const online = machines.filter(isConnected).length;

  return (
    <SidebarInset
      {...workspaceAreaProps("machines", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <WorkspaceBreadcrumb ariaLabel={gt`Machines breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, list of connected computers">Machines</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <span className="shrink-0 text-sm text-muted-foreground tabular-nums">
            {gt`${{ count: online }} online`}
          </span>
          <div className="min-w-0 flex-1" />
          <div className="flex items-center [-webkit-app-region:no-drag]">
            <Button
              size="sm"
              variant="outline"
              onClick={() => void navigate({ to: "/settings/connections" })}
            >
              <PlusIcon />
              <T>Add machine</T>
            </Button>
          </div>
        </WorkspacePageHeader>

        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="expanded">
            {machines.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>No machines connected.</T>
              </p>
            ) : (
              <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                {machines.map((environment) => (
                  <MachineCard
                    key={environment.environmentId}
                    environment={environment}
                    isThisComputer={environment.environmentId === primaryId}
                    machineKind={machineById.get(environment.environmentId) ?? "server"}
                    live={documentVisible}
                  />
                ))}
              </ul>
            )}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}

function MachineCard({
  environment,
  isThisComputer,
  machineKind,
  live,
}: {
  readonly environment: EnvironmentPresentation;
  readonly isThisComputer: boolean;
  readonly machineKind: EnvironmentMachineKind;
  readonly live: boolean;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const connected = isConnected(environment);
  const load = useLiveMachineLoad(environmentId, live && connected);
  const sample = load?.sample ?? null;
  const uptime =
    sample?.uptimeSeconds === undefined
      ? null
      : formatElapsedDurationLabel(
          new Date(sample.sampledAt - sample.uptimeSeconds * 1000).toISOString(),
          sample.sampledAt,
        );
  const details = [
    isThisComputer ? gt`This computer` : null,
    sample?.osName ?? null,
    uptime === null ? null : gt`Up ${{ duration: uptime }}`,
  ].filter((detail) => detail !== null);
  const temperature = sample?.cpuTemperatureCelsius ?? null;

  return (
    <li className="flex min-w-0 flex-col gap-4 rounded-xl border border-border/60 bg-card/40 p-4 shadow-xs/5">
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background">
          <EnvironmentMachineIcon kind={machineKind} className="size-5 text-muted-foreground" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2 className="truncate text-sm font-medium">{environment.label}</h2>
            <ConnectionStatusDot
              dotClassName={connectionPhaseDotClassName(environment.connection.phase)}
              tooltipText={connected ? gt`Online` : gt`Offline`}
            />
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {connected ? details.join(" · ") : gt`Offline`}
          </p>
        </div>
      </div>

      {sample !== null ? (
        <div className="-mx-2.5 grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
          <MachineLoadRows snapshot={sample} pressure={load?.pressure} />
          {temperature !== null ? (
            <UsageRow
              label={gt({ context: "machine load row label" })`Temperature`}
              // A CPU near 100 °C is throttling; the bar reads against that ceiling.
              fill={Math.min(100, temperature)}
              tone={temperature >= 90 ? "error" : temperature >= 80 ? "warning" : null}
              muted
              value={`${temperature} °C`}
              tooltip={<span className="text-foreground">{gt`Hottest CPU sensor`}</span>}
            />
          ) : null}
        </div>
      ) : null}

      {connected ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-6 gap-y-2 border-t border-border/60 pt-3 text-xs">
          <dt className="text-muted-foreground">
            <T>Running</T>
          </dt>
          <dd>
            <RunningThreads environmentId={environmentId} />
          </dd>
          <dt className="text-muted-foreground">
            <T>Agents</T>
          </dt>
          <dd>
            <MachineAgents environmentId={environmentId} />
          </dd>
        </dl>
      ) : null}
    </li>
  );
}

function RunningThreads({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  // A count, so the card re-renders only when it changes, not on every thread update.
  const count = useAtomValue(
    environmentThreadShells.threadShellsAtom,
    (shells) =>
      shells.filter((shell) => shell.environmentId === environmentId && isThreadWorking(shell))
        .length,
  );
  if (count === 0) {
    return (
      <span className="text-muted-foreground">
        <T>Idle</T>
      </span>
    );
  }
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} thread`,
      other: part`${{ count }} threads`,
    },
  )}`;
}

function MachineAgents({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const agents = deriveProviderInstanceEntries(providers).filter(isProviderInstancePickerReady);
  if (agents.length === 0) {
    return (
      <span className="text-muted-foreground">
        <T>None</T>
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-2">
      {agents.map((agent) => (
        <SharedTooltipTrigger
          key={agent.instanceId}
          render={<span className="flex" />}
          label={agent.displayName}
        >
          <ProviderInstanceIcon
            driverKind={agent.driverKind}
            displayName={agent.displayName}
            accentColor={agent.accentColor}
            acpRegistryAgentId={agent.acpRegistryAgentId}
            acpRegistryIconUrl={agent.acpRegistryIconUrl}
            size="compact"
          />
        </SharedTooltipTrigger>
      ))}
    </span>
  );
}
