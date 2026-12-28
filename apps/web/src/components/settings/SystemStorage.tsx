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
  storageBreadcrumbs,
  type StorageTab,
  type StorageManager,
} from "@t3tools/client-runtime/storageManager";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { useGT, useMessages } from "gt-react";
import {
  GitBranchIcon,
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
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { formatBytes } from "../../lib/formatBytes";
import { readLocalApi } from "../../localApi";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { vcsEnvironment } from "../../state/vcs";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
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
  const allowed = useAtomValue(serverEnvironment.analyzeStorage.permissionAtom(environmentId));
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
  const readStorage = useAtomQueryRunner(serverEnvironment.hostResources, { refresh: true });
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
    try {
      const result = await readStorage({ environmentId, input: { includeStorage: true } });
      if (result._tag === "Success") {
        setChecked({
          environmentId,
          disks: summarizeHostStorage(result.value)?.disks ?? initialDisks,
          denied: result.value.macFullDiskAccess === false,
        });
      }
    } finally {
      setChecking(false);
    }
  };

  const diskPicker = (
    <Select value={volume?.mount ?? null} onValueChange={setSelected}>
      <SelectTrigger size="sm" aria-label={gt`Disk`} data-broadcast-private>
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
  return (
    <>
      {mac && allowed && (
        <div className="flex flex-wrap items-center gap-2 px-3 pt-3 sm:px-4">
          <Button
            size="sm"
            variant="outline"
            disabled={checking}
            onClick={() => void checkAccess()}
          >
            {checking ? <Spinner /> : <ShieldCheckIcon />}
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
      )}
      {!volume ? (
        <p className="p-4 text-sm text-muted-foreground">{gt`No disks reported by this environment.`}</p>
      ) : !allowed ? (
        <div className="space-y-2 p-4">
          {diskPicker}
          <p className="text-sm text-muted-foreground">{gt`You don’t have permission to scan this disk.`}</p>
        </div>
      ) : (
        <StoragePanel
          key={JSON.stringify([environmentId, volume.mount])}
          {...{ environmentId, disks, volume, diskPicker }}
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
}: {
  environmentId: EnvironmentId;
  disks: HostStorageSummary["disks"];
  volume: HostStorageSummary["disks"][number];
  diskPicker: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const [tab, setTab] = useState<StorageTab>("clean");
  const [manager] = useState(() =>
    createStorageManager(registry, environmentId, volume.mount, serverEnvironment, vcsEnvironment),
  );
  const state = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const { scanning, cleaning, durationMs, trees } = state;
  const { summary, measured, reclaimable, partial } = storageTotals(state, environmentId, threads);
  const search = { machine: environmentId, project: undefined, checkout: undefined };
  const refresh = () => void manager.analyze(projects, disks, m);
  const status = scanning
    ? gt`Analyzing…`
    : durationMs === null
      ? gt`Ready`
      : gt`${{ seconds: (durationMs / 1000).toFixed(2) }} s`;
  const metrics = [
    [gt`Disk used`, formatBytes(volume.usedBytes)],
    [
      gt`Reclaimable`,
      durationMs !== null || state.builds.result || state.dev.result || trees.worktrees
        ? formatBytes(reclaimable)
        : "–",
    ],
    [gt`AK Code footprint`, measured === null ? "–" : formatBytes(measured)],
    [partial && durationMs !== null ? gt`Partial scan` : gt`Scan time`, status],
  ];
  return (
    <>
      <div className="flex flex-wrap items-center gap-4 px-4 py-4">
        <div className="min-w-28 max-w-full">{diskPicker}</div>
        <div className="min-w-36 flex-1 space-y-1.5">
          <div className="flex justify-between gap-2 text-xs tabular-nums text-muted-foreground">
            <span>{gt`${{ used: formatBytes(volume.usedBytes) }} of ${{ total: formatBytes(volume.totalBytes) }} used`}</span>
            <span>{volume.usedPercent}%</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/15">
            <div
              className="h-full rounded-full bg-primary"
              style={{ width: `${volume.usedPercent}%` }}
            />
          </div>
        </div>
        <Button
          size="sm"
          variant={scanning ? "outline" : "default"}
          disabled={cleaning}
          onClick={scanning ? manager.cancel : refresh}
        >
          {!scanning && <ScanSearchIcon />}
          {scanning ? gt`Cancel` : durationMs !== null ? gt`Rescan` : gt`Analyze storage`}
        </Button>
      </div>
      <dl
        className="grid grid-cols-2 gap-y-3 border-y border-border/60 py-3 sm:grid-cols-4 sm:divide-x sm:divide-border/60"
        aria-live="polite"
      >
        {metrics.map(([label, value], i) => (
          <div key={label} className="space-y-1 px-4">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd
              className={
                i === 1
                  ? "text-lg font-semibold tabular-nums text-success-foreground"
                  : "text-lg font-semibold tabular-nums"
              }
            >
              {value}
            </dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap gap-x-5 px-4">
        {storageTabs.map(({ value, label }) => (
          <button
            type="button"
            key={value}
            aria-pressed={tab === value}
            onClick={() => setTab(value)}
            className="border-b-2 border-transparent py-3 text-sm font-medium text-muted-foreground hover:text-foreground aria-pressed:border-primary aria-pressed:text-foreground"
          >
            {m(label)}
          </button>
        ))}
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
  const { folder: result, opening: scanning } = useSyncExternalStore(
    manager.subscribe,
    manager.getSnapshot,
  );
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`Path copied` }),
    onError: () => toastManager.add({ type: "error", title: gt`Failed to copy path` }),
  });
  const scan = (path: string) => manager.open(path, m);
  return (
    <>
      <div className="space-y-2 border-t border-border/60 px-4 py-3">
        {result ? (
          <nav
            aria-label={gt`Folder path`}
            data-broadcast-private
            dir="ltr"
            className="flex flex-wrap items-center gap-1"
          >
            {storageBreadcrumbs(result.mount, result.path).map(({ path, name }, index) => (
              <div key={path} className="flex max-w-full items-center gap-1">
                {index > 0 && <ChevronRightIcon className="size-3.5 text-muted-foreground" />}
                <Button
                  size="compact"
                  variant={path === result.path ? "secondary" : "ghost"}
                  disabled={scanning}
                  onClick={() => void scan(path)}
                >
                  <span className="truncate">{name}</span>
                </Button>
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
        ) : (
          <p className="text-sm text-muted-foreground">
            {scanning
              ? gt`Measuring folders…`
              : gt`Analyze storage to explore files and folders on this disk.`}
          </p>
        )}
        {result && (
          <p className="text-xs text-muted-foreground" role="status">
            {gt`${{ size: formatBytes(result.totalBytes) }} in this folder`}
          </p>
        )}
        {result?.partial && (
          <p className="text-xs text-warning-foreground">{gt`Partial results. Some items were unreadable or exceeded the scan limit.`}</p>
        )}
      </div>
      {result && (
        <ul className="divide-y divide-border/50" aria-busy={scanning} data-broadcast-private>
          {result.entries.map((entry) => (
            <li key={entry.path} className="flex min-w-0 items-center gap-2 px-3 py-2 sm:px-4">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-2">
                  <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)]">
                    {entry.directory ? (
                      <Button
                        variant="ghost"
                        size="compact"
                        disabled={scanning}
                        onClick={() => void scan(entry.path)}
                      >
                        <FolderIcon />
                        <span dir="ltr" className="flex-1 truncate text-start">
                          {entry.name}
                        </span>
                      </Button>
                    ) : (
                      <span className="flex h-7 items-center gap-1.5 px-2 text-xs">
                        <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span dir="ltr" className="truncate">
                          {entry.name}
                        </span>
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 text-xs tabular-nums">
                    {result.partial && entry.bytes === 0 ? gt`Unknown` : formatBytes(entry.bytes)}
                  </span>
                </div>
                {result.totalBytes > 0 && (
                  <div
                    aria-hidden
                    className="h-1 overflow-hidden rounded-full bg-muted-foreground/15"
                  >
                    <div
                      className="h-full rounded-full bg-primary"
                      style={{ width: `${percentOf(entry.bytes / result.totalBytes)}%` }}
                    />
                  </div>
                )}
              </div>
              <StorageItemActions
                key={entry.revision}
                entry={entry}
                listing={result}
                environmentId={environmentId}
                editable={canManage && !scanning}
                onCopy={() => copyToClipboard(entry.path)}
                onChange={() => void scan(result.path)}
              />
            </li>
          ))}
          {result.entries.length === 0 && (
            <li className="px-4 py-3 text-sm text-muted-foreground">{gt`No items found.`}</li>
          )}
        </ul>
      )}
    </>
  );
}
