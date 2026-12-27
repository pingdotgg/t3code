import { useAtomValue } from "@effect/atom-react";
import {
  type createDevCacheCleaner,
  devCacheDate,
  devCacheFilters,
  devCacheLabels,
  devCacheReview,
  devCacheTitle,
} from "@t3tools/client-runtime/hostDevCaches";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { HardDriveIcon, ChevronDownIcon, Trash2Icon } from "lucide-react";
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
import { useEnvironments } from "../../state/environments";
import { useOptionalSettingsScope } from "./SettingsScopeContext";

export function HostDevCacheCleaner({
  environmentId,
  cleaner,
}: {
  environmentId: EnvironmentId;
  cleaner: ReturnType<typeof createDevCacheCleaner>;
}) {
  const gt = useGT();
  const m = useMessages();

  const settingsScope = useOptionalSettingsScope();
  const { environments } = useEnvironments();
  const host =
    settingsScope?.environment?.label ??
    environments.find((entry) => entry.environmentId === environmentId)?.label ??
    environmentId;
  const canScan = useAtomValue(serverEnvironment.scanHostDevCaches.permissionAtom(environmentId));
  const canClean = useAtomValue(serverEnvironment.cleanHostDevCaches.permissionAtom(environmentId));
  const [expanded, setExpanded] = useState(false);
  const state = useSyncExternalStore(cleaner.subscribe, cleaner.getSnapshot);
  const { selected, scanning, cleaning, result } = state;
  const busy = scanning || cleaning;
  const [mode, setMode] = useState<"trash" | "permanent" | null>(null);
  const review = devCacheReview(state, host, mode === "permanent", m, formatBytes);
  if (!canScan) return null;
  return (
    <section
      data-broadcast-private
      className="space-y-3 border-t border-border/60 px-3 py-3 sm:px-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <HardDriveIcon className="size-4 text-muted-foreground" />
            {m(devCacheTitle)}
          </h3>
          <p className="text-xs text-muted-foreground">
            {result
              ? gt`${{ count: review.rows.length }} items · ${{ size: review.summary }} estimated`
              : gt`Review developer tools and caches across this host.`}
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
          {canClean && review.rows.some((e) => e.safety === "regenerable") && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                cleaner.selectSafe();
                setMode("trash");
              }}
            >
              <Trash2Icon />
              {gt`Clean safe caches`}
            </Button>
          )}
        </div>
      </div>
      {expanded && (
        <>
          <div className="flex flex-wrap gap-1.5">
            {devCacheFilters.map((filter) => (
              <Button
                key={filter}
                size="xs-pill"
                variant={filter === state.filter ? "secondary" : "outline"}
                aria-pressed={filter === state.filter}
                disabled={busy}
                onClick={() => cleaner.filter(filter)}
              >
                {m(devCacheLabels[filter])}
              </Button>
            ))}
          </div>
        </>
      )}
      {review.problem && (
        <p role="alert" className="text-xs text-warning-foreground">
          {review.problem}
        </p>
      )}
      {state.feedback && (
        <p role="status" className="wrap-anywhere text-xs">
          {state.feedback}
        </p>
      )}
      {result && !review.rows.length && (
        <p className="text-xs text-muted-foreground">{gt`No matching caches found.`}</p>
      )}
      {expanded && result && review.rows.length > 0 && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <div className="flex items-baseline gap-2">
              <strong className="text-xl tabular-nums">{review.summary}</strong>
              <span className="text-xs text-muted-foreground">{gt`estimated across ${{ count: review.rows.length }} items`}</span>
            </div>
            {canClean && (
              <div className="flex gap-1">
                {selected.size > 0 && (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={cleaner.clear}
                  >{gt`Clear selection`}</Button>
                )}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || !review.rows.some((e) => e.safety === "regenerable")}
                  onClick={cleaner.selectSafe}
                >{gt`Select all safe`}</Button>
              </div>
            )}
          </div>
          <div className="max-h-[min(68vh,42rem)] overflow-auto border-t border-border/60">
            {review.groups.map(({ category, rows }) => (
              <div key={category}>
                <h4 className="bg-muted px-3 py-1.5 text-xs font-semibold text-muted-foreground">
                  {m(devCacheLabels[category])}
                </h4>
                <div className="divide-y">
                  {rows.map((entry) => (
                    <label
                      key={entry.id}
                      className="flex items-start gap-3 px-3 py-2.5 has-checked:bg-primary/5 hover:bg-muted/30"
                    >
                      {canClean && (
                        <span className="pt-0.5">
                          <Checkbox
                            checked={selected.has(entry.id)}
                            disabled={busy}
                            aria-label={[m(entry.label), entry.detail].join(" ")}
                            onCheckedChange={() => cleaner.toggle(entry.id)}
                          />
                        </span>
                      )}
                      <span className="min-w-0 flex-1 space-y-0.5">
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
                          {m(entry.label)}
                          <Badge
                            size="sm"
                            variant={entry.safety === "review" ? "warning" : "success"}
                          >
                            {entry.safety === "review" ? gt`Review` : gt`Safe`}
                          </Badge>
                          {entry.detail && (
                            <span
                              className="wrap-anywhere text-xs font-normal text-muted-foreground"
                              dir="ltr"
                            >
                              {entry.detail}
                            </span>
                          )}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {m(entry.explanation)}
                        </span>
                      </span>
                      <span className="space-y-1 text-right text-xs tabular-nums">
                        <strong className="block">
                          {entry.sizeBytes === null ? gt`Unknown` : formatBytes(entry.sizeBytes)}
                        </strong>
                        {(entry.lastUsedAt ?? entry.lastModifiedAt) !== null && (
                          <span className="text-muted-foreground">{devCacheDate(entry, m)}</span>
                        )}
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
          {canClean && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">{gt`Docker prune and simctl actions are permanent.`}</p>
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={busy || !selected.size}
                onClick={() => setMode("trash")}
              >
                {cleaning ? <Spinner /> : <Trash2Icon />}
                {review.label}
              </Button>
            </div>
          )}
        </>
      )}
      {mode && canClean && selected.size > 0 && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setMode(null);
          }}
        >
          <DialogPopup showCloseButton={false}>
            <DialogHeader>
              <DialogTitle data-broadcast-private>{review.title}</DialogTitle>
              <DialogDescription>{review.warning}</DialogDescription>
              <ul
                className="max-h-56 space-y-2 overflow-auto rounded-md bg-muted p-3 text-xs"
                data-broadcast-private
              >
                {review.entries.map((entry) => (
                  <li className="wrap-anywhere" key={entry.id}>
                    <span dir="ltr">
                      {entry.path ?? [m(entry.label), entry.detail].join(" · ")}
                    </span>
                    {entry.safety === "review" && (
                      <p className="text-warning-foreground">{m(entry.explanation)}</p>
                    )}
                  </li>
                ))}
              </ul>
              {review.files && (
                <RadioGroup
                  aria-label={gt`File cleanup method`}
                  value={mode}
                  onValueChange={(next) => setMode(next === "permanent" ? "permanent" : "trash")}
                >
                  <label className="flex items-center gap-2 text-sm">
                    <Radio value="trash" />
                    {gt`Move files to Trash`}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <Radio value="permanent" />
                    {gt`Delete files permanently`}
                  </label>
                </RadioGroup>
              )}
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setMode(null)}>{gt`Cancel`}</Button>
              <Button
                variant={mode === "permanent" || review.managed ? "destructive" : "default"}
                onClick={() => {
                  setMode(null);
                  void cleaner.clean(selected, mode === "permanent", m);
                }}
              >
                {review.managed
                  ? gt`Confirm cleanup`
                  : mode === "permanent"
                    ? gt`Delete permanently`
                    : gt`Move to Trash`}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </section>
  );
}
