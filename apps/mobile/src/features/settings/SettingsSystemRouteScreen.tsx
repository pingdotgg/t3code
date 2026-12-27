// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { createWorktreeScan, worktreeBreakdown } from "@t3tools/client-runtime/worktreeStorage";
import { vcsEnvironment } from "../../state/vcs";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  formatBytesPerSecond,
  summarizeHostResources,
  type HostStorageSummary,
} from "@t3tools/client-runtime/host-storage";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import {
  DEFAULT_SYSTEM_MONITOR_REFRESH_SECONDS,
  SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS,
  type SystemMonitorRefreshSeconds,
} from "@t3tools/contracts/settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useAppForeground } from "../../lib/appState";
import {
  useProject,
  useProjects,
  useVisibleThreadShells,
  useQuietThreadShell,
} from "../../state/entities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { ThreadProgressCard } from "../threads/ThreadProgressCard";
import { StorageAnalysis } from "./StorageAnalysis";
import { SettingsScreen } from "./components/SettingsScreen";
import { pushSettingsPage } from "./settings-navigation";

type SystemProps = StaticScreenProps<{ readonly environmentId: EnvironmentId } | undefined>;

export function SettingsSystemRouteScreen({ route }: SystemProps) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environments } = useEnvironments();
  const hosts = environments.filter((host) => host.connection.phase === "connected");
  const [selected, setSelected] = useState<EnvironmentId | null | undefined>(
    route.params?.environmentId,
  );
  const [tab, setTab] = useState<"overview" | "storage">("overview");
  const host =
    selected === undefined && hosts.length === 1
      ? hosts[0]
      : hosts.find((item) => item.environmentId === selected);
  return (
    <SettingsScreen title={gt`System`}>
      <ScreenScrollView
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        contentInsetAdjustmentBehavior="automatic"
      >
        <ListSection title={host ? gt`Environment` : gt`Select an environment`}>
          {hosts.length === 0 ? (
            <Text className="p-4 text-foreground-muted">{gt`No connected environments`}</Text>
          ) : host && hosts.length === 1 ? (
            <View className="gap-1 p-4">
              <Text className="font-t3-medium text-foreground">{host.label}</Text>
              <Text textRole="footnote" className="text-foreground-muted">
                {host.displayUrl}
              </Text>
            </View>
          ) : (
            (host ? [host] : hosts).map((item) => (
              <ListRow
                key={item.environmentId}
                icon="desktopcomputer"
                label={item.label}
                description={item.displayUrl ?? undefined}
                onPress={() => setSelected(host ? null : item.environmentId)}
              />
            ))
          )}
        </ListSection>
        {host ? (
          <>
            <SegmentedControl
              role="tab"
              options={[
                { value: "overview", label: gt`Overview` },
                { value: "storage", label: gt`Storage` },
              ]}
              selected={tab}
              onSelect={setTab}
            />
            {tab === "overview" && <ThreadProgressCard environmentId={host.environmentId} />}
            <HostResources
              key={host.environmentId}
              environmentId={host.environmentId}
              storage={tab === "storage"}
              detailed
            />
          </>
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

export function ThreadDetailsSheet({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = route.params;
  const thread = useQuietThreadShell(route.params);
  const project = useProject(thread ? { environmentId, projectId: thread.projectId } : null);
  const { presentationById } = useEnvironments();
  const host = presentationById.get(environmentId);
  return (
    <FitSheet
      header={<SheetHeader title={gt`Thread details`} onClose={() => navigation.goBack()} />}
    >
      {thread ? (
        <ListSection>
          <View className="gap-1.5 p-4">
            <Text selectable className="font-t3-medium text-foreground">
              {thread.title}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {[host?.entry.target.label, project?.title, thread.branch]
                .filter(Boolean)
                .join("  ·  ")}
            </Text>
            <Text selectable textRole="footnote" className="text-foreground-muted">
              {thread.worktreePath ?? project?.workspaceRoot}
            </Text>
          </View>
        </ListSection>
      ) : null}
      <HostResources environmentId={environmentId} />
      <ListSection>
        <ListRow
          icon="chart.bar.xaxis"
          label={gt`System monitor`}
          description={gt`Overview and storage`}
          onPress={() => pushSettingsPage(navigation, "SettingsSystem", { environmentId })}
        />
      </ListSection>
    </FitSheet>
  );
}

function HostResources({
  environmentId,
  storage = false,
  detailed = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly storage?: boolean;
  readonly detailed?: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const { presentationById } = useEnvironments();
  const refreshSeconds =
    presentationById.get(environmentId)?.serverConfig?.settings.systemMonitorRefreshSeconds ??
    DEFAULT_SYSTEM_MONITOR_REFRESH_SECONDS;
  const resources = useEnvironmentQuery(
    !canRead
      ? null
      : storage
        ? serverEnvironment.hostResources({ environmentId, input: {} })
        : focused && foreground
          ? detailed
            ? serverEnvironment.liveSystemMonitor({
                environmentId,
                input: {
                  includeGpu: true,
                  detailed: true,
                  refreshIntervalMs: refreshSeconds * 1000,
                },
              })
            : serverEnvironment.liveHostResources({
                environmentId,
                input: {
                  includeGpu: true,
                  live: true,
                  refreshIntervalMs: refreshSeconds * 1000,
                },
              })
          : null,
  );
  if (!canRead)
    return <Text className="text-foreground-muted">{gt`Host resources are unavailable.`}</Text>;
  if (!resources.data)
    return (
      <ListSection problem={resources.error ?? undefined}>
        {resources.error ? (
          <ListActionRow label={gt`Try again`} icon="arrow.clockwise" onPress={resources.refresh} />
        ) : (
          <Text className="p-4 text-foreground-muted">{gt`Loading host resources…`}</Text>
        )}
      </ListSection>
    );
  if (!storage) {
    return (
      <Overview
        environmentId={environmentId}
        snapshot={resources.data}
        refreshSeconds={refreshSeconds}
        detailed={detailed}
      />
    );
  }
  return (
    <>
      <Storage
        environmentId={environmentId}
        summary={summarizeHostResources(resources.data).storage}
        refresh={resources.refresh}
      />
      <ListSection>
        <ListRow
          icon="square.on.square"
          label={gt`Manage worktrees`}
          description={gt`Review branches and remove unused checkouts`}
          onPress={() =>
            navigation.navigate("ManageWorktrees", {
              targets: [{ environmentId, projectId: null }],
            })
          }
        />
      </ListSection>
    </>
  );
}

function Meter({
  label,
  percent,
  detail,
}: {
  readonly label: string;
  readonly percent: number | null;
  readonly detail?: string | undefined;
}) {
  const gt = useGT();
  return (
    <View className="gap-2 px-4 py-3">
      <View className="flex-row items-center justify-between gap-3">
        <Text className="shrink font-t3-medium text-foreground">{label}</Text>
        <Text className="text-foreground-muted">
          {percent === null ? gt`Unavailable` : `${percent}%`}
        </Text>
      </View>
      {percent !== null ? (
        <View className="h-1.5 overflow-hidden rounded-full bg-subtle-strong">
          <View className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
        </View>
      ) : null}
      {detail ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

function Overview({
  environmentId,
  snapshot,
  refreshSeconds,
  detailed = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: HostResourcesSnapshot;
  readonly refreshSeconds: number;
  readonly detailed?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [sortBy, setSortBy] = useState<"cpu" | "memory">("cpu");
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const handleSelectRefresh = (value: string) => {
    const parsed = Number(value) as SystemMonitorRefreshSeconds;
    if (SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS.includes(parsed)) {
      void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
        environmentId,
        input: { systemMonitorRefreshSeconds: parsed },
      });
    }
  };
  const summary = summarizeHostResources(snapshot);
  const { cpuPercent, cpuCores, memory, swap, gpus, storage, diskIo, network, topProcesses } =
    summary;
  const cpuDetail = [
    snapshot.cpuModel,
    summary.cpuFrequencyLabel,
    summary.cpuTemperatureC !== null ? `${Math.round(summary.cpuTemperatureC)}°C` : null,
    summary.loadAverage
      ? gt`Load ${{ values: summary.loadAverage.map((n) => n.toFixed(2)).join(" · ") }}`
      : null,
    gt`Logical CPUs ${{ count: snapshot.cpuCount }}`,
  ]
    .filter(Boolean)
    .join(" · ");

  const sortedProcesses = [...topProcesses]
    .sort((a, b) =>
      sortBy === "cpu"
        ? b.cpuPercent - a.cpuPercent || b.memoryBytes - a.memoryBytes
        : b.memoryBytes - a.memoryBytes || b.cpuPercent - a.cpuPercent,
    )
    .slice(0, 8);

  return (
    <View className="gap-4">
      {detailed && canUpdateSettings ? (
        <ListSection title={gt`Live refresh interval`}>
          <View className="p-3">
            <SegmentedControl
              role="tab"
              options={SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS.map((sec) => ({
                value: String(sec),
                label: `${sec}s`,
              }))}
              selected={String(refreshSeconds)}
              onSelect={handleSelectRefresh}
            />
          </View>
        </ListSection>
      ) : null}
      <ListSection title={detailed ? gt`System · Live (${String(refreshSeconds)}s)` : gt`System`}>
        <Meter label="CPU" percent={cpuPercent} detail={cpuDetail} />
        {detailed && cpuCores.length > 0 ? (
          <View className="flex-row flex-wrap gap-1.5 px-4 pb-3">
            {cpuCores.map((core) => (
              <View key={core.id} className="w-12 gap-1 rounded bg-subtle px-1.5 py-1">
                <Text textRole="caption" className="text-foreground-muted">
                  {`${core.label} ${core.percent}%`}
                </Text>
                <View className="h-1 overflow-hidden rounded-full bg-subtle-strong">
                  <View
                    className="h-full rounded-full bg-primary"
                    style={{ width: `${core.percent}%` }}
                  />
                </View>
              </View>
            ))}
          </View>
        ) : null}
        <Meter
          label={gt`Memory`}
          percent={memory.usedPercent}
          detail={[
            `${formatBytes(memory.usedBytes)} / ${formatBytes(memory.totalBytes)}`,
            memory.cachedBytes !== null
              ? gt`Cached ${{ value: formatBytes(memory.cachedBytes) }}`
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        />
        {swap ? (
          <Meter
            label={gt`Swap`}
            percent={swap.usedPercent}
            detail={`${formatBytes(swap.usedBytes)} / ${formatBytes(swap.totalBytes)}`}
          />
        ) : null}
        {gpus.length === 0 ? (
          <Meter label="GPU" percent={null} />
        ) : (
          gpus.map((gpu) => (
            <Meter
              key={gpu.key}
              label={gt`GPU · ${{ name: gpu.name }}`}
              percent={gpu.usedPercent}
              detail={
                [
                  gpu.usedMemoryBytes !== null && gpu.totalMemoryBytes !== null
                    ? `${formatBytes(gpu.usedMemoryBytes)} / ${formatBytes(gpu.totalMemoryBytes)}`
                    : null,
                  gpu.temperatureC != null ? `${Math.round(gpu.temperatureC)}°C` : null,
                  gpu.powerWatts != null
                    ? gpu.powerLimitWatts != null
                      ? `${Math.round(gpu.powerWatts)}W / ${Math.round(gpu.powerLimitWatts)}W`
                      : `${Math.round(gpu.powerWatts)}W`
                    : null,
                  gpu.fanSpeedPercent != null ? gt`Fan ${String(gpu.fanSpeedPercent)}%` : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || undefined
              }
            />
          ))
        )}
        <Meter
          label={gt`Disk`}
          percent={storage?.primary.usedPercent ?? null}
          detail={
            storage
              ? gt`${{ free: formatBytes(storage.primary.freeBytes) }} free of ${{ total: formatBytes(storage.primary.totalBytes) }}`
              : undefined
          }
        />
        {snapshot.uptimeSeconds !== undefined ? (
          <Text
            textRole="footnote"
            className="px-4 pb-4 text-foreground-muted"
          >{gt`Uptime ${{ time: formatWholeSecondsDuration(snapshot.uptimeSeconds * 1000, m) }}`}</Text>
        ) : null}
      </ListSection>

      {detailed && (network.length > 0 || diskIo !== null) ? (
        <ListSection title={gt`Network & Disk I/O`}>
          {network.length > 0 ? (
            <View className="gap-1 px-4 py-3">
              <View className="flex-row items-center justify-between">
                <Text className="font-t3-medium text-foreground">{gt`Network`}</Text>
                <Text textRole="footnote" className="text-foreground-muted">
                  {`↓ ${formatBytesPerSecond(summary.networkTotals.rxBytesPerSec)} · ↑ ${formatBytesPerSecond(summary.networkTotals.txBytesPerSec)}`}
                </Text>
              </View>
              {network.slice(0, 3).map((iface) => (
                <Text key={iface.iface} textRole="footnote" className="text-foreground-muted">
                  {`${iface.iface}: ↓ ${formatBytes(iface.rxTotalBytes)} · ↑ ${formatBytes(iface.txTotalBytes)}`}
                </Text>
              ))}
            </View>
          ) : null}
          {diskIo ? (
            <View className="flex-row items-center justify-between px-4 py-3">
              <Text className="font-t3-medium text-foreground">{gt`Disk I/O`}</Text>
              <Text textRole="footnote" className="text-foreground-muted">
                {`R ${formatBytesPerSecond(diskIo.readBytesPerSec)} · W ${formatBytesPerSecond(diskIo.writeBytesPerSec)}`}
              </Text>
            </View>
          ) : null}
        </ListSection>
      ) : null}

      {detailed && sortedProcesses.length > 0 ? (
        <ListSection
          title={
            summary.processCount !== null
              ? gt`Processes (${String(summary.processCount)})`
              : gt`Processes`
          }
        >
          <View className="px-4 pt-3 pb-2">
            <SegmentedControl
              role="tab"
              options={[
                { value: "cpu", label: gt`CPU` },
                { value: "memory", label: gt`Memory` },
              ]}
              selected={sortBy}
              onSelect={setSortBy}
            />
          </View>
          {sortedProcesses.map((proc) => (
            <View key={proc.pid} className="flex-row items-center justify-between gap-2 px-4 py-2">
              <View className="min-w-0 flex-1">
                <Text className="font-t3-medium text-foreground" numberOfLines={1}>
                  {proc.name}
                </Text>
                <Text textRole="footnote" className="text-foreground-muted">
                  {`PID ${proc.pid}${proc.user ? ` · ${proc.user}` : ""}`}
                </Text>
              </View>
              <Text textRole="footnote" className="text-foreground-muted">
                {`${proc.cpuPercent.toFixed(1)}% · ${formatBytes(proc.memoryBytes)}`}
              </Text>
            </View>
          ))}
        </ListSection>
      ) : null}
    </View>
  );
}

function Storage({
  environmentId,
  summary,
  refresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly summary: HostStorageSummary | null;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const canAnalyze = useAtomValue(serverEnvironment.analyzeStorage.permissionAtom(environmentId));
  const [mount, setMount] = useState<string | null>(null);
  const disks = summary?.disks ?? [];
  if (canAnalyze && mount !== null && disks.some((disk) => disk.mount === mount)) {
    return (
      <StorageAnalysis
        key={mount}
        environmentId={environmentId}
        mount={mount}
        onBack={() => setMount(null)}
      />
    );
  }
  return (
    <>
      {canAnalyze && disks.length > 0 && (
        <WorktreeSpace key={environmentId} environmentId={environmentId} disks={disks} />
      )}
      <View className="flex-row items-center justify-between gap-2 px-1">
        <Text className="font-t3-medium text-foreground">{gt`Disks`}</Text>
        <Button
          label={gt`Refresh`}
          icon="arrow.clockwise"
          size="compact"
          tone="text"
          onPress={refresh}
        />
      </View>
      {disks.length === 0 ? (
        <Text className="text-foreground-muted">{gt`No volumes reported by this host.`}</Text>
      ) : null}
      {!canAnalyze ? (
        <Text className="text-foreground-muted">{gt`This connection cannot read files.`}</Text>
      ) : null}
      {disks.map((disk) => (
        <ListSection key={disk.mount}>
          <Meter
            label={disk.displayName}
            percent={disk.usedPercent}
            detail={gt`${{ free: formatBytes(disk.freeBytes) }} free of ${{ total: formatBytes(disk.totalBytes) }}`}
          />
          {disk.displayName !== disk.mount ? (
            <Text selectable textRole="footnote" className="px-4 pb-2 text-foreground-muted">
              {disk.mount}
            </Text>
          ) : null}
          {canAnalyze ? (
            <ListRow
              icon="internaldrive"
              label={gt`Analyze storage`}
              onPress={() => setMount(disk.mount)}
            />
          ) : null}
        </ListSection>
      ))}
    </>
  );
}

function WorktreeSpace({
  environmentId,
  disks,
}: {
  environmentId: EnvironmentId;
  disks: HostStorageSummary["disks"];
}) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const canRead = useAtomValue(vcsEnvironment.listWorktrees.permissionAtom(environmentId));
  const [scan] = useState(() =>
    createWorktreeScan(
      appAtomRegistry,
      vcsEnvironment.listWorktrees,
      serverEnvironment.analyzeStorage,
    ),
  );
  const { loading, worktrees, incomplete } = useSyncExternalStore(scan.subscribe, scan.getSnapshot);
  const { segments, total } = worktreeBreakdown(worktrees ?? [], environmentId, threads);
  if (!canRead) return null;
  const toggle = () => (loading ? scan.cancel() : void scan.start(environmentId, projects, disks));
  return (
    <ListSection
      title={gt`Worktree space`}
      problem={
        incomplete ? gt`Partial results. Some repositories or sizes are unavailable.` : undefined
      }
    >
      <ListActionRow
        label={
          loading ? gt`Cancel worktree scan` : worktrees ? gt`Rescan worktrees` : gt`Scan worktrees`
        }
        icon="square.on.square"
        onPress={toggle}
      />
      {worktrees && (
        <View className="gap-2.5 p-4">
          <Text className="font-t3-medium text-foreground">
            {!worktrees.length
              ? gt`No worktrees found.`
              : !segments.some((s) => s.measured)
                ? gt`Sizes unavailable`
                : gt`${{ size: formatBytes(total) }} measured`}
          </Text>
          {total > 0 && (
            <View className="h-2 flex-row overflow-hidden rounded-full">
              {segments.map((s) => (
                <View
                  key={s.tone}
                  style={{ width: `${(s.bytes / total) * 100}%`, backgroundColor: s.color }}
                />
              ))}
            </View>
          )}
          {segments.map((s) => (
            <View key={s.tone} className="flex-row items-center gap-2">
              <View className="size-2.5 rounded-full" style={{ backgroundColor: s.color }} />
              <Text className="flex-1 text-foreground">
                {m(s.label)} · {s.count}
              </Text>
              <Text className="text-foreground-muted">
                {s.measured ? formatBytes(s.bytes) : gt`Unknown`}
              </Text>
            </View>
          ))}
        </View>
      )}
    </ListSection>
  );
}
