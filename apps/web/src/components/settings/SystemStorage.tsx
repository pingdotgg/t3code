import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  percentOf,
  summarizeHostStorage,
  type HostStorageSummary,
} from "@t3tools/client-runtime/host-storage";
import {
  createStorageManager,
  storageTotals,
  storageTabs,
  storageExplorerLabels as labels,
  storageBreadcrumbs,
  storageProgressText,
  type StorageTab,
  type StorageManager,
} from "@t3tools/client-runtime/storageManager";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { useGT, useMessages } from "gt-react";
import {
  GitBranchIcon,
  HardDriveIcon,
  RefreshCwIcon,
  ChevronRightIcon,
  ScanSearchIcon,
  CopyIcon,
  FileIcon,
  FolderIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useContext, type ReactNode, useSyncExternalStore, useState } from "react";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { formatBytes } from "../../lib/formatBytes";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { vcsEnvironment } from "../../state/vcs";
import { Input } from "../ui/input";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import { BuildArtifactCleaner } from "./BuildArtifactCleaner";
import { HostDevCacheCleaner } from "./HostDevCacheCleaner";
import { BulkCleanup, StorageGraph } from "./StorageGraph";
import { StorageItemActions } from "./StorageItemActions";

export function SystemStorage({
  environmentId,
  disks: initialDisks,
}: {
  environmentId: EnvironmentId;
  disks: HostStorageSummary["disks"];
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(
    serverEnvironment.startStorageAnalysis.permissionAtom(environmentId),
  );
  const [selected, setSelected] = useState<string | null>(null);
  const { environments } = useEnvironments();
  const env = environments.find((entry) => entry.environmentId === environmentId);
  const mac = env?.serverConfig?.environment.platform.os === "darwin";
  const local =
    mac &&
    isElectron &&
    isMacPlatform(navigator.platform) &&
    (env.entry.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(env.entry.target));
  const readStorage = useAtomQueryRunner(serverEnvironment.hostResources, {
    refresh: true,
    reportFailure: false,
  });
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<{
    environmentId: EnvironmentId;
    disks: HostStorageSummary["disks"];
    denied: boolean;
  } | null>(null);
  const access = checked?.environmentId === environmentId ? checked : null;
  const disks = access?.disks ?? initialDisks;
  const volume = disks.find((disk) => disk.mount === selected) ?? disks[0];
  const checkAccess = async () => {
    setChecking(true);
    const result = await readStorage({ environmentId, input: { includeStorage: true } });
    setChecking(false);
    if (result._tag === "Success") {
      setChecked({
        environmentId,
        disks: summarizeHostStorage(result.value)?.disks ?? initialDisks,
        denied: result.value.macFullDiskAccess === false,
      });
    } else {
      toastManager.add({ type: "error", title: atomCommandFailureMessage(result, m) });
    }
  };

  const diskPicker =
    disks.length === 1 ? (
      <span
        dir="ltr"
        data-broadcast-private
        className="flex min-w-0 items-center gap-2 text-sm font-medium"
      >
        <HardDriveIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate">{volume?.displayName}</span>
        {volume?.displayName !== volume?.mount && (
          <span className="truncate font-mono text-xs text-muted-foreground">{volume?.mount}</span>
        )}
      </span>
    ) : (
      <Select value={volume?.mount ?? null} onValueChange={setSelected}>
        <SelectTrigger size="sm" aria-label={gt`Disk`} data-broadcast-private>
          <HardDriveIcon />
          <SelectValue placeholder={gt`Choose a disk`}>{volume?.displayName}</SelectValue>
        </SelectTrigger>
        <SelectPopup data-broadcast-private>
          {disks.map((disk) => (
            <SelectItem key={disk.mount} value={disk.mount}>
              <span dir="ltr" className="block truncate">
                {disk.displayName}
              </span>
              {disk.displayName !== disk.mount && (
                <span dir="ltr" className="block truncate font-mono text-xs text-muted-foreground">
                  {disk.mount}
                </span>
              )}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );
  const accessCheck = mac && allowed && (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="compact"
        variant="ghost-muted"
        disabled={checking}
        onClick={() => void checkAccess()}
      >
        {checking ? <Spinner aria-hidden /> : <ShieldCheckIcon />}
        {access ? gt`Recheck disk access` : gt`Check disk access`}
      </Button>
      {access?.denied && local && (
        <>
          <p className="min-w-48 flex-1 text-xs text-muted-foreground">
            {gt`In System Settings → Privacy & Security → Full Disk Access, turn on AK Code. If it’s missing, click + and select AK Code in Applications. Reopen AK Code if prompted.`}
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              void readLocalApi()
                ?.shell.openSystemSettings("full-disk-access")
                .catch(() => {
                  toastManager.add({
                    type: "error",
                    title: gt`Could not open System Settings`,
                  });
                });
            }}
          >
            {gt`Open System Settings`}
          </Button>
        </>
      )}
      {access?.denied && !local && (
        <p className="text-xs text-muted-foreground">
          {gt`On the host Mac, enable Full Disk Access for the app running the server in System Settings → Privacy & Security → Full Disk Access.`}
        </p>
      )}
      {access && !access.denied && (
        <p className="text-xs text-muted-foreground">{gt`Disk list refreshed.`}</p>
      )}
    </div>
  );
  return (
    <>
      {!volume ? (
        <div className="space-y-2 p-4">
          <p className="text-sm text-muted-foreground">{gt`No disks reported by this environment.`}</p>
          {accessCheck}
        </div>
      ) : !allowed ? (
        <div className="space-y-2 p-4">
          {diskPicker}
          <p className="text-sm text-muted-foreground">{gt`You don’t have permission to scan this disk.`}</p>
        </div>
      ) : (
        <StoragePanel
          key={JSON.stringify([environmentId, volume.mount])}
          {...{ environmentId, disks, volume, diskPicker, accessCheck }}
        />
      )}
    </>
  );
}

function StoragePanel({
  environmentId,
  disks,
  volume,
  diskPicker,
  accessCheck,
}: {
  environmentId: EnvironmentId;
  disks: HostStorageSummary["disks"];
  volume: HostStorageSummary["disks"][number];
  diskPicker: ReactNode;
  accessCheck: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const [tab, setTab] = useState<StorageTab>("explorer");
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [manager] = useState(() =>
    createStorageManager(registry, environmentId, volume.mount, serverEnvironment, vcsEnvironment),
  );
  const state = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const { scanning, cleaning, durationMs, trees } = state;
  const { summary, measured, reclaimable, partial } = storageTotals(state, environmentId, threads);
  const search = { machine: environmentId, project: undefined, checkout: undefined };
  const refresh = () => void manager.analyze(projects, disks, m);
  const { completedAt, startedAt, loading } = state;
  const canClear = useAtomValue(
    serverEnvironment.clearStorageAnalysis.permissionAtom(environmentId),
  );
  const saved = completedAt !== null;
  const time = (ms: number) => formatDateTimeTimestamp(new Date(ms).toISOString(), timestampFormat);
  const clear = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      [
        gt`Clear saved results?`,
        gt`This removes the saved analysis from the host. Your files won’t be changed.`,
      ].join("\n"),
      { variant: "destructive" },
    );
    if (confirmed && manager.getSnapshot().completedAt === completedAt) await manager.clear(m);
  };
  return (
    <>
      <div className="space-y-3 px-3 py-4 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="me-auto min-w-0 max-w-full">{diskPicker}</div>
          {accessCheck && <div className="order-last max-w-full sm:order-none">{accessCheck}</div>}
          {disks.length > 1 && !scanning && (
            <Button
              size="sm"
              variant="outline"
              disabled={cleaning || loading}
              onClick={() => void manager.analyze(projects, disks, m, true)}
            >
              <HardDriveIcon />
              {m(labels.scanAll)}
            </Button>
          )}
          <Button
            size="sm"
            variant={scanning ? "outline" : "default"}
            disabled={cleaning || loading}
            onClick={scanning ? manager.cancel : refresh}
          >
            {scanning || loading ? (
              <Spinner aria-hidden />
            ) : saved ? (
              <RefreshCwIcon />
            ) : (
              <ScanSearchIcon />
            )}
            {scanning ? gt`Cancel` : saved ? gt`Rescan` : gt`Analyze storage`}
          </Button>
        </div>
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 tabular-nums">
            <span className="text-sm font-medium">
              {gt`${{ used: formatBytes(volume.usedBytes) }} of ${{ total: formatBytes(volume.totalBytes) }} used`}{" "}
              · {volume.usedPercent}%
            </span>
            <span className="text-xs text-muted-foreground">
              {gt`${{ free: formatBytes(volume.freeBytes) }} free`}
            </span>
          </div>
          <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/15">
            <div
              className="h-full rounded-full bg-primary"
              style={{ width: `${volume.usedPercent}%` }}
            />
          </div>
        </div>
        <div
          role="status"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground empty:hidden"
        >
          {loading ? (
            <span>{gt`Loading results…`}</span>
          ) : scanning ? (
            <span className="text-foreground">
              {state.opening && !state.running
                ? gt`Measuring folders…`
                : startedAt !== null && state.running
                  ? gt`Analyzing since ${{ time: time(startedAt) }}`
                  : gt`Analyzing…`}
            </span>
          ) : null}
          {state.progress && (
            <span data-broadcast-private className="max-w-full truncate" dir="auto">
              {storageProgressText(state.progress, m)}
            </span>
          )}
          {completedAt !== null && <span>{gt`Last scan · ${{ time: time(completedAt) }}`}</span>}
          {durationMs !== null && (
            <span>{gt`Scan time · ${{ seconds: (durationMs / 1000).toFixed(2) }} s`}</span>
          )}
          {partial && saved && !state.folder?.partial && (
            <span className="text-warning-foreground">{gt`Partial scan`}</span>
          )}
          {(state.builds.result || state.dev.result || trees.worktrees) && (
            <span className="text-success-foreground">{gt`${{ size: formatBytes(reclaimable) }} reclaimable`}</span>
          )}
          {measured !== null && (
            <span>{gt`AK Code footprint · ${{ size: formatBytes(measured) }}`}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="max-w-full overflow-x-auto">
            <ToggleGroup
              aria-label={gt`Storage`}
              value={[tab]}
              onValueChange={([next]) => {
                const selected = storageTabs.find(({ value }) => value === next);
                if (selected) setTab(selected.value);
              }}
            >
              {storageTabs.map(({ value, label }) => (
                <Toggle key={value} value={value}>
                  {m(label)}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>
          {saved && canClear && (
            <Button
              size="compact"
              variant="ghost-muted"
              disabled={loading || scanning || cleaning}
              onClick={() => void clear()}
            >{gt`Clear results`}</Button>
          )}
        </div>
      </div>
      {state.error && (
        <p className="px-4 py-2 text-xs text-destructive-foreground" role="alert">
          {state.error}
        </p>
      )}
      {tab === "clean" && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-4 py-4">
            <div className="space-y-1">
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <GitBranchIcon className="size-4 text-muted-foreground" />
                {gt`Safe worktrees`}
              </h3>
              <p className="text-xs text-muted-foreground">
                {trees.loading
                  ? gt`Checking worktrees…`
                  : trees.worktrees
                    ? gt`${{ count: summary.safe.length }} safe to clean across all drives`
                    : gt`Find merged worktrees with no local changes.`}
              </p>
            </div>
            <BulkCleanup
              environmentId={environmentId}
              plan={summary}
              scan={manager.footprint}
              cleaning={trees.cleaning}
              onRefresh={refresh}
              disabled={scanning}
            />
          </div>
          <BuildArtifactCleaner
            environmentId={environmentId}
            mount={volume.mount}
            cleaner={manager.artifacts}
          />
          <HostDevCacheCleaner environmentId={environmentId} cleaner={manager.caches} />
        </>
      )}
      {tab === "explorer" && <StorageScan environmentId={environmentId} manager={manager} />}
      {tab === "footprint" && (
        <div className="border-t border-border/60">
          <StorageGraph
            environmentId={environmentId}
            disks={disks}
            mount={volume.mount}
            scan={manager.footprint}
          />
          <div className="flex flex-wrap items-center gap-2 border-t border-border/60 px-4 py-3">
            <Button
              render={<Link to="/settings/worktrees" search={search} hash="manage-worktrees" />}
              variant="outline"
              size="sm"
            >{gt`Manage worktrees`}</Button>
            <Button
              render={<Link to="/settings/maintenance" search={search} hash="storage-delete-now" />}
              variant="outline"
              size="sm"
            >{gt`Storage cleanup`}</Button>
          </div>
        </div>
      )}
    </>
  );
}

function StorageScan({
  manager,
  environmentId,
}: {
  manager: StorageManager;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const canManage = useAtomValue(serverEnvironment.manageStorage.permissionAtom(environmentId));
  const {
    search,
    offset,
    folder: result,
    scanning,
    loading,
    cleaning,
    error,
  } = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`Path copied` }),
    onError: () => toastManager.add({ type: "error", title: gt`Failed to copy path` }),
  });
  const scan = (path: string) => manager.open(path, m);
  if (!result) {
    if (loading || scanning || error) return null;
    return (
      <p className="px-4 py-3 text-sm text-muted-foreground">{gt`Find large folders, build artifacts and unused worktrees.`}</p>
    );
  }
  const busy = scanning || loading || cleaning;
  return (
    <>
      {result.indexId && (
        <form
          className="flex flex-wrap items-center gap-2 px-3 pt-3 sm:px-4"
          data-broadcast-private
          onSubmit={(event) => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get("search");
            if (typeof value === "string" && value.trim()) void manager.search(value, m);
            else void scan(result.mount);
          }}
        >
          <div className="min-w-40 flex-1">
            <Input
              key={search ?? result.path}
              name="search"
              maxLength={256}
              type="search"
              defaultValue={search ?? ""}
              placeholder={m(labels.search)}
              aria-label={m(labels.search)}
              disabled={busy}
            />
          </div>
          <Button type="submit" size="sm" variant="outline" disabled={busy}>{gt`Search`}</Button>
          <Button
            type="button"
            size="sm"
            variant={search === "" ? "secondary" : "ghost-muted"}
            aria-pressed={search === ""}
            onClick={() => void manager.search("", m)}
            disabled={busy}
          >
            {m(labels.largest)}
          </Button>
          {search !== undefined && (
            <Button
              type="button"
              size="sm"
              variant="ghost-muted"
              onClick={() => void scan(result.mount)}
              disabled={busy}
            >
              {m(labels.clear)}
            </Button>
          )}
        </form>
      )}
      <div className="space-y-1 px-3 py-2 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <nav
            aria-label={gt`Folder path`}
            data-broadcast-private
            dir="ltr"
            className="flex min-w-0 flex-wrap items-center gap-1"
          >
            {storageBreadcrumbs(result.mount, result.path).map(({ path, name }, index) => (
              <div key={path} className="flex min-w-0 max-w-full items-center gap-1">
                {index > 0 && (
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <button
                  type="button"
                  aria-current={path === result.path ? "location" : undefined}
                  className="min-w-0 cursor-pointer truncate rounded px-1 py-1 text-sm text-muted-foreground hover:bg-accent hover:text-foreground aria-[current=location]:font-medium aria-[current=location]:text-foreground disabled:cursor-default"
                  disabled={busy}
                  onClick={() => void scan(path)}
                >
                  {name}
                </button>
              </div>
            ))}
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Copy path`}
              onClick={() => copyToClipboard(result.path)}
            >
              <CopyIcon />
            </Button>
          </nav>
          <span className="text-xs tabular-nums text-muted-foreground">{gt`${{ size: formatBytes(result.totalBytes) }} in this folder`}</span>
        </div>
        {result.partial && (
          <p className="text-xs text-warning-foreground">{gt`Partial results. Some items were unreadable or exceeded the scan limit.`}</p>
        )}
      </div>
      <ul className="divide-y divide-border/50" aria-busy={scanning} data-broadcast-private>
        {result.entries.map((entry) => {
          const content = (
            <>
              {entry.directory ? (
                <FolderIcon className="size-4 shrink-0 text-primary" />
              ) : (
                <FileIcon className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span dir="ltr" className="min-w-0 flex-1 truncate text-start">
                {search === undefined ? entry.name : entry.path}
              </span>
              {result.totalBytes > 0 && (
                <span
                  aria-hidden
                  className="h-1.5 w-1/4 overflow-hidden rounded-full bg-muted-foreground/10"
                >
                  <span
                    className="block h-full rounded-full bg-primary/75"
                    style={{ width: `${percentOf(entry.bytes / result.totalBytes)}%` }}
                  />
                </span>
              )}
              <span className="min-w-16 text-end text-xs tabular-nums">
                {result.partial && entry.bytes === 0 ? gt`Unknown` : formatBytes(entry.bytes)}
              </span>
              {entry.directory ? (
                <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <span aria-hidden className="size-3.5" />
              )}
            </>
          );
          return (
            <li
              key={entry.path}
              className="flex min-w-0 items-center gap-1 px-3 hover:bg-accent/40 sm:px-4"
            >
              {entry.directory ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void scan(entry.path)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded py-2.5 text-sm disabled:cursor-default"
                >
                  {content}
                </button>
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-2 py-2.5 text-sm">
                  {content}
                </div>
              )}
              <StorageItemActions
                key={entry.revision}
                entry={entry}
                listing={result}
                environmentId={environmentId}
                editable={canManage && !busy}
                onCopy={() => copyToClipboard(entry.path)}
                onChange={() => void manager.page(offset, m)}
              />
            </li>
          );
        })}
        {result.entries.length === 0 && (
          <li className="px-4 py-3 text-sm text-muted-foreground">{gt`No items found.`}</li>
        )}
      </ul>
      {(offset > 0 || result.nextOffset !== undefined) && (
        <div className="flex justify-between gap-2 p-3">
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !offset}
            onClick={() => void manager.page(Math.max(0, offset - 100), m)}
          >
            {m(labels.previous)}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy || result.nextOffset === undefined}
            onClick={() => void manager.page(result.nextOffset!, m)}
          >
            {m(labels.next)}
          </Button>
        </div>
      )}
    </>
  );
}
