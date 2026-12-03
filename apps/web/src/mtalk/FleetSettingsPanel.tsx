import type {
  FleetListReposResult,
  FleetMirrorRole,
  FleetStatusResult,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  DownloadIcon,
  FolderGit2Icon,
  HardDriveIcon,
  LaptopIcon,
  MoonIcon,
  PlusIcon,
  RefreshCwIcon,
  UploadIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { toastManager } from "../components/ui/toast";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { mtalkFleetEnvironment } from "./fleetState";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(iso: string | null): string {
  if (!iso) return "never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export function FleetSettingsPanel() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const fetchStatus = useAtomCommand(mtalkFleetEnvironment.statusCommand, { reportFailure: false });
  const fetchRepos = useAtomCommand(mtalkFleetEnvironment.listReposCommand, {
    reportFailure: false,
  });
  const updateConfig = useAtomCommand(mtalkFleetEnvironment.updateConfig, { reportFailure: false });
  const syncNow = useAtomCommand(mtalkFleetEnvironment.syncNow, { reportFailure: false });
  const upsertRepo = useAtomCommand(mtalkFleetEnvironment.upsertRepo, { reportFailure: false });
  const importReposJson = useAtomCommand(mtalkFleetEnvironment.importReposJson, {
    reportFailure: false,
  });
  const ensureRepo = useAtomCommand(mtalkFleetEnvironment.ensureRepo, { reportFailure: false });

  const [status, setStatus] = useState<FleetStatusResult | null>(null);
  const [repoList, setRepoList] = useState<FleetListReposResult | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cloningRepo, setCloningRepo] = useState<string | null>(null);

  const [mirrorRole, setMirrorRole] = useState<FleetMirrorRole>("mirror");
  const [maxMirrorMb, setMaxMirrorMb] = useState("100");
  const [defaultCloneRoot, setDefaultCloneRoot] = useState("~/Documents");
  const [syncIntervalSec, setSyncIntervalSec] = useState("60");

  const [newRepo, setNewRepo] = useState("");
  const [newRepoDir, setNewRepoDir] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState("");
  const [importMachineKey, setImportMachineKey] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Fleet status and catalog over RPC on mount and after mutations
  useEffect(() => {
    if (!primaryEnvironmentId || refreshTick < 0) return;
    let cancelled = false;
    void Promise.all([
      fetchStatus({ environmentId: primaryEnvironmentId, input: {} }),
      fetchRepos({ environmentId: primaryEnvironmentId, input: {} }),
    ])
      .then(([s, r]) => {
        if (cancelled) return;
        if (s._tag === "Success") {
          setStatus(s.value);
          setMirrorRole(s.value.config.mirrorRole);
          setMaxMirrorMb(String(Math.round(s.value.config.maxMirrorBytes / (1024 * 1024))));
          setDefaultCloneRoot(s.value.config.defaultCloneRoot);
          setSyncIntervalSec(String(s.value.config.syncIntervalSeconds));
        }
        if (r._tag === "Success") setRepoList(r.value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [primaryEnvironmentId, fetchStatus, fetchRepos, refreshTick]);

  const triggerRefresh = () => setRefreshTick((tick) => tick + 1);

  if (!primaryEnvironmentId) return null;

  const handleSaveConfig = async () => {
    setSaving(true);
    try {
      const mb = Math.max(5, Number.parseInt(maxMirrorMb, 10) || 100);
      const interval = Math.max(15, Number.parseInt(syncIntervalSec, 10) || 60);
      await updateConfig({
        environmentId: primaryEnvironmentId,
        input: {
          mirrorRole,
          maxMirrorBytes: mb * 1024 * 1024,
          defaultCloneRoot: defaultCloneRoot.trim() || "~/Documents",
          syncIntervalSeconds: interval,
        },
      });
      toastManager.add({ type: "success", title: gt`Fleet settings saved` });
      triggerRefresh();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Failed to save fleet settings`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSyncNow = async () => {
    setSyncing(true);
    try {
      const res = await syncNow({ environmentId: primaryEnvironmentId, input: {} });
      if (res._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Fleet index synced`,
          description: gt`${{ threads: res.value.indexedLocalThreads }} local threads updated · ${{ peers: res.value.syncedPeers }} peers synced`,
        });
      }
      triggerRefresh();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Fleet sync failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleAddRepo = async () => {
    const repo = newRepo.trim();
    if (!repo) return;
    try {
      await upsertRepo({
        environmentId: primaryEnvironmentId,
        input: {
          repository: repo,
          ...(newRepoDir.trim() ? { dir: newRepoDir.trim() } : {}),
        },
      });
      setNewRepo("");
      setNewRepoDir("");
      toastManager.add({
        type: "success",
        title: gt`Added ${{ repo }} to Fleet Repo Catalog`,
      });
      triggerRefresh();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Could not add repository`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleImportJson = async () => {
    if (!importText.trim()) return;
    try {
      const res = await importReposJson({
        environmentId: primaryEnvironmentId,
        input: {
          jsonText: importText,
          ...(importMachineKey.trim() ? { machineKey: importMachineKey.trim() } : {}),
        },
      });
      if (res._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Imported ${{ count: res.value.importedCount }} repositories`,
          description: gt`Clone root: ${{ root: res.value.defaultCloneRoot }}`,
        });
      }
      setShowImport(false);
      setImportText("");
      triggerRefresh();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Import failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleCloneRepo = async (repository: string, remoteUrl: string | null, title: string) => {
    setCloningRepo(repository);
    try {
      const res = await ensureRepo({
        environmentId: primaryEnvironmentId,
        input: {
          repository,
          ...(remoteUrl ? { remoteUrl } : {}),
          title,
        },
      });
      if (res._tag === "Success") {
        toastManager.add({
          type: "success",
          title:
            res.value.status === "cloned"
              ? gt`Cloned ${{ repository: res.value.repository }}`
              : gt`Registered ${{ repository: res.value.repository }}`,
          description: res.value.workspaceRoot,
        });
      }
      triggerRefresh();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Failed to clone ${{ repository }}`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCloningRepo(null);
    }
  };

  return (
    <div className="mt-8 space-y-6 border-t border-border/60 pt-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-foreground">
            <T>Fleet Mirror Search &amp; Repo Catalog</T>
          </h3>
          <p className="text-xs text-muted-foreground">
            <T>
              Keep a compact local FTS5 mirror of threads, tool calls, and archived chats from
              linked Macs (even when peers are asleep), plus a shared repo catalog for one-click
              clone.
            </T>
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={syncing} onClick={() => void handleSyncNow()}>
          <RefreshCwIcon className={`mr-1.5 size-3.5 ${syncing ? "animate-spin" : ""}`} />
          {syncing ? gt`Syncing…` : gt`Sync Now`}
        </Button>
      </div>

      {/* Config Card */}
      <div className="space-y-4 rounded-lg border border-border/70 bg-card/40 p-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="space-y-1 text-xs">
            <span className="font-medium text-muted-foreground">
              <T>Machine Role</T>
            </span>
            <select
              className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
              value={mirrorRole}
              onChange={(e) => setMirrorRole(e.target.value === "spoke" ? "spoke" : "mirror")}
            >
              <option value="mirror">{gt`Mirror (pull & index peers)`}</option>
              <option value="spoke">{gt`Spoke (local index + serve feed)`}</option>
            </select>
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium text-muted-foreground">
              <T>Default Clone Root</T>
            </span>
            <Input
              size="sm"
              value={defaultCloneRoot}
              onChange={(e) => setDefaultCloneRoot(e.target.value)}
              placeholder="~/Documents"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium text-muted-foreground">
              <T>Index Cap (MB)</T>
            </span>
            <Input
              size="sm"
              type="number"
              min={5}
              value={maxMirrorMb}
              onChange={(e) => setMaxMirrorMb(e.target.value)}
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium text-muted-foreground">
              <T>Sync Interval (s)</T>
            </span>
            <Input
              size="sm"
              type="number"
              min={15}
              value={syncIntervalSec}
              onChange={(e) => setSyncIntervalSec(e.target.value)}
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <HardDriveIcon className="size-3.5" />
            {status ? (
              <span>
                {gt`Index size: ${{ size: formatBytes(status.dbBytes) }} · ${{ threads: status.totalThreads }} threads · ${{ items: status.totalItems }} items · ${{ repos: status.totalRepos }} repos`}
              </span>
            ) : (
              <span>
                <T>Loading fleet status…</T>
              </span>
            )}
          </div>
          <Button size="sm" disabled={saving} onClick={() => void handleSaveConfig()}>
            {saving ? gt`Saving…` : gt`Save Fleet Config`}
          </Button>
        </div>
      </div>

      {/* Peers Table */}
      {status && status.peers.length > 0 ? (
        <div className="space-y-2 rounded-lg border border-border/70 bg-card/40 p-4">
          <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <T>Indexed Fleet Machines</T>
          </div>
          <div className="divide-y divide-border/50">
            {status.peers.map((peer) => (
              <div
                key={peer.environmentId}
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
              >
                <div className="flex items-center gap-2">
                  {peer.reachable ? (
                    <LaptopIcon className="size-3.5 text-success" />
                  ) : (
                    <MoonIcon className="size-3.5 text-warning" />
                  )}
                  <span className="font-medium text-foreground">{peer.label}</span>
                  {peer.isLocal ? (
                    <span className="rounded bg-primary/15 px-1.5 py-0.5 text-2xs font-medium text-primary">
                      <T>This Mac</T>
                    </span>
                  ) : peer.reachable ? (
                    <span className="rounded bg-success/15 px-1.5 py-0.5 text-2xs font-medium text-success">
                      <T>Online</T>
                    </span>
                  ) : (
                    <span className="rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning">
                      <T>Asleep · cached</T>
                    </span>
                  )}
                </div>
                <div className="text-muted-foreground">
                  {gt`${{ threads: peer.threadCount }} threads · ${{ items: peer.itemCount }} items · synced ${{ when: formatTime(peer.lastSyncedAt) }}`}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Fleet Repo Catalog */}
      <div className="space-y-3 rounded-lg border border-border/70 bg-card/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <FolderGit2Icon className="size-3.5" />
            <T>Fleet Repo Catalog</T>
          </div>
          <Button size="sm" variant="outline" onClick={() => setShowImport((prev) => !prev)}>
            <UploadIcon className="mr-1.5 size-3.5" />
            <T>Import repos.json</T>
          </Button>
        </div>

        {showImport ? (
          <div className="space-y-2 rounded-md border border-border/60 bg-background/60 p-3">
            <p className="text-xs text-muted-foreground">
              <T>Paste a repos.json manifest containing roots and repos.</T>
            </p>
            <Input
              size="sm"
              placeholder={gt`Optional machine key in roots`}
              value={importMachineKey}
              onChange={(e) => setImportMachineKey(e.target.value)}
            />
            <textarea
              className="min-h-24 w-full rounded-md border border-input bg-background p-2 font-mono text-xs text-foreground"
              placeholder={gt`{"roots": {"mac": "~/Documents"}, "repos": [{"repo": "owner/repo"}]}`}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
            />
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setShowImport(false)}>
                <T>Cancel</T>
              </Button>
              <Button size="sm" onClick={() => void handleImportJson()}>
                <T>Import Catalog</T>
              </Button>
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <div className="min-w-48 flex-1">
            <Input
              size="sm"
              placeholder={gt`owner/repo`}
              value={newRepo}
              onChange={(e) => setNewRepo(e.target.value)}
            />
          </div>
          <div className="w-40">
            <Input
              size="sm"
              placeholder={gt`Optional dir override`}
              value={newRepoDir}
              onChange={(e) => setNewRepoDir(e.target.value)}
            />
          </div>
          <Button size="sm" variant="outline" onClick={() => void handleAddRepo()}>
            <PlusIcon className="mr-1 size-3.5" />
            <T>Add Repo</T>
          </Button>
        </div>

        <div className="divide-y divide-border/50">
          {repoList && repoList.repos.length > 0 ? (
            repoList.repos.map((repo) => {
              const isLocal = repo.presentOn.some((p) => p.environmentId === primaryEnvironmentId);
              const machines = repo.presentOn.map((p) => p.machineLabel).join(", ");
              return (
                <div
                  key={repo.repository}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                >
                  <div className="space-y-0.5">
                    <div className="font-mono font-medium text-foreground">{repo.repository}</div>
                    <div className="text-2xs text-muted-foreground">
                      {machines
                        ? gt`Present on: ${{ machines }}`
                        : gt`Not cloned on any indexed Mac yet`}
                      {repo.path
                        ? ` · ${repo.path}`
                        : repo.dir
                          ? ` · ${repo.dir}`
                          : ""}
                    </div>
                  </div>
                  {isLocal ? (
                    <span className="rounded bg-success/15 px-2 py-0.5 text-2xs font-medium text-success">
                      <T>Cloned here</T>
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={cloningRepo === repo.repository}
                      onClick={() =>
                        void handleCloneRepo(repo.repository, repo.remoteUrl, repo.title)
                      }
                    >
                      <DownloadIcon className="mr-1 size-3" />
                      {cloningRepo === repo.repository ? gt`Cloning…` : gt`Clone here`}
                    </Button>
                  )}
                </div>
              );
            })
          ) : (
            <p className="py-2 text-xs text-muted-foreground">
              <T>
                No catalog repositories yet. Click Sync Now to index local git projects or import
                repos.json.
              </T>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
