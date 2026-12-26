import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  summarizeHostResources,
  type HostStorageSummary,
} from "@t3tools/client-runtime/host-storage";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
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
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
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
            <HostResources
              key={host.environmentId}
              environmentId={host.environmentId}
              storage={tab === "storage"}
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
}: {
  readonly environmentId: EnvironmentId;
  readonly storage?: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const resources = useEnvironmentQuery(
    !canRead
      ? null
      : storage
        ? serverEnvironment.hostResources({ environmentId, input: {} })
        : focused && foreground
          ? serverEnvironment.liveHostResources({ environmentId, input: { includeGpu: true } })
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
  if (!storage) return <Overview snapshot={resources.data} />;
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

function Overview({ snapshot }: { readonly snapshot: HostResourcesSnapshot }) {
  const gt = useGT();
  const m = useMessages();
  const { cpuPercent, memory, gpus, storage } = summarizeHostResources(snapshot);
  return (
    <ListSection title={gt`System`}>
      <Meter
        label="CPU"
        percent={cpuPercent}
        detail={[snapshot.cpuModel, gt`Logical CPUs ${{ count: snapshot.cpuCount }}`]
          .filter(Boolean)
          .join(" · ")}
      />
      <Meter
        label={gt`Memory`}
        percent={memory.usedPercent}
        detail={`${formatBytes(memory.usedBytes)} / ${formatBytes(memory.totalBytes)}`}
      />
      {gpus.length === 0 ? (
        <Meter label="GPU" percent={null} />
      ) : (
        gpus.map((gpu) => (
          <Meter
            key={gpu.key}
            label={gt`GPU · ${{ name: gpu.name }}`}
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
