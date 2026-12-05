import { minuteTickToEpochMs } from "@t3tools/client-runtime/clock";
import {
  buildWorklogWindowRange,
  shiftWorklogAnchorMs,
  type WorklogDayHeaderDescriptor,
  type WorklogViewMode,
} from "@t3tools/client-runtime/state/worklog";
import type {
  EnvironmentId,
  WorklogFilter,
  WorklogSource,
  WorklogThreadRole,
} from "@t3tools/contracts";
import {
  getLocalDateTimeParts,
  type MergedWorklogCoreBlock,
  type WorklogDaySlice,
} from "@t3tools/shared/worklogGrouping.core";
import { getAgentShortCode } from "@t3tools/shared/worklogLayout.core";
import { createFileRoute } from "@tanstack/react-router";
import { useGT, useLocale } from "gt-react";
import {
  BarChart3Icon,
  CalendarIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FilterIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Separator } from "~/components/ui/separator";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { WorklogCalendarGrid } from "~/components/worklog/WorklogCalendarGrid";
import {
  WorklogBlockDetail,
  WorklogIcalDialog,
  WorklogStatsDialog,
} from "~/components/worklog/WorklogDetailAndStats";
import { WorklogMonthGrid } from "~/components/worklog/WorklogMonthGrid";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { useNowMinute } from "~/hooks/useNowMinute";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useMultiEnvironmentWorklog, useWorklogIcalFeeds } from "~/state/worklog";

type GapOption = "raw" | "0" | "5" | "15";

const PROVIDER_FILTER_OPTIONS = [
  "codex",
  "claudeAgent",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "kiro",
] as const;

const SOURCE_OPTIONS: ReadonlyArray<WorklogSource> = ["t3_run", "imported_cli"];
const ROLE_OPTIONS: ReadonlyArray<WorklogThreadRole> = ["pm", "worker", "standard"];

function toggleStringItem<T extends string>(list: ReadonlyArray<T>, item: T): ReadonlyArray<T> {
  return list.includes(item) ? list.filter((v) => v !== item) : [...list, item];
}

function formatRangeHeader(
  days: ReadonlyArray<{ readonly year: number; readonly month: number; readonly day: number }>,
  locale: string,
  viewMode?: WorklogViewMode,
): string {
  const first = days[0];
  const last = days[days.length - 1];
  if (!first || !last) return "";
  const firstDate = new Date(Date.UTC(first.year, first.month - 1, first.day));
  if (viewMode === "month") {
    return new Intl.DateTimeFormat(locale, {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(firstDate);
  }
  const formatter = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  if (days.length === 1) {
    return formatter.format(firstDate);
  }
  const lastDate = new Date(Date.UTC(last.year, last.month - 1, last.day, 12, 0, 0, 0));
  return `${formatter.format(firstDate)} - ${formatter.format(lastDate)}`;
}

function formatWorklogListTime(ms: number, timeZone: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
}

function resolveClientTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function WorklogCalendarPage() {
  const gt = useGT();
  const locale = useLocale() || "en-US";
  const isMobile = useMediaQuery("max-md");
  const nowMs = minuteTickToEpochMs(useNowMinute());
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { backfill } = useWorklogIcalFeeds(primaryEnvironmentId);

  const timeZone = resolveClientTimeZone();

  const [viewModeOverride, setViewModeOverride] = useState<WorklogViewMode | null>(null);
  const viewMode = viewModeOverride ?? (isMobile ? "day" : "week");
  const [anchorMs, setAnchorMs] = useState(nowMs);
  const [gapOption, setGapOption] = useState<GapOption>("5");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedProviders, setSelectedProviders] = useState<ReadonlyArray<string>>([]);
  const [selectedSources, setSelectedSources] = useState<ReadonlyArray<WorklogSource>>([]);
  const [selectedRoles, setSelectedRoles] = useState<ReadonlyArray<WorklogThreadRole>>([]);
  const [selectedEnvIds, setSelectedEnvIds] = useState<ReadonlyArray<EnvironmentId>>([]);

  const [selection, setSelection] = useState<{
    readonly range: string;
    readonly dayKey: string;
    readonly sliceId: string | null;
    readonly detailOpen: boolean;
  } | null>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const [icalOpen, setIcalOpen] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const dayToggleRef = useRef<HTMLButtonElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const openerRef = useRef<{ element: HTMLButtonElement; scrollTop: number } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Move DOM focus and scroll to the selected detail after it mounts, including stacked layouts.
  useLayoutEffect(() => {
    if (!selection?.detailOpen) return;
    detailRef.current?.focus({ preventScroll: true });
    detailRef.current?.scrollIntoView({ block: "nearest" });
  }, [selection]);

  const windowRange = buildWorklogWindowRange({ anchorMs, viewMode, timeZone });

  const search = searchQuery.trim();
  const filter: WorklogFilter = {
    since: windowRange.sinceIso,
    until: windowRange.untilIso,
    ...(selectedEnvIds.length > 0 ? { environmentIds: selectedEnvIds } : {}),
    ...(selectedProviders.length > 0
      ? { providers: selectedProviders as WorklogFilter["providers"] }
      : {}),
    ...(selectedSources.length > 0 ? { sources: selectedSources } : {}),
    ...(selectedRoles.length > 0 ? { threadRoles: selectedRoles } : {}),
    ...(search ? { searchQuery: search } : {}),
  };

  const mode = gapOption === "raw" ? "raw" : "merged";
  const gapToleranceMinutes =
    gapOption === "raw" ? null : gapOption === "0" ? 0 : gapOption === "15" ? 15 : 5;

  const worklog = useMultiEnvironmentWorklog({
    since: windowRange.sinceIso,
    until: windowRange.untilIso,
    timeZone,
    mode,
    gapToleranceMinutes,
    filter,
  });

  const blocksById = new Map<string, MergedWorklogCoreBlock>();
  for (const block of worklog.merged.blocks) {
    blocksById.set(block.id, block);
  }

  const environmentLabels = new Map<string, string>();
  for (const env of worklog.environmentStatuses) {
    environmentLabels.set(env.environmentId, env.label);
  }

  const rangeKey = `${windowRange.sinceIso}/${windowRange.untilIso}`;
  const anchorDayKey = getLocalDateTimeParts(anchorMs, timeZone).dayKey;
  const selectedDay =
    windowRange.days.find(
      (day) => selection?.range === rangeKey && day.dayKey === selection.dayKey,
    ) ??
    windowRange.days.find((day) => day.dayKey === anchorDayKey) ??
    windowRange.days[0];
  const dayItems = selectedDay ? (worklog.merged.dayLayouts[selectedDay.dayKey] ?? []) : [];
  const selectedItem =
    selection?.range === rangeKey
      ? dayItems.find((item) => item.slice.sliceId === selection.sliceId)
      : undefined;
  const selectedSlice = selectedItem?.slice ?? null;
  const selectedBlock = selectedSlice ? (blocksById.get(selectedSlice.blockId) ?? null) : null;
  const shiftRange = (direction: -1 | 1) => {
    setAnchorMs((current) => shiftWorklogAnchorMs(current, direction, viewMode, timeZone));
  };
  const openDay = (day: WorklogDayHeaderDescriptor) => {
    setAnchorMs((day.dayStartMs + day.dayEndMs) / 2);
    setSelection(null);
    setViewModeOverride("day");
    dayToggleRef.current?.focus();
  };
  const selectSlice = (slice: WorklogDaySlice, opener: HTMLButtonElement) => {
    openerRef.current = { element: opener, scrollTop: pageRef.current?.scrollTop ?? 0 };
    setSelection({
      range: rangeKey,
      dayKey: slice.dayKey,
      sliceId: slice.sliceId,
      detailOpen: true,
    });
  };
  const closeDetail = () => {
    setSelection(selection ? { ...selection, detailOpen: false } : null);
    const opener = openerRef.current;
    if (!opener?.element.isConnected) return;
    if (pageRef.current) pageRef.current.scrollTop = opener.scrollTop;
    opener.element.focus({ preventScroll: true });
  };

  const activeFilterCount =
    selectedProviders.length +
    selectedSources.length +
    selectedRoles.length +
    selectedEnvIds.length +
    (searchQuery.trim().length > 0 ? 1 : 0);

  const handleBackfill = async () => {
    if (!primaryEnvironmentId || backfilling) return;
    setBackfilling(true);
    await backfill(primaryEnvironmentId);
    worklog.refresh();
    setBackfilling(false);
  };

  return (
    <div
      ref={pageRef}
      className="@container/worklog flex h-full min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3 max-md:pb-20 sm:p-4"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1">
            <Button
              aria-label={gt("Previous range")}
              size="icon-sm"
              variant="outline"
              onClick={() => shiftRange(-1)}
            >
              <ChevronLeftIcon className="size-4" />
            </Button>
            <Button
              aria-label={gt("Next range")}
              size="icon-sm"
              variant="outline"
              onClick={() => shiftRange(1)}
            >
              <ChevronRightIcon className="size-4" />
            </Button>
          </div>

          <Button size="sm" variant="outline" onClick={() => setAnchorMs(nowMs)}>
            {gt("Latest")}
          </Button>

          <h1 className="text-sm font-semibold sm:text-base">
            {formatRangeHeader(windowRange.days, locale, viewMode)}
          </h1>

          {worklog.isPending ? (
            <Badge variant="outline">{gt("Loading...")}</Badge>
          ) : worklog.isPartial ? (
            <Badge variant="secondary">{gt("Syncing PCs...")}</Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            value={[viewMode]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "week" || next === "day" || next === "month") {
                setViewModeOverride(next);
              }
            }}
          >
            <Toggle value="month">{gt("Month")}</Toggle>
            <Toggle value="week">{gt("Week")}</Toggle>
            <Toggle ref={dayToggleRef} value="day">
              {gt("Day")}
            </Toggle>
          </ToggleGroup>

          <Popover>
            <PopoverTrigger
              render={
                <Button size="sm" variant="outline">
                  <FilterIcon className="size-3.5" />
                  <span>{gt("Filter")}</span>
                  {activeFilterCount > 0 ? (
                    <Badge size="sm" variant="secondary">
                      {activeFilterCount}
                    </Badge>
                  ) : null}
                </Button>
              }
            />
            <PopoverPopup align="end" width="lg">
              <div className="space-y-3 text-sm">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">
                    {gt("Search Title or Project")}
                  </div>
                  <Input
                    placeholder={gt("Search...")}
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">
                    {gt("Block Merging")}
                  </div>
                  <ToggleGroup
                    value={[gapOption]}
                    onValueChange={(values) => {
                      const next = values[0];
                      if (next === "raw" || next === "0" || next === "5" || next === "15") {
                        setGapOption(next);
                      }
                    }}
                  >
                    <Toggle value="raw">{gt("Raw")}</Toggle>
                    <Toggle value="0">{gt("0m")}</Toggle>
                    <Toggle value="5">{gt("5m")}</Toggle>
                    <Toggle value="15">{gt("15m")}</Toggle>
                  </ToggleGroup>
                </div>

                <Separator />

                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">{gt("Agents")}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {PROVIDER_FILTER_OPTIONS.map((provider) => {
                      const active = selectedProviders.includes(provider);
                      return (
                        <Button
                          key={provider}
                          size="xs"
                          variant={active ? "default" : "outline"}
                          onClick={() =>
                            setSelectedProviders(toggleStringItem(selectedProviders, provider))
                          }
                        >
                          {`[${getAgentShortCode(provider)}] ${provider}`}
                        </Button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">{gt("Source")}</div>
                    {SOURCE_OPTIONS.map((source) => (
                      <label
                        key={source}
                        className="flex cursor-pointer items-center gap-2 text-xs"
                      >
                        <Checkbox
                          checked={selectedSources.includes(source)}
                          onCheckedChange={() =>
                            setSelectedSources(toggleStringItem(selectedSources, source))
                          }
                        />
                        <span>{source === "t3_run" ? gt("T3 Run") : gt("Imported CLI")}</span>
                      </label>
                    ))}
                  </div>

                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">{gt("Role")}</div>
                    {ROLE_OPTIONS.map((role) => (
                      <label key={role} className="flex cursor-pointer items-center gap-2 text-xs">
                        <Checkbox
                          checked={selectedRoles.includes(role)}
                          onCheckedChange={() =>
                            setSelectedRoles(toggleStringItem(selectedRoles, role))
                          }
                        />
                        <span>{role}</span>
                      </label>
                    ))}
                  </div>
                </div>

                {worklog.environmentStatuses.length > 1 ? (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">
                      {gt("Environments")}
                    </div>
                    <div className="space-y-1">
                      {worklog.environmentStatuses.map((env) => (
                        <label
                          key={env.environmentId}
                          className="flex cursor-pointer items-center gap-2 text-xs"
                        >
                          <Checkbox
                            checked={selectedEnvIds.includes(env.environmentId)}
                            onCheckedChange={() =>
                              setSelectedEnvIds(toggleStringItem(selectedEnvIds, env.environmentId))
                            }
                          />
                          <span className="truncate">{env.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                ) : null}

                <Separator />

                <div className="flex items-center justify-between gap-2">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setSearchQuery("");
                      setSelectedProviders([]);
                      setSelectedSources([]);
                      setSelectedRoles([]);
                      setSelectedEnvIds([]);
                    }}
                  >
                    {gt("Reset")}
                  </Button>
                  <Button
                    disabled={!primaryEnvironmentId || backfilling}
                    size="xs"
                    variant="outline"
                    onClick={() => void handleBackfill()}
                  >
                    <RefreshCwIcon className="size-3.5" />
                    {backfilling ? gt("Backfilling...") : gt("Backfill History")}
                  </Button>
                </div>
              </div>
            </PopoverPopup>
          </Popover>

          <Button size="sm" variant="outline" onClick={() => setStatsOpen(true)}>
            <BarChart3Icon className="size-3.5" />
            <span>{gt("Stats")}</span>
          </Button>

          <Button size="sm" variant="outline" onClick={() => setIcalOpen(true)}>
            <CalendarIcon className="size-3.5" />
            <span>{gt("iCal")}</span>
          </Button>
        </div>
      </header>

      {viewMode === "month" ? (
        <WorklogMonthGrid
          days={windowRange.days}
          dailySummaries={worklog.merged.dailySummaries}
          todayDayKey={getLocalDateTimeParts(nowMs, timeZone).dayKey}
          onSelectDay={openDay}
        />
      ) : (
        <div className="flex min-h-0 flex-none flex-col gap-3 @min-[67rem]/worklog:flex-1 @min-[67rem]/worklog:flex-row">
          <div className="flex h-[28rem] min-w-0 flex-col @min-[67rem]/worklog:h-auto @min-[67rem]/worklog:flex-1">
            <WorklogCalendarGrid
              dailySummaries={worklog.merged.dailySummaries}
              dayLayouts={worklog.merged.dayLayouts}
              days={windowRange.days}
              nowMs={nowMs}
              selectedBlockId={selectedSlice?.blockId ?? null}
              selectedDayKey={selectedDay?.dayKey ?? null}
              timeZone={timeZone}
              onSelectDay={(dayKey) => {
                if (dayKey !== selectedDay?.dayKey) {
                  setSelection({ range: rangeKey, dayKey, sliceId: null, detailOpen: false });
                }
              }}
              onSelectSlice={selectSlice}
              onShiftRange={shiftRange}
            />
          </div>
          <aside className="flex h-[36rem] min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card @min-[67rem]/worklog:h-auto @min-[67rem]/worklog:w-96 @min-[67rem]/worklog:shrink-0">
            <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border p-3">
              <h2 className="text-sm font-semibold">
                {selectedDay ? formatRangeHeader([selectedDay], locale) : gt("Day")}
              </h2>
              <span className="text-xs text-muted-foreground tabular-nums">{dayItems.length}</span>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {dayItems.length === 0 ? (
                <p className="p-2 text-sm text-muted-foreground">{gt("No daily records.")}</p>
              ) : (
                <ul className="space-y-1">
                  {dayItems.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        aria-pressed={selectedSlice?.sliceId === item.slice.sliceId}
                        onClick={(event) => selectSlice(item.slice, event.currentTarget)}
                        className={cn(
                          "flex w-full cursor-pointer flex-col gap-1 rounded-md border border-transparent p-2 text-left text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                          selectedSlice?.sliceId === item.slice.sliceId && "border-ring bg-accent",
                        )}
                      >
                        <span className="text-xs font-medium break-words text-muted-foreground">
                          {item.slice.projectTitle ??
                            item.slice.projectId ??
                            gt("Unassigned project")}
                        </span>
                        <span className="break-words">{item.slice.title}</span>
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {`[${item.shortCode}] ${formatWorklogListTime(item.slice.sliceStartMs, timeZone, locale)} – ${formatWorklogListTime(item.slice.sliceEndMs, timeZone, locale)}`}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {selectedSlice && selection?.detailOpen ? (
              <WorklogBlockDetail
                key={selectedSlice.sliceId}
                ref={detailRef}
                block={selectedBlock}
                environmentLabels={environmentLabels}
                slice={selectedSlice}
                timeZone={timeZone}
                onClose={closeDetail}
              />
            ) : null}
          </aside>
        </div>
      )}

      <WorklogStatsDialog
        open={statsOpen}
        stats={worklog.merged.stats}
        onOpenChange={setStatsOpen}
      />

      <WorklogIcalDialog
        blocks={worklog.merged.blocks}
        defaultEnvironmentId={primaryEnvironmentId}
        environments={worklog.environmentStatuses}
        nowMs={nowMs}
        open={icalOpen}
        timeZone={timeZone}
        onOpenChange={setIcalOpen}
      />
    </div>
  );
}

export const Route = createFileRoute("/_chat/worklog")({
  component: WorklogCalendarPage,
});
