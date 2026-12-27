import { useAtomValue } from "@effect/atom-react";
import {
  artifactFeedback,
  artifactAge,
  artifactLabels,
  artifactProfiles,
  artifactRows,
  artifactSelection,
  artifactTarget,
  type createArtifactCleaner,
  olderArtifacts,
  type ArtifactSort,
} from "@t3tools/client-runtime/buildArtifacts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  PackageOpenIcon,
  ChevronDownIcon,
  Trash2Icon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { formatBytes } from "../../lib/formatBytes";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { useEnvironments } from "../../state/environments";
import { useOptionalSettingsScope } from "./SettingsScopeContext";

export function BuildArtifactCleaner({
  environmentId,
  mount,
  cleaner,
}: {
  cleaner: ReturnType<typeof createArtifactCleaner>;
  environmentId: EnvironmentId;
  mount: string;
}) {
  const gt = useGT();
  const m = useMessages();

  const settingsScope = useOptionalSettingsScope();
  const { environments } = useEnvironments();
  const host =
    settingsScope?.environment?.label ??
    environments.find((entry) => entry.environmentId === environmentId)?.label ??
    environmentId;
  const canScan = useAtomValue(serverEnvironment.scanBuildArtifacts.permissionAtom(environmentId));
  const canClean = useAtomValue(
    serverEnvironment.cleanBuildArtifacts.permissionAtom(environmentId),
  );
  const [expanded, setExpanded] = useState(false);
  const state = useSyncExternalStore(cleaner.subscribe, cleaner.getSnapshot);
  const { result, selected, scanning, cleaning } = state;
  const busy = scanning || cleaning;
  const [sort, setSort] = useState<ArtifactSort>("size");
  const [reverse, setReverse] = useState(false);
  const [mode, setMode] = useState<"trash" | "permanent" | null>(null);
  const rows = artifactRows(result?.entries ?? [], sort);
  const selection = artifactSelection(state);
  const count = selection.entries.length;
  const size = formatBytes(selection.bytes);
  const all = rows.length === count;
  const confirm = async () => {
    if (!mode || busy || !canClean) return;
    setMode(null);
    const response = await cleaner.clean(selected, mode, m);
    if (!response) return;
    const { title, problem } = artifactFeedback(response, mode === "permanent", m, formatBytes);
    toastManager.add({
      type: problem ? "error" : "success",
      title,
      ...(problem ? { description: problem } : {}),
    });
  };
  function heading(by: ArtifactSort, label: string) {
    const active = sort === by;
    const descending = (by === "size") !== reverse;
    return (
      <th
        scope="col"
        aria-sort={active ? (descending ? "descending" : "ascending") : "none"}
        className={by === "name" ? "text-left" : "text-right"}
      >
        <Button
          size="xs"
          variant={active ? "ghost" : "ghost-muted"}
          onClick={() => {
            setReverse(active && !reverse);
            setSort(by);
          }}
        >
          {label}
          {active && (descending ? <ArrowDownIcon /> : <ArrowUpIcon />)}
        </Button>
      </th>
    );
  }
  if (!canScan) return null;
  return (
    <section
      data-broadcast-private
      className="space-y-3 border-t border-border/60 px-3 py-3 sm:px-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <PackageOpenIcon className="size-4 shrink-0 text-muted-foreground" />
            {gt`Build artifacts`}
          </h3>
          <p className="text-xs text-muted-foreground">
            {result
              ? gt`${{ count: rows.length }} caches · ${{ size: formatBytes(result.totalBytes) }} reclaimable`
              : gt`Find files you can rebuild or reinstall.`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {scanning && <span className="text-xs text-muted-foreground">{gt`Scanning…`}</span>}
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? gt`Hide details` : gt`Review`}
            <ChevronDownIcon />
          </Button>
          {canClean && rows.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                cleaner.select(rows.map((e) => e.path));
                setMode("trash");
              }}
            >
              <Trash2Icon />
              {gt`Clean ${{ size: formatBytes(result?.totalBytes ?? 0) }}`}
            </Button>
          )}
        </div>
      </div>
      {expanded && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              {artifactProfiles.map((profile) => {
                const enabled = state.profiles.includes(profile);
                return (
                  <Button
                    key={profile}
                    size="xs-pill"
                    variant={enabled ? "secondary" : "outline"}
                    aria-pressed={enabled}
                    disabled={busy}
                    onClick={() => cleaner.toggleProfile(profile)}
                  >
                    {enabled && <CheckIcon />}
                    {profile === "node"
                      ? gt`Node.js · npkill`
                      : profile === "flutter"
                        ? gt`Flutter · flutterkill`
                        : m(artifactLabels[profile])}
                  </Button>
                );
              })}
            </div>
            <ToggleGroup
              aria-label={gt`Scan location`}
              disabled={busy}
              value={[state.disk ? "disk" : "projects"]}
              onValueChange={([value]) => {
                if (value) cleaner.setDisk(value === "disk");
              }}
            >
              <Toggle value="projects">{gt`Registered projects`}</Toggle>
              <Toggle value="disk">{gt`Selected disk`}</Toggle>
            </ToggleGroup>
          </div>
          {state.disk && (
            <p className="wrap-anywhere font-mono text-xs text-muted-foreground" dir="ltr">
              {mount}
            </p>
          )}
        </>
      )}
      {state.error && (
        <p role="alert" className="wrap-anywhere text-xs text-destructive-foreground">
          {state.error}
        </p>
      )}
      {result && (result.truncated || result.skippedCount > 0) && (
        <p className="text-xs text-warning-foreground">{gt`Partial results. Some items were protected, unreadable or beyond the scan limit.`}</p>
      )}
      {result && rows.length === 0 && (
        <p
          role="status"
          className="text-sm text-muted-foreground"
        >{gt`No matching caches found.`}</p>
      )}
      {expanded && result && rows.length > 0 && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <div role="status" className="flex items-baseline gap-2">
              <strong className="text-xl font-semibold tabular-nums">
                {formatBytes(result.totalBytes)}
              </strong>
              <span className="text-xs text-muted-foreground">{gt`reclaimable across ${{ count: rows.length }} caches`}</span>
            </div>
            {canClean && (
              <div className="flex gap-1">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => cleaner.select(all ? [] : rows.map((e) => e.path))}
                >
                  {all ? gt`Clear selection` : gt`Select all`}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => cleaner.select(olderArtifacts(rows, state.measuredAt))}
                >{gt`Select >30d old`}</Button>
              </div>
            )}
          </div>
          <div className="max-h-96 overflow-auto border-t border-border/60">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 z-10 bg-muted text-muted-foreground">
                <tr className="h-9">
                  {canClean && (
                    <th className="w-10 px-3">
                      <Checkbox
                        aria-label={gt`Select all caches`}
                        checked={all}
                        indeterminate={count > 0 && !all}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          cleaner.select(checked ? rows.map((e) => e.path) : [])
                        }
                      />
                    </th>
                  )}
                  {heading("name", gt`Name`)}
                  <th className="px-2 font-medium">{gt`Profile`}</th>
                  <th className="px-2 font-medium">{gt`Cache`}</th>
                  {heading("age", gt`Last modified`)}
                  {heading("size", gt`Size`)}
                </tr>
              </thead>
              <tbody className="divide-y">
                {(reverse ? rows.toReversed() : rows).map((entry) => (
                  <tr
                    key={entry.path}
                    className={selected.has(entry.path) ? "bg-primary/5" : "hover:bg-muted/40"}
                  >
                    {canClean && (
                      <td className="px-3 py-3">
                        <Checkbox
                          aria-label={entry.path}
                          checked={selected.has(entry.path)}
                          disabled={busy}
                          onCheckedChange={() => cleaner.toggle(entry.path)}
                        />
                      </td>
                    )}
                    <td className="max-w-52 truncate px-2 py-3 text-sm font-medium" dir="ltr">
                      <Tooltip>
                        <TooltipTrigger render={<span />}>{entry.projectName}</TooltipTrigger>
                        <TooltipPopup variant="path" data-broadcast-private dir="ltr">
                          {entry.path}
                        </TooltipPopup>
                      </Tooltip>
                    </td>
                    <td className="px-2">
                      <Badge
                        variant={
                          entry.profile === "node"
                            ? "success"
                            : entry.profile === "flutter"
                              ? "info"
                              : "secondary"
                        }
                      >
                        {entry.profile === "node" ? gt`Node` : m(artifactLabels[entry.profile])}
                      </Badge>
                    </td>
                    <td className="px-2 font-mono" dir="ltr">
                      <Badge variant="outline">{artifactTarget(entry)}</Badge>
                    </td>
                    <td className="px-2 text-right whitespace-nowrap text-muted-foreground tabular-nums">
                      {artifactAge(entry, state.measuredAt, m)}
                    </td>
                    <td className="px-3 text-right font-medium whitespace-nowrap tabular-nums">
                      {formatBytes(entry.sizeBytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {canClean && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">{gt`Review the selected paths before cleaning.`}</p>
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={busy || !count}
                onClick={() => setMode("trash")}
              >
                {cleaning ? <Spinner /> : <Trash2Icon />}
                {gt`Clean selected (${{ count }} · ${{ size }})`}
              </Button>
            </div>
          )}
        </>
      )}
      {mode && canClean && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setMode(null);
          }}
        >
          <DialogPopup showCloseButton={false}>
            <DialogHeader>
              <DialogTitle
                data-broadcast-private
              >{gt`Clean ${{ size }} on ${{ host }}?`}</DialogTitle>
              <DialogDescription>{gt`These caches may need to be rebuilt or downloaded again.`}</DialogDescription>
              <ul
                className="max-h-40 overflow-auto rounded-md bg-muted p-2 font-mono text-xs"
                data-broadcast-private
                dir="ltr"
              >
                {selection.entries.map((e) => (
                  <li className="wrap-anywhere py-1" key={e.path}>
                    {e.path}
                  </li>
                ))}
              </ul>
              <RadioGroup
                aria-label={gt`Cleanup method`}
                value={mode}
                onValueChange={(next) => setMode(next === "permanent" ? "permanent" : "trash")}
              >
                <label className="flex items-center gap-2 text-sm">
                  <Radio value="trash" />
                  {gt`Move to Trash (recoverable)`}
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <Radio value="permanent" />
                  {gt`Delete permanently (instant reclaim)`}
                </label>
              </RadioGroup>
              <p className="text-xs text-muted-foreground">
                {mode === "trash"
                  ? gt`Empty Trash on that machine to free space.`
                  : gt`This permanently removes all selected files and cannot be undone.`}
              </p>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setMode(null)}>{gt`Cancel`}</Button>
              <Button
                variant={mode === "permanent" ? "destructive" : "default"}
                onClick={() => void confirm()}
              >
                {mode === "trash" ? gt`Move to Trash` : gt`Delete permanently`}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </section>
  );
}
