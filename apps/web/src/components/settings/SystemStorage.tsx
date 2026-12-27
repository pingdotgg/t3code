import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { percentOf, type HostStorageSummary } from "@t3tools/client-runtime/host-storage";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStorageAnalysis } from "@t3tools/contracts/resourceTelemetry";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { useGT } from "gt-react";
import { ArrowUpIcon, CopyIcon, FileIcon, FolderIcon, ShieldCheckIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { isElectron } from "../../env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { formatBytes } from "../../lib/formatBytes";
import { readLocalApi } from "../../localApi";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { BuildArtifactCleaner } from "./BuildArtifactCleaner";
import { HostDevCacheCleaner } from "./HostDevCacheCleaner";
import { StorageGraph } from "./StorageGraph";
import { StorageItemActions } from "./StorageItemActions";
import { useSettingsCommandError } from "./useSettingsCommandError";

export function SystemStorage({
  environmentId,
  disks,
}: {
  environmentId: EnvironmentId;
  disks: HostStorageSummary["disks"];
}) {
  const gt = useGT();
  const allowed = useAtomValue(serverEnvironment.analyzeStorage.permissionAtom(environmentId));
  const [selected, setSelected] = useState<string | null>(null);
  const volume = selected === null ? disks[0] : disks.find((disk) => disk.mount === selected);
  const search = { machine: environmentId, project: undefined, checkout: undefined };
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
      <MacFullDiskAccessBanner environmentId={environmentId} />
      {allowed && volume && (
        <StorageGraph
          key={environmentId}
          diskPicker={diskPicker}
          environmentId={environmentId}
          disks={disks}
          mount={volume.mount}
        />
      )}

      <div className="space-y-2 px-3 py-3 sm:px-4">
        {disks.length === 0 ? (
          <p className="text-sm text-muted-foreground">{gt`No disks reported by this environment.`}</p>
        ) : (
          <>
            {diskPicker}
            {volume && (
              <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span className="wrap-anywhere font-mono" dir="ltr" data-broadcast-private>
                  {volume.mount}
                </span>
                <span>{gt`${{ used: formatBytes(volume.usedBytes) }} of ${{ total: formatBytes(volume.totalBytes) }} used`}</span>
              </div>
            )}
            {!allowed && (
              <p className="text-sm text-muted-foreground">{gt`You don’t have permission to scan this disk.`}</p>
            )}
          </>
        )}
      </div>
      {allowed && volume && (
        <BuildArtifactCleaner
          key={JSON.stringify([environmentId, volume.mount])}
          mount={volume.mount}
          environmentId={environmentId}
        />
      )}
      {allowed && <HostDevCacheCleaner key={environmentId} environmentId={environmentId} />}
      {allowed && volume && (
        <StorageScan key={volume.mount} mount={volume.mount} environmentId={environmentId} />
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-border/60 px-3 py-3 sm:px-4">
        <Button
          render={<Link to="/settings/worktrees" search={search} hash="manage-worktrees" />}
          variant="outline"
          size="sm"
        >
          {gt`Manage worktrees`}
        </Button>
        <Button
          render={<Link to="/settings/maintenance" search={search} hash="storage-delete-now" />}
          variant="outline"
          size="sm"
        >
          {gt`Storage cleanup`}
        </Button>
      </div>
    </>
  );
}

function MacFullDiskAccessBanner({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { environments } = useEnvironments();
  const env = environments.find((entry) => entry.environmentId === environmentId);
  const isLocalMacDesktop =
    isElectron &&
    isMacPlatform(navigator.platform) &&
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined &&
    env !== undefined &&
    (env.entry.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(env.entry.target));
  const [granted, setGranted] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const previousGranted = useRef<boolean | null>(null);

  const applyProbeResult = (ok: boolean | null) => {
    const wasDenied = previousGranted.current === false;
    previousGranted.current = ok;
    setGranted(ok);
    if (wasDenied && ok === true) {
      registry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
    }
  };

  const recheck = async () => {
    const bridge = window.desktopBridge;
    if (!bridge || !isLocalMacDesktop) return;
    setChecking(true);
    const ok = await bridge.checkSystemPermission("full-disk-access").catch(() => null);
    applyProbeResult(ok);
    setChecking(false);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sync macOS TCC Full Disk Access status on mount and when returning from System Settings.
  useEffect(() => {
    if (!isLocalMacDesktop) return;
    let active = true;
    const probe = () => {
      void window.desktopBridge
        ?.checkSystemPermission("full-disk-access")
        .then((ok) => {
          if (active) {
            const wasDenied = previousGranted.current === false;
            previousGranted.current = ok;
            setGranted(ok);
            if (wasDenied && ok === true) {
              registry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
            }
          }
        })
        .catch(() => {
          if (active) {
            previousGranted.current = null;
            setGranted(null);
          }
        });
    };
    probe();
    window.addEventListener("focus", probe);
    return () => {
      active = false;
      window.removeEventListener("focus", probe);
    };
  }, [environmentId, isLocalMacDesktop, registry]);

  if (!isLocalMacDesktop || granted !== false) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 bg-muted/20 px-3 py-3 sm:px-4">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-medium text-foreground">
            {gt`Grant Full Disk Access for Storage Management`}
          </p>
          <p className="text-xs text-muted-foreground">
            {gt`Allow Full Disk Access once in macOS Privacy & Security so AK Code can measure external drives, app caches, and backups without repeated folder prompts.`}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          onClick={() => {
            void readLocalApi()
              ?.shell.openSystemSettings("full-disk-access")
              .catch(() => {
                toastManager.add({
                  type: "error",
                  title: gt`Could not open System Settings`,
                  description: gt`Open Privacy & Security → Full Disk Access manually.`,
                });
              });
          }}
        >
          {gt`Grant Full Disk Access`}
        </Button>
        <Button size="sm" variant="outline" disabled={checking} onClick={() => void recheck()}>
          {checking ? <Spinner /> : gt`Recheck`}
        </Button>
      </div>
    </div>
  );
}

function StorageScan({ mount, environmentId }: { mount: string; environmentId: EnvironmentId }) {
  const gt = useGT();
  const commandError = useSettingsCommandError("system-storage");
  const analyze = useAtomCommand(serverEnvironment.analyzeStorage, { reportFailure: false });
  const canManage = useAtomValue(serverEnvironment.manageStorage.permissionAtom(environmentId));
  const [result, setResult] = useState<HostStorageAnalysis | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const active = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stop the remote scan when leaving the volume or losing file access
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      pending.current?.abort();
    };
  }, []);
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`Path copied` }),
    onError: () => toastManager.add({ type: "error", title: gt`Failed to copy path` }),
  });
  const scan = async (path?: string) => {
    if (!active.current || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setScanning(true);
    setError(null);
    const response = await analyze(
      { environmentId, input: path === undefined ? { mount } : { mount, path } },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    pending.current = null;
    setScanning(false);
    if (response._tag === "Success") {
      setResult(response.value);
    } else if (!isAtomCommandInterrupted(response)) {
      setError(commandError(response));
    }
  };
  const cancel = () => {
    pending.current?.abort();
    pending.current = null;
    setScanning(false);
  };
  const parent = result?.parent;
  return (
    <>
      <div className="space-y-2 px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-center gap-2">
          {parent && (
            <Button
              variant="outline"
              size="sm"
              disabled={scanning}
              onClick={() => void scan(parent)}
            >
              <ArrowUpIcon />
              {gt`Go up`}
            </Button>
          )}
          {result ? (
            <div className="flex min-w-0 flex-1 items-center gap-1" data-broadcast-private>
              <span dir="ltr" className="wrap-anywhere font-mono text-xs">
                {result.path}
              </span>
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Copy path`}
                onClick={() => copyToClipboard(result.path)}
              >
                <CopyIcon />
              </Button>
            </div>
          ) : (
            <span className="min-w-40 flex-1 text-xs text-muted-foreground">{gt`Find large folders and files on this disk. A scan can take several minutes.`}</span>
          )}
          {scanning ? (
            <Button size="sm" variant="outline" onClick={cancel}>
              <Spinner />
              {gt`Cancel scan`}
            </Button>
          ) : (
            <Button size="sm" onClick={() => void scan(result?.path)}>
              {result ? gt`Rescan` : gt`Scan disk`}
            </Button>
          )}
        </div>
        {error && (
          <p className="wrap-anywhere text-xs text-destructive-foreground" role="alert">
            {error}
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
