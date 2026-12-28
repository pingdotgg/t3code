import { useAtomValue } from "@effect/atom-react";
import {
  type createDevCacheCleaner,
  devCacheReview,
  devCacheTitle,
} from "@t3tools/client-runtime/hostDevCaches";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import {
  HardDriveIcon,
  ChevronDownIcon,
  Trash2Icon,
  ChevronRightIcon,
  HammerIcon,
  SmartphoneIcon,
  TabletSmartphoneIcon,
  LayersIcon,
  PackageIcon,
  CodeXmlIcon,
  TerminalIcon,
  BotIcon,
  ContainerIcon,
  InfoIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { formatBytes } from "../../lib/formatBytes";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../ui/collapsible";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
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
            <ChevronDownIcon className={expanded ? "rotate-180" : undefined} />
          </Button>
          {canClean && selected.size > 0 && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={cleaner.clear}
            >{gt`Clear selection`}</Button>
          )}
          {canClean &&
            selected.size === 0 &&
            review.rows.some((e) => e.safety === "regenerable") && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  cleaner.selectSafe();
                  if (!expanded) setMode("trash");
                }}
              >
                {expanded ? gt`Select all safe` : gt`Clean safe caches`}
              </Button>
            )}
          {canClean && selected.size > 0 && (
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={busy}
              onClick={() => setMode("trash")}
            >
              {cleaning ? <Spinner /> : <Trash2Icon />}
              {review.label}
            </Button>
          )}
        </div>
      </div>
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
        <div className="divide-y divide-border/60 rounded-xl border border-border/70">
          {review.groups.map((group) => {
            const Icon = categoryIcons[group.category];
            return (
              <Collapsible key={group.category}>
                <CollapsibleTrigger className="group flex w-full items-center gap-2.5 rounded-lg px-3 py-3 text-start text-sm hover:bg-muted/40">
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground group-aria-expanded:rotate-90 rtl:-scale-x-100" />
                  <Icon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 grow font-medium">{group.label}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{group.count}</span>
                  <span
                    className="hidden h-1.5 w-1/5 overflow-hidden rounded-full bg-muted sm:block"
                    aria-hidden
                  >
                    <span
                      className="block h-full rounded-full bg-info"
                      style={{ width: (group.bytes / Math.max(1, review.totalBytes)) * 100 + "%" }}
                    />
                  </span>
                  <span className="min-w-20 text-end text-xs font-semibold tabular-nums">
                    {group.size}
                  </span>
                </CollapsibleTrigger>
                <CollapsiblePanel animate={false}>
                  <div className="ms-4 me-2 mb-3 space-y-1 border-s border-border ps-2 sm:ms-7 sm:me-3 sm:ps-3">
                    {canClean && group.canSelectSafe && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || selected.size >= 500}
                        onClick={() => cleaner.selectSafe(group.category)}
                      >{gt`Select safe`}</Button>
                    )}
                    {group.branches.map((branch) => (
                      <CacheBranch
                        key={branch.key}
                        branch={branch}
                        busy={busy}
                        canClean={canClean}
                        cleaner={cleaner}
                        selected={selected}
                      />
                    ))}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            );
          })}
        </div>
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
                {review.confirmations.map(({ label, targets, warning }) => (
                  <li className="space-y-1 wrap-anywhere" key={targets[0]!.id}>
                    <strong>{label}</strong>
                    {targets.map(({ id, target }) => (
                      <div key={id} dir="ltr">
                        {target}
                      </div>
                    ))}
                    {warning && <p className="text-warning-foreground">{warning}</p>}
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

const categoryIcons = {
  xcode: HammerIcon,
  simulators: SmartphoneIcon,
  android: TabletSmartphoneIcon,
  flutter: LayersIcon,
  node: PackageIcon,
  languages: CodeXmlIcon,
  "ai-tools": TerminalIcon,
  "ai-clis": BotIcon,
  docker: ContainerIcon,
};

function CacheBranch({
  branch,
  busy,
  canClean,
  cleaner,
  selected,
}: {
  branch: ReturnType<typeof devCacheReview>["groups"][number]["branches"][number];
  busy: boolean;
  canClean: boolean;
  cleaner: ReturnType<typeof createDevCacheCleaner>;
  selected: ReadonlySet<string>;
}) {
  const gt = useGT();
  const multiple = branch.entries.length > 1;
  const badge = (
    <Badge size="sm" variant={branch.review ? "warning" : "success"}>
      {branch.status}
    </Badge>
  );
  const rows = branch.entries.map(({ entry, name, info, size, date }) => (
    <div key={entry.id} className="rounded-md px-2 py-2 has-checked:bg-primary/5 hover:bg-muted/30">
      <div className="flex items-start gap-2">
        <label className="flex min-w-0 flex-1 items-start gap-2.5">
          {canClean && (
            <span className="pt-0.5">
              <Checkbox
                checked={selected.has(entry.id)}
                disabled={busy}
                aria-label={name}
                onCheckedChange={() => cleaner.toggle(entry.id)}
              />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2 text-sm">
              <bdi className="wrap-anywhere">{name}</bdi>
              {!multiple && badge}
            </span>
            {!multiple && (
              <span className="mt-1 block text-xs text-muted-foreground">{branch.warning}</span>
            )}
            {date && <span className="block text-xs text-muted-foreground">{date}</span>}
          </span>
        </label>
        {info && (
          <Popover>
            <PopoverTrigger
              render={
                <Button variant="ghost" size="icon-xs" aria-label={gt`Details for ${{ name }}`} />
              }
            >
              <InfoIcon />
            </PopoverTrigger>
            <PopoverPopup>
              <p dir="ltr" data-broadcast-private className="font-mono text-xs wrap-anywhere">
                {info}
              </p>
            </PopoverPopup>
          </Popover>
        )}
        <span className="min-w-16 pt-0.5 text-end text-xs font-medium tabular-nums">{size}</span>
      </div>
    </div>
  ));
  if (!multiple) return rows;
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex w-full items-center gap-2 rounded-md px-2 py-2 text-start hover:bg-muted/40">
        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground group-aria-expanded:rotate-90 rtl:-scale-x-100" />
        <span className="flex min-w-0 grow flex-wrap items-center gap-2 text-sm font-medium">
          {branch.label}
          <span className="text-xs text-muted-foreground">{branch.count}</span>
          {badge}
        </span>
        <span className="text-xs font-semibold tabular-nums">{branch.size}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        <div className="ms-3 border-s border-border ps-2">
          <p className="px-2 pt-1 pb-2 text-xs text-muted-foreground">{branch.warning}</p>
          {rows}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
