import {
  appendSystemMonitorHistory,
  summarizeHostResources,
  type SystemMonitorHistoryPoint,
} from "@t3tools/client-runtime/host-storage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import {
  SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS,
  type SystemMonitorRefreshSeconds,
} from "@t3tools/contracts/settings";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ActivityIcon, PauseIcon, PlayIcon, RefreshCwIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";

import {
  useLiveSystemMonitor,
  useSystemMonitorRefreshSeconds,
} from "../../hooks/useLiveHostResources";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ActiveBuilds } from "../chat/ThreadProgressBar";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { SettingsLoadingNotice } from "../settings/settingsLayout";
import { SystemStorage } from "../settings/SystemStorage";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { DeferredSpinner } from "../ui/DeferredSpinner";
import { ListeningPortsPanel } from "./ListeningPortsPanel";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { DiskUsageRow, LiveBtopOverview } from "./SystemMonitorPanels";

export function SystemMonitorPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/system" });
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvs = environments.filter((env) => env.connection.phase === "connected");

  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(
    (search.environmentId as EnvironmentId | undefined) ?? null,
  );
  const [tab, setTab] = useState<"overview" | "storage" | "ports">(
    search.tab === "ports" ? "ports" : search.tab === "storage" ? "storage" : "overview",
  );

  const activeEnv =
    connectedEnvs.find((env) => env.environmentId === selectedEnvId) ??
    connectedEnvs.find((env) => env.environmentId === primaryEnvironmentId) ??
    connectedEnvs[0] ??
    null;

  return (
    <AppRouteModal label={gt`System performance`}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <ActivityIcon className="size-4 shrink-0 text-primary" />
            <h1 className="truncate text-sm font-semibold text-foreground">
              {gt`System performance`}
            </h1>
            {connectedEnvs.length > 1 && activeEnv ? (
              <Select
                value={activeEnv.environmentId}
                onValueChange={(value) => {
                  if (value) setSelectedEnvId(value as EnvironmentId);
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-auto min-w-28"
                  aria-label={gt`Select environment`}
                >
                  <SelectValue>{activeEnv.label}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {connectedEnvs.map((env) => (
                    <SelectItem key={env.environmentId} value={env.environmentId}>
                      {env.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : activeEnv ? (
              <Badge variant="secondary">{activeEnv.label}</Badge>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void navigate({ to: "/settings/system" })}
            >
              <SettingsIcon />
              {gt`Settings`}
            </Button>
            <AppRouteModalClose />
          </div>
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="mx-auto w-full max-w-5xl space-y-4 px-4 py-4 sm:px-6 sm:py-5">
            {activeEnv ? (
              <SystemMonitorBody
                key={activeEnv.environmentId}
                environmentId={activeEnv.environmentId}
                tab={tab}
                onTabChange={setTab}
              />
            ) : (
              <p className="text-sm text-muted-foreground">
                {gt`Connect an environment to monitor its live system performance.`}
              </p>
            )}
          </div>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}

function SystemMonitorBody({
  environmentId,
  tab,
  onTabChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly tab: "overview" | "storage" | "ports";
  readonly onTabChange: (tab: "overview" | "storage" | "ports") => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const storage = tab === "storage";
  const ports = tab === "ports";
  const [paused, setPaused] = useState(false);
  const refreshSeconds = useSystemMonitorRefreshSeconds(environmentId);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

  const live = useLiveSystemMonitor(environmentId, !storage && !ports && !paused);
  const volumes = useEnvironmentQuery(
    storage ? serverEnvironment.hostResources({ environmentId, input: {} }) : null,
  );

  const [lastLiveSnapshot, setLastLiveSnapshot] = useState<HostResourcesSnapshot | null>(null);
  const [history, setHistory] = useState<ReadonlyArray<SystemMonitorHistoryPoint>>([]);
  if (!storage && live.data && live.data.sampledAt !== lastLiveSnapshot?.sampledAt) {
    setLastLiveSnapshot(live.data);
    setHistory((prev) => appendSystemMonitorHistory(prev, live.data!));
  }

  const query = storage ? volumes : live;
  const snapshot = storage ? volumes.data : (live.data ?? lastLiveSnapshot);
  const resources = snapshot && summarizeHostResources(snapshot);
  const summary = resources?.storage;
  const uptime = snapshot?.uptimeSeconds;
  const loadAverage = resources?.loadAverage;

  const handleIntervalChange = (next: string | null) => {
    const parsed = Number(next);
    if (SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS.includes(parsed as SystemMonitorRefreshSeconds)) {
      void updateSettings({
        environmentId,
        input: { systemMonitorRefreshSeconds: parsed as SystemMonitorRefreshSeconds },
      });
    }
  };

  const tabs = (
    <ToggleGroup
      aria-label={gt`System performance view`}
      value={[tab]}
      onValueChange={([selected]) => {
        if (selected === "overview" || selected === "storage" || selected === "ports")
          onTabChange(selected);
      }}
    >
      <Toggle value="overview">{gt`Overview`}</Toggle>
      <Toggle value="storage">{gt`Storage`}</Toggle>
      <Toggle value="ports">{gt`Ports`}</Toggle>
    </ToggleGroup>
  );
  if (ports)
    return (
      <>
        {tabs}
        <ListeningPortsPanel environmentId={environmentId} />
      </>
    );
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {tabs}
          {!storage && (loadAverage || uptime !== undefined) ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 pl-1 font-mono text-xs tabular-nums text-muted-foreground">
              {loadAverage ? (
                <span>
                  {gt`Load: ${{ values: loadAverage.map((v) => v.toFixed(2)).join(" · ") }}`}
                </span>
              ) : null}
              {uptime !== undefined ? (
                <span>
                  {gt`Uptime: ${{ duration: uptime < 60 ? formatWholeSecondsDuration(uptime * 1000, m) : formatDuration(uptime * 1000, m) }}`}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!storage ? (
            <>
              <Badge variant={paused ? "secondary" : "default"}>
                <ActivityIcon className="size-3" />
                {paused ? gt`Paused` : gt`Live · ${{ seconds: refreshSeconds }}s`}
              </Badge>
              <Select value={String(refreshSeconds)} onValueChange={handleIntervalChange}>
                <SelectTrigger
                  size="sm"
                  className="w-auto min-w-28"
                  aria-label={gt`Refresh interval`}
                >
                  <SelectValue>{gt`Every ${{ seconds: refreshSeconds }}s`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS.map((sec) => (
                    <SelectItem key={sec} value={String(sec)}>
                      {gt`Every ${{ seconds: sec }}s`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Button variant="outline" size="sm" onClick={() => setPaused((p) => !p)}>
                {paused ? <PlayIcon /> : <PauseIcon />}
                {paused ? gt`Resume` : gt`Pause`}
              </Button>
            </>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            disabled={query.isPending}
            onClick={() => query.refresh()}
          >
            {query.isPending && !snapshot ? <DeferredSpinner /> : <RefreshCwIcon />}
            {gt`Refresh`}
          </Button>
        </div>
      </div>

      {!storage && <ActiveBuilds environmentId={environmentId} />}
      {query.error && !snapshot ? (
        <p
          role="alert"
          className="wrap-anywhere rounded-lg border border-destructive/40 px-4 py-3 text-sm text-destructive-foreground"
        >
          {query.error}
        </p>
      ) : !snapshot || !resources ? (
        <SettingsLoadingNotice />
      ) : storage ? (
        <div className="rounded-xl border border-border/70 bg-card/60">
          <SystemStorage environmentId={environmentId} disks={summary?.disks ?? []} />
        </div>
      ) : (
        <>
          <LiveBtopOverview snapshot={snapshot} resources={resources} history={history} />
          {summary ? (
            <div className="rounded-xl border border-border/70 bg-card/60">
              <div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
                <span className="text-sm font-medium">{gt`Disks`}</span>
                {summary.disks.length > 0 ? (
                  <Button variant="ghost" size="sm" onClick={() => onTabChange("storage")}>
                    {gt`Analyze storage`}
                  </Button>
                ) : null}
              </div>
              <div className="divide-y divide-border/50">
                {summary.disks.length > 0 ? (
                  summary.disks.map((disk) => <DiskUsageRow key={disk.mount} disk={disk} />)
                ) : (
                  <DiskUsageRow disk={summary.primary} />
                )}
              </div>
            </div>
          ) : null}
        </>
      )}
    </>
  );
}
