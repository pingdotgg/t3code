// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { HostStorageSummary } from "@t3tools/client-runtime/host-storage";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import {
  groupStep,
  layoutFocusedStorage,
  projectStep,
  worktreesInFocus,
  type StorageZoomStep,
} from "@t3tools/client-runtime/storageFocus.logic";
import {
  layoutStorageGraph,
  STORAGE_GRAPH_HEIGHT as height,
  STORAGE_GRAPH_MIN_WIDTH as width,
  storageTone,
  storageTones,
  type StorageWorktree,
} from "@t3tools/client-runtime/storageGraph.logic";
import {
  worktreeBlockedMessage,
  worktreeCleanupInput,
  worktreeCleanupMessage,
} from "@t3tools/client-runtime/worktreeManagement";
import {
  createWorktreeScan,
  worktreeBreakdown,
  storageOverview,
  cleanupCopy,
  appDataDetails,
  projectStorageDetails,
  storageSize,
  type CleanupPlan,
  type WorktreeScan,
} from "@t3tools/client-runtime/worktreeStorage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useContext, useState, useSyncExternalStore } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

export function StorageGraph({
  environmentId,
  disks,
  mount,
  diskPicker,
}: {
  environmentId: EnvironmentId;
  disks: HostStorageSummary["disks"];
  mount: string;
  diskPicker: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const canRead = useAtomValue(vcsEnvironment.listWorktrees.permissionAtom(environmentId));
  const database = useAtomValue(
    serverEnvironment.databaseStorage({ environmentId, input: {} }),
    selectEnvironmentQueryData,
  );
  const [scan] = useState(() =>
    createWorktreeScan(registry, environmentId, vcsEnvironment, serverEnvironment),
  );
  const state = useSyncExternalStore(scan.subscribe, scan.getSnapshot);
  const { loading, worktrees, appData, cleaning } = state;
  const [scope, setScope] = useState("all");
  const { summary, items, partial, measured, runningPaths } = storageOverview(
    state,
    environmentId,
    threads,
    scope === "all" ? undefined : mount,
  );
  const refresh = () => void scan.start(projects, disks);
  const details = appDataDetails(appData, database?.databaseBytes, formatBytes);
  const search = { machine: environmentId, project: undefined, checkout: undefined };
  const total = measured !== null ? formatBytes(measured) : null;
  if (!canRead) return null;
  return (
    <div className="space-y-4 p-4" data-broadcast-private>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold">{gt`AK Code storage footprint`}</h3>
          <p className="text-xs text-muted-foreground">
            {total
              ? gt`${{ total }} measured across all drives`
              : gt`Scan app data, projects and worktrees across all drives. This can take several minutes.`}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={cleaning !== null}
          onClick={loading ? scan.cancel : refresh}
        >
          {loading ? <Spinner /> : <RefreshCwIcon />}
          {loading ? gt`Cancel scan` : worktrees ? gt`Rescan` : gt`Scan storage`}
        </Button>
      </div>
      <div className="space-y-3 rounded-xl border bg-muted/20 p-3 text-xs">
        <div className="grid grid-cols-3 gap-2">
          {[
            [gt`App data`, appData ? formatBytes(appData.totalBytes) : null],
            [
              gt`Projects`,
              worktrees ? storageSize(summary.projectCheckoutBytes, formatBytes, m) : null,
            ],
            [gt`Worktrees`, worktrees ? storageSize(summary.worktreesBytes, formatBytes, m) : null],
          ].map(([label, value]) => (
            <div key={label} className="space-y-1">
              <p className="text-muted-foreground">{label}</p>
              <p className="text-base font-semibold tabular-nums sm:text-xl">{value ?? "–"}</p>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
          <div className="min-w-40 flex-1 space-y-1 text-muted-foreground">
            <p className="wrap-anywhere font-mono text-foreground" dir="ltr">
              {appData?.path ?? "~/.t3"}
            </p>
            <p>{details.map((d) => m(d)).join(" · ")}</p>
            <p>{gt`Git checkpoints are included in project sizes.`}</p>
          </div>
          <Button
            render={<Link to="/settings/maintenance" search={search} hash="storage-delete-now" />}
            variant="outline"
            size="sm"
          >{gt`Maintenance`}</Button>
        </div>
      </div>
      {worktrees && partial && (
        <p
          role="status"
          className="text-xs text-warning-foreground"
        >{gt`Partial results. Some folders or sizes are unavailable.`}</p>
      )}
      {worktrees && (
        <>
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium">{gt`Projects on all drives`}</h3>
              <BulkCleanup
                environmentId={environmentId}
                plan={summary}
                scan={scan}
                cleaning={cleaning}
                onRefresh={refresh}
              />
            </div>
            <div className="max-h-60 divide-y divide-border/60 overflow-auto text-xs">
              {summary.projects.map((project) => {
                const row = projectStorageDetails(project, formatBytes, m);
                return (
                  <div
                    key={project.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <div className="min-w-36 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="wrap-anywhere text-sm font-medium">{project.name}</span>
                        {project.mounts.map((root) => (
                          <span
                            key={root}
                            className="max-w-full truncate rounded bg-muted px-1.5 font-mono text-muted-foreground"
                            dir="ltr"
                          >
                            {root}
                          </span>
                        ))}
                      </div>
                      <p className="text-muted-foreground">{row.sizes}</p>
                    </div>
                    {project.safeToCleanCount > 0 && (
                      <span className="text-success-foreground">{row.reclaimable}</span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium">{gt`Worktree space`}</h3>
            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup
                value={[scope]}
                aria-label={gt`Worktree graph scope`}
                onValueChange={([value]) => {
                  if (value) setScope(value);
                }}
              >
                <Toggle value="all">{gt`All drives`}</Toggle>
                <Toggle value="disk">{gt`This disk only`}</Toggle>
              </ToggleGroup>
              {scope === "disk" && diskPicker}
            </div>
          </div>
          {items?.length ? (
            <StorageScene
              key={scope === "all" ? "all" : mount}
              environmentId={environmentId}
              items={items}
              runningPaths={runningPaths}
              onRefresh={refresh}
              cleaning={cleaning !== null}
            />
          ) : (
            <p className="text-xs text-muted-foreground">{gt`No worktrees found.`}</p>
          )}
        </>
      )}
    </div>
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
  const gt = useGT();
  const m = useMessages();
  const canClean = useAtomValue(vcsEnvironment.cleanupWorktree.permissionAtom(environmentId));
  const [confirmed, setConfirmed] = useState<CleanupPlan | null>(null);
  if (!canClean || (!plan.safe.length && !confirmed)) return null;
  const copy = cleanupCopy(confirmed?.safe ?? plan.safe, formatBytes);
  const remove = async () => {
    if (!confirmed || cleaning !== null || disabled) return;
    const failed = await scan.clean({ ...confirmed, runningPaths: plan.runningPaths });
    if (!failed) return;
    setConfirmed(null);
    toastManager.add(
      failed.length
        ? {
            type: "error",
            title: gt`Some worktrees could not be removed`,
            description: failed.join("\n"),
          }
        : { type: "success", title: gt`Worktrees cleaned` },
    );
    onRefresh();
  };
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={disabled || cleaning !== null}
        onClick={() => setConfirmed(plan)}
      >
        <Trash2Icon />
        {manager ? gt`Clean all safe` : m(copy.label)}
      </Button>
      <AlertDialog
        open={!!confirmed}
        onOpenChange={(open) => {
          if (!open && cleaning === null) setConfirmed(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Clean safe worktrees?`}</AlertDialogTitle>
            <AlertDialogDescription>{m(copy.message)}</AlertDialogDescription>
          </AlertDialogHeader>
          <div
            data-broadcast-private
            className="max-h-[40dvh] overflow-auto rounded-md bg-muted p-3 font-mono text-xs wrap-anywhere whitespace-pre-wrap"
            dir="ltr"
          >
            {copy.paths}
          </div>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline" disabled={cleaning !== null} />}
            >{gt`Cancel`}</AlertDialogClose>
            <Button
              variant="destructive"
              disabled={disabled || cleaning !== null}
              onClick={() => void remove()}
            >
              {cleaning === null
                ? gt`Remove worktrees`
                : gt`Cleaning ${{ cleaning }} of ${{ count: confirmed?.safe.length ?? 0 }}`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function StorageScene({
  environmentId,
  items,
  runningPaths,
  onRefresh,
  cleaning,
}: {
  cleaning: boolean;
  environmentId: EnvironmentId;
  items: readonly StorageWorktree[];
  runningPaths: ReadonlySet<string>;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [steps, setSteps] = useState<readonly StorageZoomStep[]>([]);
  const [selected, setSelected] = useState<StorageWorktree | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const canClean = useAtomValue(vcsEnvironment.cleanupWorktree.permissionAtom(environmentId));
  const cleanup = useAtomCommand(vcsEnvironment.cleanupWorktree);
  const step = steps.at(-1);
  const worktrees = worktreesInFocus(items, step?.focus ?? null);
  const { total, segments } = worktreeBreakdown(worktrees, runningPaths);
  const input = { worktrees, runningPaths, width, height };
  const layout = step ? layoutFocusedStorage(input, step.focus) : layoutStorageGraph(input);
  const target =
    selected && canClean && !cleaning && storageTone(selected, runningPaths) === "safe"
      ? worktreeCleanupInput(selected.input, selected.entry)
      : null;
  const remove = async () => {
    if (!target || busy) return;
    setBusy(true);
    const result = await cleanup({ environmentId, input: target });
    toastManager.add(
      result._tag === "Success"
        ? { type: "success", title: gt`Worktree deleted` }
        : { type: "error", title: gt`Could not delete worktree` },
    );
    onRefresh();
  };
  const zoom = (next: StorageZoomStep) => {
    setSteps([...steps, next]);
    setSelected(null);
  };
  const size = (item: StorageWorktree) =>
    item.bytes === null ? gt`Unknown` : formatBytes(item.bytes);
  return (
    <div className="rounded-xl border bg-muted/20 text-xs">
      <div className="flex flex-wrap items-center gap-3 p-3">
        {step && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setSteps(steps.slice(0, -1));
              setSelected(null);
            }}
          >
            <ArrowLeftIcon />
            {gt`Back`}
          </Button>
        )}
        {segments.map((segment) => (
          <span key={segment.tone} className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full" style={{ background: segment.color }} />
            {m(segment.label)} · {segment.count}
          </span>
        ))}
      </div>
      {layout && (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full"
          aria-label={gt`Worktree storage graph`}
        >
          {layout.bubbles.map((b) => {
            const hub = layout.hubs.find((h) => h.id === b.hubId) ?? layout.core;
            return (
              <line
                key={b.id}
                x1={hub.x}
                y1={hub.y}
                x2={b.x}
                y2={b.y}
                stroke={storageTones[b.tone].color}
                strokeOpacity={0.45}
              />
            );
          })}
          <circle
            cx={layout.core.x}
            cy={layout.core.y}
            r={layout.core.radius}
            className="fill-background stroke-border"
            strokeWidth={3}
          />
          <text
            x={layout.core.x}
            y={layout.core.y - 2}
            textAnchor="middle"
            className="fill-foreground text-2xl font-semibold"
          >
            {worktrees.some((w) => w.bytes !== null) ? formatBytes(total) : gt`Unknown`}
          </text>
          <text
            x={layout.core.x}
            y={layout.core.y + 22}
            textAnchor="middle"
            className="fill-muted-foreground text-sm"
          >{gt`Measured space`}</text>
          {layout.hubs.map((h) => (
            <foreignObject
              key={h.id}
              x={h.x - h.width / 2}
              y={h.y - 16}
              width={h.width}
              height={32}
            >
              <button
                type="button"
                className="h-full w-full cursor-zoom-in truncate rounded-full border bg-background px-2 text-sm font-medium hover:bg-accent"
                aria-label={h.projects.join(", ")}
                onClick={() => zoom(projectStep(h))}
              >
                {h.projects.join(", ")}
              </button>
            </foreignObject>
          ))}
          {layout.bubbles.map((b) => {
            const first = b.worktrees[0]!;
            const grouped = b.worktrees.length > 1;
            const label = grouped
              ? gt`${{ count: b.worktrees.length }} worktrees`
              : (first.entry.branch ?? first.path);
            const amount = grouped ? formatBytes(b.bytes) : size(first);
            const color = storageTones[b.tone].color;
            return (
              <g key={b.id}>
                <foreignObject
                  x={b.x - b.radius}
                  y={b.y - b.radius}
                  width={b.radius * 2}
                  height={b.radius * 2}
                >
                  <button
                    type="button"
                    aria-label={`${label} · ${amount} · ${m(storageTones[b.tone].label)}`}
                    className="size-full cursor-zoom-in rounded-full border-2 text-xs font-medium hover:brightness-125 focus-visible:ring-2 focus-visible:ring-inset"
                    style={{ backgroundColor: color + "35", borderColor: color }}
                    onClick={() => {
                      if (grouped || worktrees.length > 1) zoom(groupStep(b));
                      if (!grouped) setSelected(first);
                    }}
                  >
                    {b.radius >= 33 ? amount : grouped ? b.worktrees.length : null}
                  </button>
                </foreignObject>
                {b.labelled && (
                  <foreignObject
                    className="pointer-events-none"
                    x={b.x - b.labelWidth / 2 + b.labelShift}
                    y={b.labelAbove ? b.y - b.radius - 23 : b.y + b.radius + 5}
                    width={b.labelWidth}
                    height={20}
                  >
                    <div dir="ltr" className="truncate text-center text-sm">
                      {label}
                    </div>
                  </foreignObject>
                )}
              </g>
            );
          })}
        </svg>
      )}
      <div className="max-h-36 divide-y overflow-auto border-t">
        {worktrees.map((item) => (
          <button
            type="button"
            key={item.path}
            className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent aria-pressed:bg-accent"
            aria-pressed={selected === item}
            onClick={() => setSelected(item)}
          >
            <span
              className="size-2 shrink-0 rounded-full"
              style={{ background: storageTones[storageTone(item, runningPaths)].color }}
            />
            <span className="flex-1 truncate">
              <bdi>{item.project}</bdi> · <bdi>{item.entry.branch ?? item.path}</bdi>
            </span>
            <span className="max-w-36 truncate font-mono text-muted-foreground" dir="ltr">
              {item.mount}
            </span>
            <span>{size(item)}</span>
          </button>
        ))}
      </div>
      {selected && (
        <div className="flex items-center gap-2 border-t p-3">
          <div className="min-w-0 flex-1">
            <code className="wrap-anywhere" dir="ltr">
              {selected.path}
            </code>
            <p className="text-muted-foreground">
              {m(storageTones[storageTone(selected, runningPaths)].label)} · {size(selected)}{" "}
              {selected.entry.blockedReason &&
                m(worktreeBlockedMessage(selected.entry.blockedReason))}
            </p>
          </div>
          {target && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirm(true)}>
              <Trash2Icon />
              {gt`Delete worktree`}
            </Button>
          )}
          <AlertDialog open={confirm && !!target} onOpenChange={setConfirm}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>{gt`Delete worktree?`}</AlertDialogTitle>
                <AlertDialogDescription data-broadcast-private>
                  {m(worktreeCleanupMessage(selected.entry, selected.input.baseBranch ?? null))}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose
                  render={<Button variant="outline" disabled={busy} />}
                >{gt`Cancel`}</AlertDialogClose>
                <Button
                  variant="destructive"
                  disabled={!target || busy}
                  onClick={() => void remove()}
                >{gt`Delete worktree`}</Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </div>
      )}
    </div>
  );
}
