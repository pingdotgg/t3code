// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { createWorktreeScan, worktreeBreakdown } from "@t3tools/client-runtime/worktreeStorage";
import { vcsEnvironment } from "../../state/vcs.ts";
import { useAtomValue } from "@effect/atom-react";
import {
  formatBytesPerSecond,
  summarizeHostResources,
  type HostStorageSummary,
} from "@t3tools/client-runtime/host-storage";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import {
  DEFAULT_SYSTEM_MONITOR_REFRESH_SECONDS,
  SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS,
  type SystemMonitorRefreshSeconds,
} from "@t3tools/contracts/settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { formatQueryError } from "../../state/forge.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import {
  environmentProjects,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ThreadProgressCard } from "../thread/ThreadProgressCard.tsx";
import { StorageAnalysis } from "./StorageAnalysis.tsx";
import { Note, TextBlock } from "./controls.tsx";

export function SystemMonitorScreen() {
  const m = useMessages();
  const theme = useTheme();
  const params = useRoute().params as DetailRoutes["SystemMonitor"];
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const hosts = [...presentations].filter(([, host]) => host.connection.phase === "connected");
  const [selected, setSelected] = useState<EnvironmentId | null | undefined>(params.environmentId);
  const [tab, setTab] = useState<"overview" | "storage">("overview");
  const host =
    selected === undefined && hosts.length === 1 ? hosts[0] : hosts.find(([id]) => id === selected);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("System")) }} />
      <ScrollPage lazy gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        <GroupedSection
          key="host"
          title={host ? m(msg("Environment")) : m(msg("Select an environment"))}
        >
          {hosts.length === 0 ? (
            <TextBlock lines={[m(msg("No connected environments"))]} />
          ) : host && hosts.length === 1 ? (
            <GroupedRow icon="desktopcomputer" title={host[1].entry.target.label} />
          ) : (
            (host ? [host] : hosts).map(([id, item]) => (
              <GroupedRow
                key={id}
                icon="desktopcomputer"
                title={item.entry.target.label}
                chevron
                onPress={() => setSelected(host ? null : id)}
              />
            ))
          )}
        </GroupedSection>
        {host ? (
          <>
            <SegmentedControl
              key="tab"
              options={[
                { value: "overview", label: m(msg("Overview")) },
                { value: "storage", label: m(msg("Storage")) },
              ]}
              selected={tab}
              onSelect={setTab}
            />
            {tab === "overview" && <ThreadProgressCard environmentId={host[0]} />}
            <HostResources
              key={host[0]}
              environmentId={host[0]}
              storage={tab === "storage"}
              detailed
            />
          </>
        ) : null}
      </ScrollPage>
    </View>
  );
}

export function ThreadDetailsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const threadRef = useRoute().params as DetailRoutes["ThreadDetails"];
  const { environmentId } = threadRef;
  const thread = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const project = useAtomValue(projectAtomOrNone(environmentId, thread?.projectId));
  const label = useAtomValue(
    environmentPresentations.presentationsAtom,
    (hosts) => hosts.get(environmentId)?.entry.target.label,
  );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Thread details")) }} />
      <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {thread ? (
          <GroupedSection>
            <TextBlock
              title={thread.title}
              lines={[
                [label, project?.title, thread.branch].filter(Boolean).join("  ·  "),
                thread.worktreePath ?? project?.workspaceRoot,
              ]}
            />
          </GroupedSection>
        ) : null}
        <HostResources environmentId={environmentId} />
        <GroupedSection>
          <GroupedRow
            icon="chart.bar.xaxis"
            title={m(msg("System monitor"))}
            subtitle={m(msg("Overview and storage"))}
            chevron
            onPress={() => navigation.push("SystemMonitor", { environmentId })}
          />
        </GroupedSection>
      </ScrollPage>
    </View>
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
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const refreshSeconds = useAtomValue(
    environmentPresentations.presentationsAtom,
    (hosts) =>
      hosts.get(environmentId)?.serverConfig?.settings.systemMonitorRefreshSeconds ??
      DEFAULT_SYSTEM_MONITOR_REFRESH_SECONDS,
  );
  const atom = storage
    ? serverEnvironment.hostResources({ environmentId, input: {} })
    : detailed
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
        });
  const result = useOptionalAtomValue(
    canRead && (storage || (focused && foreground)) ? atom : null,
  );
  const refresh = () => appAtomRegistry.refresh(atom);
  const snapshot = result && AsyncResult.getOrElse(result, () => null);
  if (!canRead) return <Note>{m(msg("Host resources are unavailable."))}</Note>;
  if (!snapshot)
    return result?._tag === "Failure" ? (
      <GroupedSection problem={formatQueryError(result.cause, m)}>
        <GroupedRow title={m(msg("Try again"))} icon="arrow.clockwise" onPress={refresh} />
      </GroupedSection>
    ) : (
      <Note>{m(msg("Loading host resources…"))}</Note>
    );
  if (!storage) {
    return (
      <Overview
        environmentId={environmentId}
        snapshot={snapshot}
        refreshSeconds={refreshSeconds}
        detailed={detailed}
      />
    );
  }
  return (
    <View layout={{ gap: 16 }}>
      <Storage
        environmentId={environmentId}
        summary={summarizeHostResources(snapshot).storage}
        refresh={refresh}
      />
      <GroupedSection>
        <GroupedRow
          icon="square.on.square"
          title={m(msg("Manage worktrees"))}
          subtitle={m(msg("Review branches and remove unused checkouts"))}
          chevron
          onPress={() =>
            navigation.push("ManageWorktrees", { targets: [{ environmentId, projectId: null }] })
          }
        />
      </GroupedSection>
    </View>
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
  const m = useMessages();
  const theme = useTheme();
  return (
    <View layout={{ gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text fontSize={16} color={theme.foreground} numberOfLines={0} layout={{ flex: 1 }}>
          {label}
        </Text>
        <Text fontSize={15} color={theme.secondary}>
          {percent === null ? m(msg("Unavailable")) : `${percent}%`}
        </Text>
      </View>
      {percent !== null ? (
        <View layout={{ height: 6 }} style={{ background: theme.subtleStrong, cornerRadius: 3 }}>
          <View
            layout={{ height: 6, width: `${percent}%` }}
            style={{ background: theme.primary, cornerRadius: 3 }}
          />
        </View>
      ) : null}
      {detail ? (
        <Text fontSize={14} numberOfLines={0} color={theme.secondary}>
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
  const { cpuPercent, memory, swap, gpus, storage, diskIo, network, topProcesses } = summary;
  const cpuDetail = [
    snapshot.cpuModel,
    summary.cpuFrequencyLabel,
    summary.cpuTemperatureC !== null ? `${Math.round(summary.cpuTemperatureC)}°C` : null,
    summary.loadAverage
      ? m(msg`Load ${{ values: summary.loadAverage.map((n) => n.toFixed(2)).join(" · ") }}`)
      : null,
    m(msg`Logical CPUs ${{ count: snapshot.cpuCount }}`),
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
    <View layout={{ gap: 16 }}>
      {detailed && canUpdateSettings ? (
        <GroupedSection title={m(msg("Live refresh interval"))}>
          <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
            <SegmentedControl
              options={SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS.map((sec) => ({
                value: String(sec),
                label: `${sec}s`,
              }))}
              selected={String(refreshSeconds)}
              onSelect={handleSelectRefresh}
            />
          </View>
        </GroupedSection>
      ) : null}
      <GroupedSection
        title={detailed ? m(msg`System · Live (${String(refreshSeconds)}s)`) : m(msg("System"))}
      >
        <Meter label="CPU" percent={cpuPercent} detail={cpuDetail} />
        <Meter
          label={m(msg("Memory"))}
          percent={memory.usedPercent}
          detail={[
            `${formatBytes(memory.usedBytes)} / ${formatBytes(memory.totalBytes)}`,
            memory.cachedBytes !== null
              ? m(msg`Cached ${{ value: formatBytes(memory.cachedBytes) }}`)
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        />
        {swap ? (
          <Meter
            label={m(msg("Swap"))}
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
              label={m(msg`GPU · ${{ name: gpu.name }}`)}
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
                  gpu.fanSpeedPercent != null ? m(msg`Fan ${String(gpu.fanSpeedPercent)}%`) : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || undefined
              }
            />
          ))
        )}
        <Meter
          label={m(msg("Disk"))}
          percent={storage?.primary.usedPercent ?? null}
          detail={
            storage
              ? m(
                  msg`${{ free: formatBytes(storage.primary.freeBytes) }} free of ${{ total: formatBytes(storage.primary.totalBytes) }}`,
                )
              : undefined
          }
        />
        {snapshot.uptimeSeconds !== undefined ? (
          <TextBlock
            lines={[
              m(
                msg`Uptime ${{ time: formatWholeSecondsDuration(snapshot.uptimeSeconds * 1000, m) }}`,
              ),
            ]}
          />
        ) : null}
      </GroupedSection>

      {detailed && (network.length > 0 || diskIo !== null) ? (
        <GroupedSection title={m(msg("Network & Disk I/O"))}>
          {network.length > 0 ? (
            <GroupedRow
              title={m(msg("Network"))}
              detail={`↓ ${formatBytesPerSecond(summary.networkTotals.rxBytesPerSec)} · ↑ ${formatBytesPerSecond(summary.networkTotals.txBytesPerSec)}`}
              subtitle={network
                .slice(0, 2)
                .map(
                  (iface) =>
                    `${iface.iface}: ↓ ${formatBytes(iface.rxTotalBytes)} · ↑ ${formatBytes(iface.txTotalBytes)}`,
                )
                .join("\n")}
              subtitleLines={2}
            />
          ) : null}
          {diskIo ? (
            <GroupedRow
              title={m(msg("Disk I/O"))}
              detail={`R ${formatBytesPerSecond(diskIo.readBytesPerSec)} · W ${formatBytesPerSecond(diskIo.writeBytesPerSec)}`}
            />
          ) : null}
        </GroupedSection>
      ) : null}

      {detailed && sortedProcesses.length > 0 ? (
        <GroupedSection
          title={
            summary.processCount !== null
              ? m(msg`Processes (${String(summary.processCount)})`)
              : m(msg("Processes"))
          }
        >
          <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 8 }}>
            <SegmentedControl
              options={[
                { value: "cpu", label: m(msg("CPU")) },
                { value: "memory", label: m(msg("Memory")) },
              ]}
              selected={sortBy}
              onSelect={setSortBy}
            />
          </View>
          {sortedProcesses.map((proc) => (
            <GroupedRow
              key={proc.pid}
              title={proc.name}
              subtitle={`PID ${proc.pid}${proc.user ? ` · ${proc.user}` : ""}`}
              detail={`${proc.cpuPercent.toFixed(1)}% · ${formatBytes(proc.memoryBytes)}`}
            />
          ))}
        </GroupedSection>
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
  const m = useMessages();
  const theme = useTheme();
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
    <View layout={{ gap: 16 }}>
      {canAnalyze && disks.length > 0 && (
        <WorktreeSpace key={environmentId} environmentId={environmentId} disks={disks} />
      )}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text fontSize={16} color={theme.foreground}>
          {m(msg("Disks"))}
        </Text>
        <Button
          label={m(msg("Refresh"))}
          icon="arrow.clockwise"
          compact
          tone="text"
          onPress={refresh}
        />
      </View>
      {disks.length === 0 ? <Note>{m(msg("No volumes reported by this host."))}</Note> : null}
      {!canAnalyze ? <Note>{m(msg("This connection cannot read files."))}</Note> : null}
      {disks.map((disk) => (
        <GroupedSection key={disk.mount}>
          <Meter
            label={disk.displayName}
            percent={disk.usedPercent}
            detail={m(
              msg`${{ free: formatBytes(disk.freeBytes) }} free of ${{ total: formatBytes(disk.totalBytes) }}`,
            )}
          />
          {disk.displayName !== disk.mount ? <TextBlock lines={[disk.mount]} /> : null}
          {canAnalyze ? (
            <GroupedRow
              icon="internaldrive"
              title={m(msg("Analyze storage"))}
              chevron
              onPress={() => setMount(disk.mount)}
            />
          ) : null}
        </GroupedSection>
      ))}
    </View>
  );
}

function WorktreeSpace({
  environmentId,
  disks,
}: {
  environmentId: EnvironmentId;
  disks: HostStorageSummary["disks"];
}) {
  const m = useMessages();
  const theme = useTheme();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const threads = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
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
    <GroupedSection
      title={m(msg("Worktree space"))}
      problem={
        incomplete
          ? m(msg("Partial results. Some repositories or sizes are unavailable."))
          : undefined
      }
    >
      <GroupedRow
        title={
          loading
            ? m(msg("Cancel worktree scan"))
            : worktrees
              ? m(msg("Rescan worktrees"))
              : m(msg("Scan worktrees"))
        }
        icon="square.on.square"
        onPress={toggle}
      />
      {worktrees && (
        <View layout={{ padding: 16, gap: 10 }}>
          <Text fontSize={16} color={theme.foreground}>
            {!worktrees.length
              ? m(msg("No worktrees found."))
              : !segments.some((s) => s.measured)
                ? m(msg("Sizes unavailable"))
                : m(msg`${{ size: formatBytes(total) }} measured`)}
          </Text>
          {total > 0 && (
            <View layout={{ height: 8, flexDirection: "row" }}>
              {segments.map((s) => (
                <View
                  key={s.tone}
                  layout={{ width: `${(s.bytes / total) * 100}%`, height: 8 }}
                  style={{ background: s.color }}
                />
              ))}
            </View>
          )}
          {segments.map((s) => (
            <View key={s.tone} layout={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <View
                layout={{ width: 9, height: 9 }}
                style={{ background: s.color, cornerRadius: 5 }}
              />
              <Text layout={{ flex: 1 }} fontSize={14} color={theme.foreground}>
                {`${m(s.label)} · ${s.count}`}
              </Text>
              <Text fontSize={14} color={theme.secondary}>
                {s.measured ? formatBytes(s.bytes) : m(msg("Unknown"))}
              </Text>
            </View>
          ))}
        </View>
      )}
    </GroupedSection>
  );
}
