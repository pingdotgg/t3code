// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { useAtomValue } from "@effect/atom-react";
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
import { Button } from "../../ui/Button.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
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
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openTabDetail } from "../../navigation/rootNavigation.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { ButtonChip } from "../../ui/MenuChips.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert, copyText, prompt } from "../../ui/uikit.ts";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import { TextBlock } from "./controls.tsx";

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
  const m = useMessages();
  const theme = useTheme();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const threads = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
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
    useAtomValue(
      environmentPresentations.presentationsAtom,
      (hosts) => hosts.get(environmentId)?.entry.target.label,
    ) ?? environmentId;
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
  const searchPrompt = async () => {
    const value = await prompt({
      title: m(labels.search),
      message: mount,
      initialValue: state.search ?? "",
      confirmText: m(msg("Search")),
    });
    if (value !== undefined) searchDisk(value);
  };
  const page = (offset: number) => {
    setLimit(50);
    void manager.page(offset, m);
  };
  const manage = async (entry: HostStorageEntry, action: HostStorageManageInput["action"]) => {
    const controller = active.current;
    const revision = entry.revision;
    if (!revision || blocked || !canManage || !controller || controller.signal.aborted) return;
    let destination: string | undefined;
    if (action === "trash") {
      const confirmed = await confirmAlert({
        title: m(msg("Move to Trash?")),
        message: m(
          msg`Move ${{ path: entry.path }} to Trash on ${{ host }}? Empty the Trash on that host to free disk space.`,
        ),
        confirmTitle: m(msg("Move to Trash")),
        destructive: true,
      });
      if (!confirmed) return;
    } else {
      const rename = action === "rename";
      destination = await prompt({
        title: rename
          ? m(msg`Rename ${{ name: entry.name }}`)
          : m(msg`Move ${{ name: entry.name }}`),
        message: rename
          ? m(msg`Enter a new name for this item on ${{ host }}.`)
          : m(msg`Enter the full path to an existing folder on the same disk on ${{ host }}.`),
        initialValue: rename ? entry.name : path,
        confirmText: rename ? m(msg("Rename")) : m(msg("Move")),
      });
      if (destination === undefined) return;
      if (!destination.trim()) {
        alert(
          m(msg("Could not update item")),
          rename ? m(msg("Enter a name.")) : m(msg("Enter a destination folder.")),
        );
        return;
      }
    }
    if (controller.signal.aborted || !appAtomRegistry.get(permission)) return;
    setBusy(true);
    const input = {
      mount,
      path: entry.path,
      revision,
      action,
      ...(destination === undefined ? {} : { destination }),
    };
    const response = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.manageStorage,
      { environmentId, input },
      { reportFailure: false },
    );
    setBusy(false);
    if (controller.signal.aborted) return;
    if (response._tag === "Failure")
      alert(
        m(msg("Could not update item")),
        isUnknownRequestTag(response.cause)
          ? m(msg("Update the client and server to compatible versions."))
          : atomCommandFailureMessage(response, m),
      );
    void manager.page(state.offset, m);
  };
  const time = (ms: number) =>
    new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const status = [
    loading
      ? m(msg("Loading results…"))
      : scanning
        ? state.opening && !state.running
          ? m(msg("Measuring folders…"))
          : startedAt !== null && state.running
            ? m(msg`Analyzing since ${{ time: time(startedAt) }}`)
            : m(msg("Analyzing…"))
        : null,
    state.progress && storageProgressText(state.progress, m),
    completedAt === null ? null : m(msg`Last scan · ${{ time: time(completedAt) }}`),
    durationMs === null
      ? null
      : m(msg`Scan time · ${{ seconds: (durationMs / 1000).toFixed(2) }} s`),
    partial && completedAt !== null && !folder?.partial ? m(msg("Partial scan")) : null,
    state.builds.result || state.dev.result || trees.worktrees
      ? m(msg`${{ size: formatBytes(reclaimable) }} reclaimable`)
      : null,
    measured === null ? null : m(msg`AK Code footprint · ${{ size: formatBytes(measured) }}`),
  ]
    .filter(Boolean)
    .join(" · ");
  const action = scanning
    ? m(msg("Cancel"))
    : completedAt === null
      ? m(msg("Analyze storage"))
      : m(msg("Rescan"));
  const clear = async () => {
    const confirmed = await confirmAlert({
      title: m(msg("Clear saved results?")),
      message: m(
        msg("This removes the saved analysis from the host. Your files won’t be changed."),
      ),
      confirmTitle: m(msg("Clear results")),
      destructive: true,
    });
    if (confirmed && manager.getSnapshot().completedAt === completedAt) await manager.clear(m);
  };
  return (
    <View layout={{ gap: 16 }}>
      <GroupedSection problem={state.error ?? undefined}>
        {children}
        <View layout={{ gap: 10, paddingLeft: 16, paddingRight: 16, paddingBottom: 14 }}>
          {status ? (
            <Text fontSize={14} numberOfLines={0} color={theme.secondary}>
              {status}
            </Text>
          ) : null}
          <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
            <Button
              compact
              label={action}
              tone={scanning ? "secondary" : "primary"}
              disabled={busy || state.cleaning || loading}
              onPress={scanning ? manager.cancel : refresh}
            />
            {disks.length > 1 && !scanning && (
              <Button
                compact
                label={m(labels.scanAll)}
                tone="secondary"
                disabled={blocked}
                onPress={() => void manager.analyze(projects, disks, m, true)}
              />
            )}
            {completedAt !== null && canClear && (
              <Button
                compact
                label={m(msg("Clear results"))}
                tone="text"
                disabled={blocked}
                onPress={() => void clear()}
              />
            )}
          </View>
        </View>
      </GroupedSection>
      <SegmentedControl
        compact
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
            <GroupedSection>
              <BulkCleanup
                environmentId={environmentId}
                plan={summary}
                scan={manager.footprint}
                cleaning={trees.cleaning}
                disabled={scanning}
                onRefresh={refresh}
              />
            </GroupedSection>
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
          fontSize={14}
          color={theme.secondary}
          numberOfLines={0}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {m(msg("Find large folders, build artifacts and unused worktrees."))}
        </Text>
      )}
      {tab === "explorer" && folder && (
        <GroupedSection>
          <View
            layout={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 6,
              padding: 12,
            }}
          >
            {storageBreadcrumbs(mount, path).map((crumb) => (
              <ButtonChip
                key={crumb.path}
                chip={{
                  id: crumb.path,
                  label: crumb.name,
                  icon: "folder",
                  active: crumb.path === path,
                  onPress: () => {
                    if (!blocked) open(crumb.path);
                  },
                }}
              />
            ))}
            <Pressable
              accessibilityTitle={m(msg("Copy path"))}
              onPress={() => copyText(path)}
              layout={{ padding: 10 }}
            >
              <Icon name="doc.on.doc" size={18} color={theme.icon} />
            </Pressable>
            <Text fontSize={14} color={theme.secondary}>
              {formatBytes(folder.totalBytes)}
            </Text>
          </View>
          {folder.indexId && (
            <View
              layout={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 6,
                paddingHorizontal: 12,
                paddingBottom: 8,
              }}
            >
              <Button
                compact
                label={state.search || m(labels.search)}
                tone="secondary"
                disabled={blocked}
                onPress={searchPrompt}
              />
              <Button
                compact
                label={m(labels.largest)}
                tone={state.search === "" ? "primary" : "secondary"}
                disabled={blocked}
                onPress={() => searchDisk("")}
              />
              {state.search !== undefined && (
                <Button
                  compact
                  label={m(labels.clear)}
                  tone="text"
                  disabled={blocked}
                  onPress={() => open(mount)}
                />
              )}
            </View>
          )}
          {folder.partial && (
            <TextBlock lines={[m(msg("Partial results. Some files could not be measured."))]} />
          )}
          {folder.entries.length === 0 ? <TextBlock lines={[m(msg("No entries found"))]} /> : null}
          {folder.entries.slice(0, limit).map((entry) => (
            <View
              key={entry.path}
              layout={{ flexDirection: "row", alignItems: "center", paddingRight: 8 }}
            >
              <View layout={{ flex: 1 }}>
                <GroupedRow
                  icon={entry.directory ? "folder" : "doc.on.doc"}
                  title={state.search === undefined ? entry.name : entry.path}
                  detail={
                    folder.partial && entry.bytes === 0
                      ? m(msg("Unknown"))
                      : formatBytes(entry.bytes)
                  }
                  chevron={entry.directory}
                  disabled={blocked}
                  onPress={() => (entry.directory ? open(entry.path) : copyText(entry.path))}
                />
                <View
                  layout={{ marginLeft: 16, marginRight: 16, marginBottom: 8, height: 2 }}
                  style={{ background: theme.subtleStrong, cornerRadius: 1 }}
                >
                  <View
                    layout={{
                      height: 2,
                      width: `${percentOf(entry.bytes / Math.max(1, folder.totalBytes))}%`,
                    }}
                    style={{ background: theme.primary }}
                  />
                </View>
              </View>
              {canManage && entry.revision ? (
                <EllipsisMenu
                  accessibilityTitle={m(msg`Manage ${{ name: entry.name }}`)}
                  disabled={blocked}
                  items={[
                    { id: "copy", title: m(msg("Copy path")), systemImage: "doc.on.doc" },
                    { id: "rename", title: m(msg("Rename")), systemImage: "pencil" },
                    { id: "move", title: m(msg("Move")), systemImage: "folder" },
                    {
                      id: "trash",
                      title: m(msg("Move to Trash")),
                      systemImage: "trash",
                      destructive: true,
                    },
                  ]}
                  onSelect={(id) => {
                    if (id === "copy") copyText(entry.path);
                    if (id === "rename" || id === "move" || id === "trash") void manage(entry, id);
                  }}
                />
              ) : null}
            </View>
          ))}
          {folder.entries.length > limit ? (
            <GroupedRow title={m(msg("Show more"))} onPress={() => setLimit(limit + 50)} />
          ) : null}
          {(state.offset > 0 || folder.nextOffset !== undefined) && (
            <View
              layout={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 6,
                paddingHorizontal: 12,
                paddingBottom: 8,
              }}
            >
              <Button
                compact
                label={m(labels.previous)}
                tone="secondary"
                disabled={blocked || !state.offset}
                onPress={() => page(Math.max(0, state.offset - 100))}
              />
              <Button
                compact
                label={m(labels.next)}
                tone="secondary"
                disabled={blocked || folder.nextOffset === undefined}
                onPress={() => page(folder.nextOffset!)}
              />
            </View>
          )}
        </GroupedSection>
      )}
    </View>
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
  const m = useMessages();
  const theme = useTheme();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const threads = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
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
  const options = [
    { id: "all", title: m(msg("All drives")) },
    ...disks.map((d) => ({ id: d.mount, title: m(msg`This disk only · ${{ mount: d.mount }}`) })),
  ];
  if (!canRead) return null;
  return (
    <View layout={{ gap: 16 }}>
      <GroupedSection
        title={m(msg("AK Code storage footprint"))}
        problem={
          partial ? m(msg("Partial results. Some folders or sizes are unavailable.")) : undefined
        }
      >
        <TextBlock
          title={size ? m(msg`App data · ${{ size }}`) : m(msg("App data"))}
          lines={[
            appData?.path ?? "~/.t3",
            details,
            m(msg("Git checkpoints are included in project sizes.")),
          ]}
        />
        <GroupedRow
          title={m(msg("Maintenance"))}
          chevron
          onPress={() => openTabDetail("SettingsTab", "ServerSettings", { page: "maintenance" })}
        />

        {all && (
          <TextBlock
            title={
              measured
                ? m(msg`${{ total: measured }} measured across all drives`)
                : m(msg("Projects on all drives"))
            }
            lines={[
              m(
                msg`Projects ${{ size: storageSize(summary.projectCheckoutBytes, formatBytes, m) }} · Worktrees ${{ bytes: storageSize(summary.worktreesBytes, formatBytes, m) }}`,
              ),
            ]}
          />
        )}
        {summary.projects.map((project) => {
          const row = projectStorageDetails(project, formatBytes, m);
          return (
            <TextBlock
              key={project.id}
              title={project.name}
              lines={[project.mounts.join(" · "), [row.sizes, row.reclaimable].join(" · ")]}
            />
          );
        })}
        <BulkCleanup
          environmentId={environmentId}
          plan={summary}
          scan={scan}
          cleaning={cleaning}
          onRefresh={refresh}
        />
      </GroupedSection>
      {all && (
        <GroupedSection title={m(msg("Worktree space"))}>
          <View>
            <GroupedRow
              title={options.find((item) => item.id === mount)?.title ?? m(msg("All drives"))}
              icon="internaldrive"
              chevron
            />
            <MenuOverlay
              accessibilityTitle={m(msg("Worktree graph scope"))}
              items={options.map((option) => ({ ...option, on: option.id === mount, group: "" }))}
              onSelect={setMount}
            />
          </View>
          {worktrees && (
            <View layout={{ padding: 16, gap: 10 }}>
              <Text fontSize={16} color={theme.foreground}>
                {!worktrees.length
                  ? m(msg("No worktrees found."))
                  : !segments.some((s) => s.measured)
                    ? m(msg("Sizes unavailable"))
                    : m(msg`${{ size: formatBytes(total) }} measured`)}
              </Text>
              {bubbles.length > 0 && (
                <View
                  layout={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    gap: 8,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {bubbles.map((bubble) => (
                    <Pressable
                      key={bubble.id}
                      accessibilityTitle={bubble.title}
                      onPress={() => alert(bubble.title, bubble.paths)}
                      layout={{
                        width: bubble.diameter,
                        height: bubble.diameter,
                        alignItems: "center",
                        justifyContent: "center",
                        borderWidth: 2,
                        padding: 4,
                      }}
                      style={{ cornerRadius: bubble.diameter / 2, borderColor: bubble.color }}
                    >
                      <Text numberOfLines={1} fontSize={11} color={theme.foreground}>
                        {bubble.size}
                      </Text>
                    </Pressable>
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
      )}
    </View>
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
  if (!allowed || !plan.safe.length) return null;
  const copy = cleanupCopy(plan.safe, formatBytes);
  const remove = async () => {
    if (
      !(await confirmAlert({
        title: m(msg("Clean safe worktrees?")),
        message: m(copy.message) + "\n\n" + copy.paths,
        confirmTitle: m(msg("Remove worktrees")),
        destructive: true,
      }))
    )
      return;
    const failed = await scan.clean(plan);
    if (!failed) return;
    if (failed.length) alert(m(msg("Some worktrees could not be removed")), failed.join("\n"));
    onRefresh();
  };
  return (
    <GroupedRow
      title={
        cleaning !== null
          ? m(msg`Cleaning ${{ cleaning }} of ${{ count: plan.safe.length }}`)
          : manager
            ? m(msg("Clean all safe"))
            : m(copy.label)
      }
      icon="trash"
      disabled={disabled || cleaning !== null}
      onPress={() => void remove()}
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
  const theme = useTheme();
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
      alert(title, problem ?? "");
    };
    if (
      await confirmAlert({
        title: copy.title,
        message: copy.message,
        confirmTitle: copy.title,
        destructive: true,
      })
    )
      await submit();
  };
  return (
    <GroupedSection title={m(artifactTitle)} problem={review.problem}>
      <GroupedRow
        title={expanded ? m(msg("Hide details")) : m(msg("Review"))}
        {...(review.summary ? { detail: review.summary } : {})}
        icon={expanded ? "chevron.up" : "chevron.down"}
        onPress={() => setExpanded(!expanded)}
      />
      {canClean && rows.length > 0 && (
        <GroupedRow
          title={m(msg("Clean build artifacts"))}
          icon="trash"
          disabled={busy}
          onPress={() => void confirm(true)}
        />
      )}

      {expanded && (
        <>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8, padding: 12 }}>
            {artifactProfiles.map((profile) => (
              <ButtonChip
                key={profile}
                chip={{
                  id: profile,
                  label: m(artifactLabels[profile]),
                  active: state.profiles.includes(profile),
                  icon: state.profiles.includes(profile) ? "checkmark" : "circle",
                  onPress: () => cleaner.toggleProfile(profile),
                }}
              />
            ))}
          </View>
          <View
            layout={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 8,
              paddingLeft: 12,
              paddingRight: 12,
              paddingBottom: 8,
            }}
          >
            <ButtonChip
              chip={{
                id: "projects",
                label: m(msg("Registered projects")),
                active: !state.disk,
                icon: "folder",
                onPress: () => cleaner.setDisk(false),
              }}
            />
            <ButtonChip
              chip={{
                id: "disk",
                label: m(msg("Selected disk")),
                active: state.disk,
                icon: "internaldrive",
                onPress: () => cleaner.setDisk(true),
              }}
            />
          </View>
          {state.disk && <TextBlock lines={[mount]} />}

          {result && !rows.length && <TextBlock lines={[m(msg("No matching caches found."))]} />}
          {rows.slice(0, limit).map((entry) => (
            <GroupedRow
              key={entry.path}
              title={entry.projectName + " · " + artifactTarget(entry)}
              subtitle={entry.projectPath}
              detail={
                formatBytes(entry.sizeBytes) + " · " + artifactAge(entry, state.measuredAt, m)
              }
              icon={selected.has(entry.path) ? "checkmark.circle.fill" : "circle"}
              disabled={busy || !canClean}
              onPress={() => cleaner.toggle(entry.path)}
            />
          ))}
          {rows.length > limit && (
            <GroupedRow title={m(msg("Show more"))} onPress={() => setLimit(limit + 20)} />
          )}
          {canClean && selected.size > 0 && (
            <>
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8, padding: 12 }}>
                <ButtonChip
                  chip={{
                    id: "trash",
                    label: m(msg("Move to Trash")),
                    active: !permanent,
                    icon: "trash",
                    onPress: () => setPermanentSelection(null),
                  }}
                />
                <ButtonChip
                  chip={{
                    id: "permanent",
                    label: m(msg("Delete permanently")),
                    active: permanent,
                    icon: "exclamationmark.triangle",
                    onPress: () => setPermanentSelection(selected),
                  }}
                />
              </View>
              <GroupedRow
                title={cleaning ? m(msg("Cleaning…")) : review.label}
                tint={theme.danger}
                disabled={busy}
                onPress={() => void confirm()}
              />
            </>
          )}
        </>
      )}
    </GroupedSection>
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
  const theme = useTheme();
  const confirm = async (quick = false) => {
    if (quick) cleaner.selectSafe();
    const current = cleaner.getSnapshot();
    const permanent = current.selected === permanentSelection && !quick;
    const copy = devCacheReview(current, host, permanent, m);
    const submit = async () => {
      setPermanentSelection(null);
      await cleaner.clean(current.selected, permanent, m);
    };
    if (
      await confirmAlert({
        title: copy.title,
        message: copy.message,
        confirmTitle: copy.label,
        destructive: true,
      })
    )
      await submit();
  };
  if (!canScan) return null;
  return (
    <GroupedSection title={m(devCacheTitle)} problem={review.problem ?? undefined}>
      <GroupedRow
        title={expanded ? m(msg("Hide details")) : m(msg("Review"))}
        {...((result ? review.summary : undefined) ? { detail: review.summary } : {})}
        icon={expanded ? "chevron.up" : "chevron.down"}
        onPress={() => setExpanded(!expanded)}
      />
      {!expanded &&
        !selected.size &&
        canClean &&
        review.rows.some((e) => e.safety === "regenerable") && (
          <GroupedRow
            title={m(msg("Clean safe caches"))}
            icon="trash"
            disabled={busy}
            onPress={() => void confirm(true)}
          />
        )}
      {state.feedback && <TextBlock lines={[state.feedback]} />}
      {expanded && (
        <>
          {result && !review.rows.length && (
            <TextBlock lines={[m(msg("No matching caches found."))]} />
          )}
          {canClean &&
            (selected.size > 0 || review.rows.some((e) => e.safety === "regenerable")) && (
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8, padding: 12 }}>
                {selected.size === 0 ? (
                  <ButtonChip
                    chip={{
                      id: "safe",
                      label: m(msg("Select safe")),
                      active: false,
                      icon: "checkmark.circle",
                      onPress: () => {
                        if (!busy) cleaner.selectSafe();
                      },
                    }}
                  />
                ) : (
                  <ButtonChip
                    chip={{
                      id: "clear",
                      label: m(msg("Clear selection")),
                      active: false,
                      icon: "xmark.circle",
                      onPress: () => {
                        if (!busy) cleaner.clear();
                      },
                    }}
                  />
                )}
              </View>
            )}
          {review.groups.map((group) => (
            <View key={group.category}>
              <GroupedRow
                title={group.label}
                subtitle={group.count}
                detail={group.size}
                icon={open[group.category] ? "chevron.down" : "chevron.right"}
                onPress={() => toggleGroup(group.category)}
              />
              {open[group.category] && (
                <View layout={{ paddingLeft: 12 }}>
                  {canClean && group.canSelectSafe && (
                    <GroupedRow
                      title={m(msg("Select safe"))}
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
                          <GroupedRow
                            title={branch.label}
                            subtitle={[branch.count, branch.status].join(" · ")}
                            detail={branch.size}
                            icon={open[key] ? "chevron.down" : "chevron.right"}
                            onPress={() => toggleGroup(key)}
                          />
                        )}
                        {(!multiple || open[key]) && (
                          <View layout={{ paddingLeft: multiple ? 12 : 0 }}>
                            {multiple && <TextBlock lines={[branch.warning]} />}
                            {branch.entries
                              .slice(0, limit)
                              .map(({ entry, name, size, date, info }) => (
                                <GroupedRow
                                  key={entry.id}
                                  title={name}
                                  subtitle={[
                                    !multiple && branch.status,
                                    !multiple && branch.warning,
                                    date,
                                    (selected.has(entry.id) || !canClean) && info,
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")}
                                  detail={size}
                                  icon={selected.has(entry.id) ? "checkmark.circle.fill" : "circle"}
                                  subtitleLines={0}
                                  disabled={busy || !canClean}
                                  onPress={() => cleaner.toggle(entry.id)}
                                />
                              ))}
                            {branch.entries.length > limit && (
                              <GroupedRow
                                title={m(msg("Show more"))}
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
                <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8, padding: 12 }}>
                  <ButtonChip
                    chip={{
                      id: "trash",
                      label: m(msg("Move files to Trash")),
                      active: !permanent,
                      icon: !permanent ? "checkmark" : "circle",
                      onPress: () => {
                        if (!busy) setPermanentSelection(null);
                      },
                    }}
                  />
                  <ButtonChip
                    chip={{
                      id: "permanent",
                      label: m(msg("Delete files permanently")),
                      active: permanent,
                      icon: permanent ? "checkmark" : "circle",
                      onPress: () => {
                        if (!busy) setPermanentSelection(selected);
                      },
                    }}
                  />
                </View>
              )}
              <GroupedRow
                title={cleaning ? m(msg("Cleaning…")) : review.label}
                tint={theme.danger}
                disabled={busy}
                onPress={() => void confirm()}
              />
            </>
          )}
        </>
      )}
    </GroupedSection>
  );
}
