import { useAtomValue } from "@effect/atom-react";
import {
  summarizeHostResources,
  type HostStorageSummary,
} from "@t3tools/client-runtime/host-storage";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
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
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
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
            <HostResources key={host[0]} environmentId={host[0]} storage={tab === "storage"} />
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
}: {
  readonly environmentId: EnvironmentId;
  readonly storage?: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const atom = storage
    ? serverEnvironment.hostResources({ environmentId, input: {} })
    : serverEnvironment.liveHostResources({ environmentId, input: { includeGpu: true } });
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
  if (!storage) return <Overview snapshot={snapshot} />;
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

function Overview({ snapshot }: { readonly snapshot: HostResourcesSnapshot }) {
  const m = useMessages();
  const { cpuPercent, memory, gpus, storage } = summarizeHostResources(snapshot);
  return (
    <GroupedSection title={m(msg("System"))}>
      <Meter
        label="CPU"
        percent={cpuPercent}
        detail={[snapshot.cpuModel, m(msg`Logical CPUs ${{ count: snapshot.cpuCount }}`)]
          .filter(Boolean)
          .join(" · ")}
      />
      <Meter
        label={m(msg("Memory"))}
        percent={memory.usedPercent}
        detail={`${formatBytes(memory.usedBytes)} / ${formatBytes(memory.totalBytes)}`}
      />
      {gpus.length === 0 ? (
        <Meter label="GPU" percent={null} />
      ) : (
        gpus.map((gpu) => (
          <Meter
            key={gpu.key}
            label={m(msg`GPU · ${{ name: gpu.name }}`)}
            percent={gpu.usedPercent}
            detail={
              gpu.usedMemoryBytes !== null && gpu.totalMemoryBytes !== null
                ? `${formatBytes(gpu.usedMemoryBytes)} / ${formatBytes(gpu.totalMemoryBytes)}`
                : undefined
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
