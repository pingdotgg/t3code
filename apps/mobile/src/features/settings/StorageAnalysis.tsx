// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  artifactAge,
  artifactFeedback,
  artifactLabels,
  artifactProfiles,
  artifactRows,
  artifactTarget,
  artifactTitle,
  mobileArtifactReview,
} from "@t3tools/client-runtime/buildArtifacts";
import { devCacheReview, devCacheTitle } from "@t3tools/client-runtime/hostDevCaches";
import {
  createStorageManager,
  storageTabs,
  storageTotals,
  storageExplorerLabels as labels,
  storageBreadcrumbs,
  storageProgressText,
  type StorageTab,
  type StorageManager,
} from "@t3tools/client-runtime/storageManager";
import { Button } from "../../components/ui/Button";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { percentOf, type HostStorageSummary } from "@t3tools/client-runtime/host-storage";
import {
  selectEnvironmentQueryData,
  atomCommandFailureMessage,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { isUnknownRequestTag } from "@t3tools/client-runtime/state/server";
import {
  storageOverview,
  compactStorageBubbles,
  worktreeBreakdown,
  cleanupCopy,
  appDataDetails,
  projectStorageDetails,
  storageSize,
  type CleanupPlan,
  type WorktreeScan,
} from "@t3tools/client-runtime/worktreeStorage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostStorageEntry,
  HostStorageManageInput,
} from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Clipboard from "expo-clipboard";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { vcsEnvironment } from "../../state/vcs";
import { pushSettingsPage } from "./settings-navigation";

export function StorageAnalysis({
  children,
  environmentId,
  mount,
  disks,
}: {
  readonly children: ReactNode;
  readonly environmentId: EnvironmentId;
  readonly mount: string;
  readonly disks: HostStorageSummary["disks"];
}) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const [tab, setTab] = useState<StorageTab>("explorer");
  const [manager] = useState(() =>
    createStorageManager(appAtomRegistry, environmentId, mount, serverEnvironment, vcsEnvironment),
  );
  const state = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const { folder, scanning, durationMs, trees, startedAt, completedAt, loading } = state;
  const { summary, measured, reclaimable, partial } = storageTotals(state, environmentId, threads);
  const refresh = () => void manager.analyze(projects, disks, m);
  const [limit, setLimit] = useState(50);
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const canClear = useAtomValue(
    serverEnvironment.clearStorageAnalysis.permissionAtom(environmentId),
  );
  const blocked = busy || state.cleaning || scanning || loading;
  const canScanArtifacts = useAtomValue(
    serverEnvironment.scanBuildArtifacts.permissionAtom(environmentId),
  );
  const permission = serverEnvironment.manageStorage.permissionAtom(environmentId);
  const canManage = useAtomValue(permission);
  const host =
    useEnvironments().presentationById.get(environmentId)?.entry.target.label ?? environmentId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Discard host edit prompts after navigating away from their listing.
  useEffect(() => {
    if (!folder) return;
    const controller = new AbortController();
    active.current = controller;
    return () => controller.abort();
  }, [folder]);
  const path = folder?.path ?? mount;
  const open = (next: string) => {
    setLimit(50);
    void manager.open(next, m);
  };
  const searchDisk = (value: string) => {
    setLimit(50);
    void manager.search(value, m);
  };
  const searchPrompt = () =>
    void Dialog.prompt({
      title: m(labels.search),
      message: mount,
      initialValue: state.search ?? "",
      confirmText: gt`Search`,
      onConfirm: searchDisk,
    });
  const page = (offset: number) => {
    setLimit(50);
    void manager.page(offset, m);
  };
  const manage = (entry: HostStorageEntry, action: HostStorageManageInput["action"]) => {
    const controller = active.current;
    const revision = entry.revision;
    if (!revision || blocked || !canManage || !controller || controller.signal.aborted) return;
    const submit = (destination?: string) => {
      if (controller.signal.aborted || !appAtomRegistry.get(permission)) return;
      if (destination !== undefined && !destination.trim()) {
        Dialog.alert(
          gt`Could not update item`,
          action === "move" ? gt`Enter a destination folder.` : gt`Enter a name.`,
        );
        return;
      }
      setBusy(true);
      const input = {
        mount,
        path: entry.path,
        revision,
        action,
        ...(destination === undefined ? {} : { destination }),
      };
      void runAtomCommand(
        appAtomRegistry,
        serverEnvironment.manageStorage,
        { environmentId, input },
        { reportFailure: false },
      ).then((response) => {
        setBusy(false);
        if (controller.signal.aborted) return;
        if (response._tag === "Failure")
          Dialog.alert(
            gt`Could not update item`,
            isUnknownRequestTag(response.cause)
              ? gt`Update the client and server to compatible versions.`
              : atomCommandFailureMessage(response, m),
          );
        void manager.page(state.offset, m);
      });
    };
    if (action === "trash") {
      void Dialog.confirm({
        title: gt`Move to Trash?`,
        message: gt`Move ${{ path: entry.path }} to Trash on ${{ host }}? Empty the Trash on that host to free disk space.`,
        confirmText: gt`Move to Trash`,
        destructive: true,
        onConfirm: () => submit(),
      });
    } else {
      const rename = action === "rename";
      void Dialog.prompt({
        title: rename ? gt`Rename ${{ name: entry.name }}` : gt`Move ${{ name: entry.name }}`,
        message: rename
          ? gt`Enter a new name for this item on ${{ host }}.`
          : gt`Enter the full path to an existing folder on the same disk on ${{ host }}.`,
        initialValue: rename ? entry.name : path,
        confirmText: rename ? gt`Rename` : gt`Move`,
        onConfirm: submit,
      });
    }
  };
  const time = (ms: number) =>
    new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const status = [
    loading
      ? gt`Loading results…`
      : scanning
        ? state.opening && !state.running
          ? gt`Measuring folders…`
          : startedAt !== null && state.running
            ? gt`Analyzing since ${{ time: time(startedAt) }}`
            : gt`Analyzing…`
        : null,
    state.progress && storageProgressText(state.progress, m),
    completedAt === null ? null : gt`Last scan · ${{ time: time(completedAt) }}`,
    durationMs === null ? null : gt`Scan time · ${{ seconds: (durationMs / 1000).toFixed(2) }} s`,
    partial && completedAt !== null && !folder?.partial ? gt`Partial scan` : null,
    state.builds.result || state.dev.result || trees.worktrees
      ? gt`${{ size: formatBytes(reclaimable) }} reclaimable`
      : null,
    measured === null ? null : gt`AK Code footprint · ${{ size: formatBytes(measured) }}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const action = scanning ? gt`Cancel` : completedAt === null ? gt`Analyze storage` : gt`Rescan`;
  const clear = () =>
    void Dialog.confirm({
      title: gt`Clear saved results?`,
      message: gt`This removes the saved analysis from the host. Your files won’t be changed.`,
      confirmText: gt`Clear results`,
      destructive: true,
      onConfirm: () => {
        if (manager.getSnapshot().completedAt === completedAt) void manager.clear(m);
      },
    });
  return (
    <>
      <ListSection problem={state.error ?? undefined}>
        {children}
        <View className="gap-2.5 px-4 pb-3.5">
          {status ? (
            <Text
              accessibilityLiveRegion="polite"
              textRole="footnote"
              className="text-foreground-muted"
            >
              {status}
            </Text>
          ) : null}
          <View className="flex-row flex-wrap items-center gap-1">
            <Button
              size="compact"
              label={action}
              tone={scanning ? "secondary" : "primary"}
              disabled={busy || state.cleaning || loading}
              onPress={scanning ? manager.cancel : refresh}
            />
            {disks.length > 1 && !scanning && (
              <Button
                size="compact"
                label={m(labels.scanAll)}
                tone="secondary"
                disabled={blocked}
                onPress={() => void manager.analyze(projects, disks, m, true)}
              />
            )}
            {completedAt !== null && canClear && (
              <Button
                size="compact"
                label={gt`Clear results`}
                tone="text"
                disabled={blocked}
                onPress={clear}
              />
            )}
          </View>
        </View>
      </ListSection>
      <SegmentedControl
        role="tab"
        size="compact"
        options={storageTabs.map(({ value, label }) => ({ value, label: m(label) }))}
        selected={tab}
        onSelect={setTab}
      />
      {tab === "footprint" && (
        <StorageFootprint environmentId={environmentId} disks={disks} scan={manager.footprint} />
      )}
      {tab === "clean" && (
        <>
          {summary.safe.length > 0 && (
            <ListSection>
              <BulkCleanup
                environmentId={environmentId}
                plan={summary}
                scan={manager.footprint}
                cleaning={trees.cleaning}
                disabled={scanning}
                onRefresh={refresh}
              />
            </ListSection>
          )}
          {canScanArtifacts && (
            <ArtifactSection
              environmentId={environmentId}
              mount={mount}
              host={host}
              cleaner={manager.artifacts}
            />
          )}
          <DevCacheSection environmentId={environmentId} host={host} cleaner={manager.caches} />
        </>
      )}
      {tab === "explorer" && !folder && !scanning && !loading && !state.error && (
        <Text
          className="px-4 text-foreground-muted"
          textRole="footnote"
        >{gt`Find large folders, build artifacts and unused worktrees.`}</Text>
      )}
      {tab === "explorer" && folder && (
        <ListSection>
          <View className="flex-row flex-wrap items-center gap-2 p-3">
            {storageBreadcrumbs(mount, path).map((crumb) => (
              <Chip
                key={crumb.path}
                selected={crumb.path === path}
                label={crumb.name}
                disabled={blocked}
                onPress={() => open(crumb.path)}
              />
            ))}
            <ControlPill
              icon="doc.on.doc"
              accessibilityLabel={gt`Copy path`}
              onPress={() => void Clipboard.setStringAsync(path)}
            />
            <Text textRole="footnote" className="text-foreground-muted">
              {formatBytes(folder.totalBytes)}
            </Text>
          </View>
          {folder.indexId && (
            <View className="flex-row flex-wrap gap-1 px-3 pb-2">
              <Button
                size="compact"
                label={state.search || m(labels.search)}
                tone="secondary"
                disabled={blocked}
                onPress={searchPrompt}
              />
              <Button
                size="compact"
                label={m(labels.largest)}
                tone={state.search === "" ? "primary" : "secondary"}
                disabled={blocked}
                onPress={() => searchDisk("")}
              />
              {state.search !== undefined && (
                <Button
                  size="compact"
                  label={m(labels.clear)}
                  tone="text"
                  disabled={blocked}
                  onPress={() => open(mount)}
                />
              )}
            </View>
          )}
          {folder.partial && (
            <Text
              textRole="footnote"
              className="px-4 pb-2 text-foreground-muted"
            >{gt`Partial results. Some files could not be measured.`}</Text>
          )}
          {folder.entries.length === 0 ? (
            <Text className="p-4 text-foreground-muted">{gt`No entries found`}</Text>
          ) : null}
          {folder.entries.slice(0, limit).map((entry) => {
            const size =
              folder.partial && entry.bytes === 0 ? gt`Unknown` : formatBytes(entry.bytes);
            const optionsLabel = gt`Manage ${{ name: entry.name }}`;
            return (
              <View key={entry.path} className="flex-row items-center pr-3">
                <View className="flex-1">
                  {entry.directory ? (
                    <ListRow
                      icon="folder"
                      label={state.search === undefined ? entry.name : entry.path}
                      detail={size}
                      disabled={blocked}
                      onPress={() => open(entry.path)}
                    />
                  ) : (
                    <ListActionRow
                      icon="doc.on.doc"
                      label={state.search === undefined ? entry.name : entry.path}
                      detail={size}
                      onPress={() => void Clipboard.setStringAsync(entry.path)}
                    />
                  )}
                  <View className="mx-4 mb-2 h-0.5 overflow-hidden rounded-full bg-subtle-strong">
                    <View
                      className="h-full rounded-full bg-primary"
                      style={{
                        width: `${percentOf(entry.bytes / Math.max(1, folder.totalBytes))}%`,
                      }}
                    />
                  </View>
                </View>
                {canManage && entry.revision && !blocked ? (
                  <Menu
                    accessible
                    accessibilityRole="button"
                    accessibilityLabel={optionsLabel}
                    title={entry.name}
                    actions={[
                      { id: "copy", title: gt`Copy path`, image: "doc.on.doc" },
                      { id: "rename", title: gt`Rename`, image: "pencil" },
                      { id: "move", title: gt`Move`, image: "folder" },
                      {
                        id: "trash",
                        title: gt`Move to Trash`,
                        image: "trash",
                        attributes: { destructive: true },
                      },
                    ]}
                    onPressAction={({ nativeEvent: { event } }) => {
                      if (event === "copy") void Clipboard.setStringAsync(entry.path);
                      if (event === "rename" || event === "move" || event === "trash")
                        manage(entry, event);
                    }}
                  >
                    <ControlPill icon="ellipsis" accessibilityLabel={optionsLabel} />
                  </Menu>
                ) : null}
              </View>
            );
          })}
          {folder.entries.length > limit ? (
            <ListActionRow label={gt`Show more`} onPress={() => setLimit(limit + 50)} />
          ) : null}
          {(state.offset > 0 || folder.nextOffset !== undefined) && (
            <View className="flex-row flex-wrap gap-1 px-3 pb-2">
              <Button
                size="compact"
                label={m(labels.previous)}
                tone="secondary"
                disabled={blocked || !state.offset}
                onPress={() => page(Math.max(0, state.offset - 100))}
              />
              <Button
                size="compact"
                label={m(labels.next)}
                tone="secondary"
                disabled={blocked || folder.nextOffset === undefined}
                onPress={() => page(folder.nextOffset!)}
              />
            </View>
          )}
        </ListSection>
      )}
    </>
  );
}

function StorageFootprint({
  environmentId,
  disks,
  scan,
}: {
  scan: WorktreeScan;
  environmentId: EnvironmentId;
  disks: HostStorageSummary["disks"];
}) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const canRead = useAtomValue(vcsEnvironment.listWorktrees.permissionAtom(environmentId));
  const database = useAtomValue(
    serverEnvironment.databaseStorage({ environmentId, input: {} }),
    selectEnvironmentQueryData,
  );
  const state = useSyncExternalStore(scan.subscribe, scan.getSnapshot);
  const { worktrees: all, appData, cleaning } = state;
  const [mount, setMount] = useState("all");
  const {
    summary,
    items: worktrees,
    runningPaths,
    partial,
    measured: measuredBytes,
  } = storageOverview(state, environmentId, threads, mount === "all" ? undefined : mount);
  const { segments, total } = worktreeBreakdown(worktrees ?? [], runningPaths);
  const bubbles = compactStorageBubbles(worktrees ?? [], runningPaths, m, formatBytes);
  const details = appDataDetails(appData, database?.databaseBytes, formatBytes)
    .map((d) => m(d))
    .join(" · ");
  const refresh = () => void scan.start(projects, disks);
  const size = appData ? formatBytes(appData.totalBytes) : null;
  const measured = measuredBytes !== null ? formatBytes(measuredBytes) : null;
  const navigation = useNavigation();
  const options = [
    { id: "all", title: gt`All drives` },
    ...disks.map((d) => ({ id: d.mount, title: gt`This disk only · ${{ mount: d.mount }}` })),
  ];
  if (!canRead) return null;
  return (
    <>
      <ListSection
        title={gt`AK Code storage footprint`}
        problem={partial ? gt`Partial results. Some folders or sizes are unavailable.` : undefined}
      >
        <View className="gap-1.5 p-4">
          <Text className="font-t3-medium text-foreground">
            {size ? gt`App data · ${{ size }}` : gt`App data`}
          </Text>
          <Text selectable textRole="footnote" className="text-foreground-muted">
            {appData?.path ?? "~/.t3"}
          </Text>
          {details ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {details}
            </Text>
          ) : null}
          <Text
            textRole="footnote"
            className="text-foreground-muted"
          >{gt`Git checkpoints are included in project sizes.`}</Text>
        </View>
        <ListRow
          label={gt`Maintenance`}
          onPress={() => pushSettingsPage(navigation, "SettingsEnvironmentMaintenance")}
        />

        {all && (
          <View className="gap-1 px-4 py-3">
            <Text className="font-t3-medium text-foreground">
              {measured
                ? gt`${{ total: measured }} measured across all drives`
                : gt`Projects on all drives`}
            </Text>
            <Text
              textRole="footnote"
              className="text-foreground-muted"
            >{gt`Projects ${{ size: storageSize(summary.projectCheckoutBytes, formatBytes, m) }} · Worktrees ${{ bytes: storageSize(summary.worktreesBytes, formatBytes, m) }}`}</Text>
          </View>
        )}
        {summary.projects.map((project) => {
          const row = projectStorageDetails(project, formatBytes, m);
          return (
            <View key={project.id} className="gap-1 px-4 py-3">
              <View className="flex-row flex-wrap items-center gap-2">
                <Text className="font-t3-medium text-foreground">{project.name}</Text>
                <Text
                  className="rounded bg-subtle-strong px-1.5 text-foreground-muted"
                  textRole="footnote"
                >
                  {project.mounts.join(" · ")}
                </Text>
              </View>
              <Text textRole="footnote" className="text-foreground-muted">
                {[row.sizes, row.reclaimable].join(" · ")}
              </Text>
            </View>
          );
        })}
        <BulkCleanup
          environmentId={environmentId}
          plan={summary}
          scan={scan}
          cleaning={cleaning}
          onRefresh={refresh}
        />
      </ListSection>
      {all && (
        <ListSection title={gt`Worktree space`}>
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={gt`Worktree graph scope`}
            actions={options}
            onPressAction={({ nativeEvent: { event } }) => setMount(event)}
          >
            <View className="px-4 py-3">
              <Text className="font-t3-medium text-primary">
                {options.find((item) => item.id === mount)?.title ?? gt`All drives`} ⌄
              </Text>
            </View>
          </Menu>
          {worktrees && (
            <View className="gap-2.5 p-4">
              <Text className="font-t3-medium text-foreground">
                {!worktrees.length
                  ? gt`No worktrees found.`
                  : !segments.some((s) => s.measured)
                    ? gt`Sizes unavailable`
                    : gt`${{ size: formatBytes(total) }} measured`}
              </Text>
              {bubbles.length > 0 && (
                <View className="flex-row flex-wrap items-center justify-center gap-2">
                  {bubbles.map((bubble) => (
                    <Pressable
                      key={bubble.id}
                      accessibilityRole="button"
                      accessibilityLabel={bubble.title}
                      onPress={() => Dialog.alert(bubble.title, bubble.paths)}
                      className="items-center justify-center rounded-full border-2 p-1"
                      style={{
                        width: bubble.diameter,
                        height: bubble.diameter,
                        borderColor: bubble.color,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        adjustsFontSizeToFit
                        className="text-xs text-foreground"
                      >
                        {bubble.size}
                      </Text>
                    </Pressable>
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
      )}
    </>
  );
}

export function BulkCleanup({
  environmentId,
  scan,
  plan,
  cleaning,
  onRefresh,
  manager = false,
  disabled = false,
}: {
  environmentId: EnvironmentId;
  scan: WorktreeScan;
  plan: CleanupPlan;
  cleaning: number | null;
  onRefresh: () => void;
  manager?: boolean;
  disabled?: boolean;
}) {
  const m = useMessages();
  const allowed = useAtomValue(vcsEnvironment.cleanupWorktree.permissionAtom(environmentId));
  const gt = useGT();
  if (!allowed || !plan.safe.length) return null;
  const copy = cleanupCopy(plan.safe, formatBytes);
  const remove = async () => {
    const failed = await scan.clean(plan);
    if (!failed) return;
    if (failed.length) Dialog.alert(gt`Some worktrees could not be removed`, failed.join("\n"));
    onRefresh();
  };
  return (
    <ListActionRow
      label={
        cleaning !== null
          ? gt`Cleaning ${{ cleaning }} of ${{ count: plan.safe.length }}`
          : manager
            ? gt`Clean all safe`
            : m(copy.label)
      }
      icon="trash"
      disabled={disabled || cleaning !== null}
      onPress={() =>
        void Dialog.confirm({
          title: gt`Clean safe worktrees?`,
          message: m(copy.message) + "\n\n" + copy.paths,
          confirmText: gt`Remove worktrees`,
          destructive: true,
          onConfirm: () => void remove(),
        })
      }
    />
  );
}

function ArtifactSection({
  environmentId,
  mount,
  host,
  cleaner,
}: {
  cleaner: StorageManager["artifacts"];
  environmentId: EnvironmentId;
  mount: string;
  host: string;
}) {
  const m = useMessages();
  const canClean = useAtomValue(
    serverEnvironment.cleanBuildArtifacts.permissionAtom(environmentId),
  );

  const state = useSyncExternalStore(cleaner.subscribe, cleaner.getSnapshot);
  const { scanning, cleaning, result, selected } = state;
  const busy = scanning || cleaning;
  const [permanentSelection, setPermanentSelection] = useState<ReadonlySet<string> | null>(null);
  const permanent = permanentSelection === selected;
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(20);
  const rows = artifactRows(result?.entries ?? [], "size");
  const review = mobileArtifactReview(state, host, permanent, m);
  const gt = useGT();
  const confirm = async (quick = false) => {
    if (quick) cleaner.select(rows.map((entry) => entry.path));
    const current = cleaner.getSnapshot();
    const permanent = current.selected === permanentSelection && !quick;
    const copy = mobileArtifactReview(current, host, permanent, m);
    const submit = async () => {
      setPermanentSelection(null);
      const response = await cleaner.clean(current.selected, permanent ? "permanent" : "trash", m);
      if (!response) return;
      const { title, problem } = artifactFeedback(response, permanent, m, formatBytes);
      Dialog.alert(title, problem ?? "");
    };
    await Dialog.confirm({
      title: copy.title,
      message: copy.message,
      confirmText: copy.title,
      destructive: true,
      onConfirm: () => void submit(),
    });
  };
  return (
    <ListSection title={m(artifactTitle)} problem={review.problem}>
      <ListActionRow
        label={expanded ? gt`Hide details` : gt`Review`}
        {...(review.summary ? { detail: review.summary } : {})}
        icon={expanded ? "chevron.up" : "chevron.down"}
        onPress={() => setExpanded(!expanded)}
      />
      {canClean && rows.length > 0 && (
        <ListActionRow
          label={gt`Clean build artifacts`}
          icon="trash"
          disabled={busy}
          onPress={() => void confirm(true)}
        />
      )}

      {expanded && (
        <>
          <View className="flex-row flex-wrap gap-2 p-3">
            {artifactProfiles.map((profile) => (
              <Chip
                key={profile}
                label={m(artifactLabels[profile])}
                selected={state.profiles.includes(profile)}
                disabled={busy}
                onPress={() => cleaner.toggleProfile(profile)}
              />
            ))}
          </View>
          <View className="flex-row flex-wrap gap-2 px-3 pb-2">
            <Chip
              label={gt`Registered projects`}
              selected={!state.disk}
              disabled={busy}
              onPress={() => cleaner.setDisk(false)}
            />
            <Chip
              label={gt`Selected disk`}
              selected={state.disk}
              disabled={busy}
              onPress={() => cleaner.setDisk(true)}
            />
          </View>
          {state.disk && <Text className="px-4 text-foreground-muted">{mount}</Text>}

          {result && !rows.length && (
            <Text className="p-4 text-foreground-muted">{gt`No matching caches found.`}</Text>
          )}
          {rows.slice(0, limit).map((entry) => (
            <ListRow
              key={entry.path}
              label={entry.projectName + " · " + artifactTarget(entry)}
              description={entry.projectPath}
              detail={
                formatBytes(entry.sizeBytes) + " · " + artifactAge(entry, state.measuredAt, m)
              }
              selected={selected.has(entry.path)}
              disabled={busy || !canClean}
              onPress={() => cleaner.toggle(entry.path)}
            />
          ))}
          {rows.length > limit && (
            <ListActionRow label={gt`Show more`} onPress={() => setLimit(limit + 20)} />
          )}
          {canClean && selected.size > 0 && (
            <>
              <View className="flex-row flex-wrap gap-2 p-3">
                <Chip
                  label={gt`Move to Trash`}
                  selected={!permanent}
                  disabled={busy}
                  onPress={() => setPermanentSelection(null)}
                />
                <Chip
                  label={gt`Delete permanently`}
                  selected={permanent}
                  disabled={busy}
                  onPress={() => setPermanentSelection(selected)}
                />
              </View>
              <ListActionRow
                label={review.label}
                tone="danger"
                disabled={busy}
                loading={cleaning}
                onPress={() => void confirm()}
              />
            </>
          )}
        </>
      )}
    </ListSection>
  );
}

function DevCacheSection({
  environmentId,
  host,
  cleaner,
}: {
  cleaner: StorageManager["caches"];
  environmentId: EnvironmentId;
  host: string;
}) {
  const m = useMessages();
  const gt = useGT();
  const canScan = useAtomValue(serverEnvironment.scanHostDevCaches.permissionAtom(environmentId));
  const canClean = useAtomValue(serverEnvironment.cleanHostDevCaches.permissionAtom(environmentId));

  const state = useSyncExternalStore(cleaner.subscribe, cleaner.getSnapshot);
  const { selected, scanning, cleaning, result } = state;
  const busy = scanning || cleaning;
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [limits, setLimits] = useState<Record<string, number>>({});
  const toggleGroup = (key: string) => setOpen((current) => ({ ...current, [key]: !current[key] }));
  const [permanentSelection, setPermanentSelection] = useState<ReadonlySet<string> | null>(null);
  const permanent = permanentSelection === selected;
  const review = devCacheReview(state, host, permanent, m);

  const confirm = async (quick = false) => {
    if (quick) cleaner.selectSafe();
    const current = cleaner.getSnapshot();
    const permanent = current.selected === permanentSelection && !quick;
    const copy = devCacheReview(current, host, permanent, m);
    const submit = async () => {
      setPermanentSelection(null);
      await cleaner.clean(current.selected, permanent, m);
    };
    await Dialog.confirm({
      title: copy.title,
      message: copy.message,
      confirmText: copy.label,
      destructive: true,
      onConfirm: () => void submit(),
    });
  };
  if (!canScan) return null;
  return (
    <ListSection title={m(devCacheTitle)} problem={review.problem ?? undefined}>
      <ListActionRow
        label={expanded ? gt`Hide details` : gt`Review`}
        {...((result ? review.summary : undefined) ? { detail: review.summary } : {})}
        icon={expanded ? "chevron.up" : "chevron.down"}
        onPress={() => setExpanded(!expanded)}
      />
      {!expanded &&
        !selected.size &&
        canClean &&
        review.rows.some((e) => e.safety === "regenerable") && (
          <ListActionRow
            label={gt`Clean safe caches`}
            icon="trash"
            disabled={busy}
            onPress={() => void confirm(true)}
          />
        )}
      {state.feedback && <Text className="p-3 text-foreground-muted">{state.feedback}</Text>}
      {expanded && (
        <>
          {result && !review.rows.length && (
            <Text className="p-3 text-foreground-muted">{gt`No matching caches found.`}</Text>
          )}
          {canClean &&
            (selected.size > 0 || review.rows.some((e) => e.safety === "regenerable")) && (
              <View className="flex-row flex-wrap gap-2 p-3">
                {selected.size === 0 ? (
                  <Chip
                    label={gt`Select safe`}
                    selected={false}
                    disabled={busy}
                    onPress={() => cleaner.selectSafe()}
                  />
                ) : (
                  <Chip
                    label={gt`Clear selection`}
                    selected={false}
                    disabled={busy}
                    onPress={() => cleaner.clear()}
                  />
                )}
              </View>
            )}
          {review.groups.map((group) => (
            <View key={group.category}>
              <ListActionRow
                label={group.label}
                description={group.count}
                detail={group.size}
                icon={open[group.category] ? "chevron.down" : "chevron.right"}
                onPress={() => toggleGroup(group.category)}
              />
              {open[group.category] && (
                <View className="ps-3">
                  {canClean && group.canSelectSafe && (
                    <ListActionRow
                      label={gt`Select safe`}
                      icon="checkmark.circle"
                      disabled={busy || selected.size >= 500}
                      onPress={() => cleaner.selectSafe(group.category)}
                    />
                  )}
                  {group.branches.map((branch) => {
                    const multiple = branch.entries.length > 1;
                    const key = group.category + branch.key;
                    const limit = limits[key] ?? 20;
                    return (
                      <View key={key}>
                        {multiple && (
                          <ListActionRow
                            label={branch.label}
                            description={[branch.count, branch.status].join(" · ")}
                            detail={branch.size}
                            icon={open[key] ? "chevron.down" : "chevron.right"}
                            onPress={() => toggleGroup(key)}
                          />
                        )}
                        {(!multiple || open[key]) && (
                          <View className={multiple ? "ps-3" : undefined}>
                            {multiple && (
                              <Text className="p-3 text-foreground-muted">{branch.warning}</Text>
                            )}
                            {branch.entries
                              .slice(0, limit)
                              .map(({ entry, name, size, date, info }) => (
                                <ListRow
                                  key={entry.id}
                                  label={name}
                                  description={[
                                    !multiple && branch.status,
                                    !multiple && branch.warning,
                                    date,
                                    (selected.has(entry.id) || !canClean) && info,
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")}
                                  detail={size}
                                  selected={selected.has(entry.id)}
                                  disabled={busy || !canClean}
                                  onPress={() => cleaner.toggle(entry.id)}
                                />
                              ))}
                            {branch.entries.length > limit && (
                              <ListActionRow
                                label={gt`Show more`}
                                onPress={() => setLimits({ ...limits, [key]: limit + 20 })}
                              />
                            )}
                          </View>
                        )}
                      </View>
                    );
                  })}
                </View>
              )}
            </View>
          ))}
          {canClean && selected.size > 0 && (
            <>
              {review.files && (
                <View className="flex-row flex-wrap gap-2 p-3">
                  <Chip
                    label={gt`Move files to Trash`}
                    selected={!permanent}
                    disabled={busy}
                    onPress={() => setPermanentSelection(null)}
                  />
                  <Chip
                    label={gt`Delete files permanently`}
                    selected={permanent}
                    disabled={busy}
                    onPress={() => setPermanentSelection(selected)}
                  />
                </View>
              )}
              <ListActionRow
                label={cleaning ? gt`Cleaning…` : review.label}
                tone="danger"
                disabled={busy}
                onPress={() => void confirm()}
              />
            </>
          )}
        </>
      )}
    </ListSection>
  );
}
