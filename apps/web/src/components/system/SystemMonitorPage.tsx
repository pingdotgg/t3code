import { useAtomValue } from "@effect/atom-react";
import { summarizeHostStorage } from "@t3tools/client-runtime/host-storage";
import {
  emptyMonitor,
  updateMonitor,
  monitorInterval,
  monitorTabs,
  type MonitorTab,
} from "@t3tools/client-runtime/system-monitor";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS } from "@t3tools/contracts/settings";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  HardDriveIcon,
  ListTreeIcon,
  MenuIcon,
  NetworkIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  SettingsIcon,
} from "lucide-react";
import { useState } from "react";
import {
  useLiveSystemMonitor,
  useSystemMonitorRefreshSeconds,
} from "../../hooks/useLiveHostResources";
import { cn } from "../../lib/utils";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ActiveBuilds } from "../chat/ThreadProgressBar";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { SettingsLoadingNotice } from "../settings/settingsLayout";
import { SystemStorage } from "../settings/SystemStorage";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ListeningPortsPanel } from "./ListeningPortsPanel";
import { Performance, Processes } from "./SystemMonitorPanels";

const icons = {
  overview: ActivityIcon,
  processes: ListTreeIcon,
  storage: HardDriveIcon,
  ports: NetworkIcon,
};

export function SystemMonitorPage() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/system" });
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const connected = environments.filter((env) => env.connection.phase === "connected");
  const [selected, setSelected] = useState<string | undefined>(search.environmentId);
  const [compact, setCompact] = useState(false);
  const [tab, setTab] = useState<MonitorTab>(search.tab ?? "overview");
  const host =
    connected.find((env) => env.environmentId === selected) ??
    connected.find((env) => env.environmentId === primary) ??
    connected[0];
  return (
    <AppRouteModal label={gt`System monitor`}>
      <header className="flex min-h-13 shrink-0 items-center gap-2 border-b bg-foreground/[0.035] px-3">
        <div className="hidden lg:block">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={gt`Toggle navigation`}
            aria-expanded={!compact}
            onClick={() => setCompact(!compact)}
          >
            <MenuIcon />
          </Button>
        </div>
        <h1 className="shrink-0 px-1 text-sm font-semibold">{gt`System monitor`}</h1>
        {connected.length > 1 && host ? (
          <Select
            value={host.environmentId}
            onValueChange={(id) => {
              if (id) setSelected(id);
            }}
          >
            <SelectTrigger
              className="w-auto max-w-40"
              size="sm"
              aria-label={gt`Select environment`}
            >
              <SelectValue>{host.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {connected.map((env) => (
                <SelectItem key={env.environmentId} value={env.environmentId}>
                  {env.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : (
          <span className="truncate border-s ps-3 text-xs text-muted-foreground">
            {host?.label}
          </span>
        )}
        <div className="ms-auto flex items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            aria-label={gt`Settings`}
            onClick={() => void navigate({ to: "/settings/system" })}
          >
            <SettingsIcon />
            <span className="hidden sm:inline">{gt`Settings`}</span>
          </Button>
          <AppRouteModalClose />
        </div>
      </header>
      {host ? (
        <div className="flex min-h-0 flex-1">
          <nav
            aria-label={gt`System performance view`}
            className={cn(
              "w-13 shrink-0 space-y-1 overflow-y-auto border-e bg-foreground/[0.035] px-1.5 py-3",
              !compact && "lg:w-46",
            )}
          >
            {monitorTabs.map(({ value, label }) => {
              const Icon = icons[value];
              return (
                <SharedTooltipTrigger
                  key={value}
                  label={m(label)}
                  side="right"
                  render={
                    <button
                      type="button"
                      aria-label={m(label)}
                      aria-current={tab === value ? "page" : undefined}
                      onClick={() => setTab(value)}
                      className="relative flex min-h-11 w-full items-center justify-center gap-3 rounded-md px-2 text-sm hover:bg-muted/50 aria-[current=page]:bg-foreground/[0.07] aria-[current=page]:font-medium aria-[current=page]:before:absolute aria-[current=page]:before:start-0 aria-[current=page]:before:h-5 aria-[current=page]:before:w-[3px] aria-[current=page]:before:rounded-full aria-[current=page]:before:bg-info lg:justify-start lg:px-3"
                    />
                  }
                >
                  <Icon className="size-4.5 shrink-0" />
                  {!compact && (
                    <span className="hidden min-w-0 wrap-anywhere text-start lg:block">
                      {m(label)}
                    </span>
                  )}
                </SharedTooltipTrigger>
              );
            })}
          </nav>
          <SystemMonitorBody
            key={host.environmentId}
            environmentId={host.environmentId}
            hostLabel={host.label}
            arch={host.serverConfig?.environment.platform.arch}
            tab={tab}
            onTabChange={setTab}
          />
        </div>
      ) : (
        <p className="p-6 text-sm text-muted-foreground">{gt`Connect an environment to monitor its live system performance.`}</p>
      )}
    </AppRouteModal>
  );
}

function SystemMonitorBody({
  environmentId,
  hostLabel,
  arch,
  tab,
  onTabChange,
}: {
  environmentId: EnvironmentId;
  hostLabel: string;
  arch: string | undefined;
  tab: MonitorTab;
  onTabChange: (tab: MonitorTab) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [paused, setPaused] = useState(false);
  const [metric, setMetric] = useState("cpu");
  const storage = tab === "storage";
  const ports = tab === "ports";
  const refreshSeconds = useSystemMonitorRefreshSeconds(environmentId);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const live = useLiveSystemMonitor(environmentId, !storage && !ports && !paused);
  const volumes = useEnvironmentQuery(
    storage ? serverEnvironment.hostResources({ environmentId, input: {} }) : null,
  );
  const [monitor, setMonitor] = useState(emptyMonitor);
  const current = updateMonitor(monitor, live.data);
  if (current !== monitor) setMonitor(current);
  const snapshot = storage ? volumes.data : current.snapshot;
  const query = storage ? volumes : live;
  const handleIntervalChange = (next: string | null) => {
    const parsed = monitorInterval(next);
    if (parsed)
      void updateSettings({ environmentId, input: { systemMonitorRefreshSeconds: parsed } });
  };
  if (ports)
    return (
      <div className="min-w-0 flex-1 overflow-auto p-4 sm:p-6">
        <ListeningPortsPanel environmentId={environmentId} hostLabel={hostLabel} />
      </div>
    );
  return (
    <section className="flex min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-foreground/[0.025] px-3 py-2.5 sm:px-5">
        <h2 className="text-base font-semibold">
          {m(monitorTabs.find((item) => item.value === tab)!.label)}
        </h2>
        <div className="flex flex-wrap items-center gap-1">
          {!storage && (
            <>
              <span className="me-2 hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex">
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    paused ? "bg-muted-foreground" : "bg-success",
                  )}
                />
                {paused ? gt`Paused` : gt`Live`}
              </span>
              <Select
                value={String(refreshSeconds)}
                disabled={!canUpdate}
                onValueChange={handleIntervalChange}
              >
                <SelectTrigger
                  className="w-auto max-w-40"
                  size="sm"
                  aria-label={gt`Refresh interval`}
                >
                  <SelectValue>{gt`Every ${{ seconds: refreshSeconds }}s`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS.map((seconds) => (
                    <SelectItem
                      key={seconds}
                      value={String(seconds)}
                    >{gt`Every ${{ seconds }}s`}</SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Button
                variant="ghost"
                size="sm"
                disabled={!snapshot}
                onClick={() => setPaused(!paused)}
              >
                {paused ? <PlayIcon /> : <PauseIcon />}
                {paused ? gt`Resume` : gt`Pause`}
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            aria-label={gt`Refresh`}
            disabled={query.isPending || (!storage && paused)}
            onClick={query.refresh}
          >
            <RefreshCwIcon />
            <span className="hidden sm:inline">{gt`Refresh`}</span>
          </Button>
        </div>
      </div>
      {tab === "overview" && <ActiveBuilds environmentId={environmentId} />}
      {query.error && (
        <p role="alert" className="wrap-anywhere px-4 py-3 text-sm text-destructive-foreground">
          {query.error}
        </p>
      )}
      {!snapshot ? (
        query.error ? null : (
          <SettingsLoadingNotice />
        )
      ) : storage ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <SystemStorage
            environmentId={environmentId}
            disks={summarizeHostStorage(snapshot)?.disks ?? []}
          />
        </div>
      ) : tab === "processes" ? (
        <Processes snapshot={snapshot} />
      ) : (
        <Performance
          snapshot={snapshot}
          history={current.history}
          arch={arch}
          selected={metric}
          onSelect={setMetric}
          onStorage={() => onTabChange("storage")}
        />
      )}
    </section>
  );
}
