import { useLocation } from "@tanstack/react-router";
import {
  summarizeHostResources,
  type HostStorageSummary,
} from "@t3tools/client-runtime/host-storage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  CpuIcon,
  HardDriveIcon,
  MemoryStickIcon,
  MicrochipIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useLiveHostResources } from "../../hooks/useLiveHostResources";
import { formatBytes } from "../../lib/formatBytes";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsLoadingNotice, SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { AkCodeMigrationSection } from "./AkCodeMigrationSection";
import { SystemStorage } from "./SystemStorage";

export function SystemSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const hash = useLocation({ select: (location) => location.hash });
  const [previousHash, setPreviousHash] = useState(hash);
  const [section, setSection] = useState(hash === "system-storage" ? hash : "system-overview");
  if (hash !== previousHash) {
    setPreviousHash(hash);
    if (hash === "system-storage" || hash === "system-overview") setSection(hash);
  }
  return (
    <SettingsPageContainer>
      {environment ? (
        <SystemMonitor
          key={environment.environmentId}
          environmentId={environment.environmentId}
          storage={section === "system-storage"}
          onSelect={setSection}
        />
      ) : (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">{gt`Connect an environment to monitor its resources.`}</p>
      )}
    </SettingsPageContainer>
  );
}

function SystemMonitor({
  environmentId,
  storage,
  onSelect,
}: {
  environmentId: EnvironmentId;
  storage: boolean;
  onSelect: (value: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const live = useLiveHostResources(environmentId, !storage);
  const volumes = useEnvironmentQuery(
    storage ? serverEnvironment.hostResources({ environmentId, input: {} }) : null,
  );
  const query = storage ? volumes : live;
  const snapshot = query.data;
  const resources = snapshot && summarizeHostResources(snapshot);
  const summary = resources?.storage;
  const section = storage ? "system-storage" : "system-overview";
  const uptime = snapshot?.uptimeSeconds;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4">
        <ToggleGroup
          aria-label={gt`System monitor`}
          value={[section]}
          onValueChange={([selected]) => {
            if (selected) onSelect(selected);
          }}
        >
          <Toggle value="system-overview">{gt`Overview`}</Toggle>
          <Toggle value="system-storage">{gt`Storage`}</Toggle>
        </ToggleGroup>
        <Button
          variant="outline"
          size="sm"
          disabled={query.isPending}
          onClick={() => query.refresh()}
        >
          {query.isPending ? <Spinner /> : <RefreshCwIcon />}
          {gt`Refresh`}
        </Button>
      </div>
      <SettingsSection
        {...setting(section)}
        headerAction={
          !storage && uptime !== undefined ? (
            <span className="text-xs text-muted-foreground">
              {gt`Uptime: ${{ duration: uptime < 60 ? formatWholeSecondsDuration(uptime * 1000, m) : formatDuration(uptime * 1000, m) }}`}
            </span>
          ) : null
        }
      >
        {query.error ? (
          <p role="alert" className="wrap-anywhere px-4 py-3 text-sm text-destructive-foreground">
            {query.error}
          </p>
        ) : !snapshot || !resources ? (
          <SettingsLoadingNotice />
        ) : storage ? (
          <SystemStorage environmentId={environmentId} disks={summary?.disks ?? []} />
        ) : (
          <ProcessorUsage snapshot={snapshot} resources={resources} />
        )}
      </SettingsSection>
      {!storage && summary && (
        <SettingsSection
          title={gt`Disks`}
          headerAction={
            summary.disks.length > 0 && (
              <Button variant="ghost" size="sm" onClick={() => onSelect("system-storage")}>
                {gt`Analyze storage`}
              </Button>
            )
          }
        >
          {summary.disks.length > 0 ? (
            summary.disks.map((disk) => <DiskUsage key={disk.mount} disk={disk} />)
          ) : (
            <DiskUsage disk={summary.primary} />
          )}
        </SettingsSection>
      )}
      <AkCodeMigrationSection environmentId={environmentId} disks={summary?.disks ?? []} />
    </>
  );
}

function ProcessorUsage({
  snapshot,
  resources,
}: {
  snapshot: HostResourcesSnapshot;
  resources: ReturnType<typeof summarizeHostResources>;
}) {
  const gt = useGT();
  const { memory, cpuPercent, gpus } = resources;
  return (
    <>
      <UsageMeter
        icon={<CpuIcon className="size-4" />}
        label={gt({ context: "machine load row label" })`CPU`}
        detail={
          <>
            <span>{snapshot.cpuModel}</span>
            <span>{gt`${plural(
              { count: snapshot.cpuCount },
              {
                one: part`${{ count: snapshot.cpuCount }} CPU`,
                other: part`${{ count: snapshot.cpuCount }} CPUs`,
              },
            )}`}</span>
          </>
        }
        value={cpuPercent}
      />
      <UsageMeter
        icon={<MemoryStickIcon className="size-4" />}
        label={gt({ context: "machine load row label" })`Memory`}
        detail={
          memory.totalBytes > 0
            ? gt`${{ used: formatBytes(memory.usedBytes) }} of ${{ total: formatBytes(memory.totalBytes) }} used`
            : null
        }
        value={memory.totalBytes > 0 ? memory.usedPercent : null}
      />
      {gpus.map((gpu) => (
        <UsageMeter
          key={gpu.key}
          icon={<MicrochipIcon className="size-4" />}
          label={gt`GPU · ${{ name: gpu.name }}`}
          detail={
            gpu.usedMemoryBytes !== null && gpu.totalMemoryBytes !== null
              ? gt`GPU memory: ${{ memory: `${formatBytes(gpu.usedMemoryBytes)} / ${formatBytes(gpu.totalMemoryBytes)}` }}`
              : null
          }
          value={gpu.usedPercent}
        />
      ))}
    </>
  );
}

function DiskUsage({
  disk,
}: {
  disk: HostStorageSummary["primary"] | HostStorageSummary["disks"][number];
}) {
  const gt = useGT();
  return (
    <UsageMeter
      icon={<HardDriveIcon className="size-4" />}
      label={"displayName" in disk ? disk.displayName : gt`Disk`}
      value={disk.usedPercent}
      detail={
        <>
          {"mount" in disk && disk.mount !== disk.displayName && (
            <span dir="ltr" className="wrap-anywhere font-mono" data-broadcast-private>
              {disk.mount}
            </span>
          )}
          <span>{gt`${{ free: formatBytes(disk.freeBytes) }} free of ${{ total: formatBytes(disk.totalBytes) }}`}</span>
        </>
      }
    />
  );
}

function UsageMeter({
  icon,
  label,
  value,
  detail,
}: {
  icon: ReactNode;
  label: string;
  value: number | null;
  detail: ReactNode;
}) {
  const gt = useGT();
  return (
    <div className="space-y-2 px-3 py-3 sm:px-4">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">{icon}</span>
        <span className="wrap-anywhere flex-1 text-sm font-medium">{label}</span>
        <span className="shrink-0 text-sm tabular-nums">
          {value === null ? gt`Unavailable` : `${value}%`}
        </span>
      </div>
      {value !== null && (
        <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/15">
          <div className="h-full rounded-full bg-primary" style={{ width: `${value}%` }} />
        </div>
      )}
      {detail && (
        <div className="flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground">
          {detail}
        </div>
      )}
    </div>
  );
}
