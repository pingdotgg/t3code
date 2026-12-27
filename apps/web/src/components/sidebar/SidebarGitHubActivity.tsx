import { part, plural, useGT, useLocale } from "gt-react";
import { memo, useEffect, useId, useState, type KeyboardEvent, type PointerEvent } from "react";

import { isElectron } from "../../env";
import { isLoopbackHostname } from "../../environments/primary/target";
import {
  GITHUB_ACTIVITY_LEVELS,
  useGitHubActivityEnabled,
  useGitHubActivityPalette,
} from "../../githubActivityPreferences";
import { readLocalApi } from "../../localApi";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";

/**
 * Built frontends ask the local service in scripts/custom-frontend/service.ts first, then fall
 * back to the snapshot taken at build time. The dev server answers the same-origin path itself.
 */
const GITHUB_CONTRIBUTIONS_SERVER_URL = "http://127.0.0.1:5734/github-contributions.json";
/** Matches `GITHUB_CONTRIBUTIONS_PATH` in vite/githubContributions.ts. */
const GITHUB_CONTRIBUTIONS_PATH = "/github-contributions.json";

/**
 * The local service runs on the machine that serves this page, so only the desktop app or a page
 * opened on that machine can reach it. Elsewhere 127.0.0.1 is the viewer's own machine.
 */
function contributionUrls(): ReadonlyArray<string> {
  if (!import.meta.env.PROD) return [GITHUB_CONTRIBUTIONS_PATH];
  const local = isElectron || isLoopbackHostname(window.location.hostname);
  return local
    ? [GITHUB_CONTRIBUTIONS_SERVER_URL, GITHUB_CONTRIBUTIONS_PATH]
    : [GITHUB_CONTRIBUTIONS_PATH];
}

async function fetchContributions(): Promise<Contributions | null> {
  for (const url of contributionUrls()) {
    const next = await fetch(url, { cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<Contributions>) : null))
      .catch(() => null);
    if (next !== null && Array.isArray(next.days)) return next;
  }
  return null;
}
const REFRESH_MS = 30 * 60_000;
/** A focus after a success refreshes after this long; after a failure, sooner, but not on every focus. */
const FOCUS_REFRESH_MS = REFRESH_MS / 3;
const FOCUS_RETRY_MS = 2 * 60_000;
const CELL_PX = 10;
const GAP_PX = 3;
const MIN_WEEKS = 8;

interface ContributionDay {
  readonly date: string;
  readonly count: number;
  readonly level: number;
}

interface Contributions {
  readonly login: string;
  readonly total: number;
  readonly days: ReadonlyArray<ContributionDay>;
}

function useContributions(): Contributions | null {
  const [data, setData] = useState<Contributions | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the local GitHub contributions endpoint on a timer and on window focus while mounted.
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let nextFocusLoadAt = 0;
    const load = () => {
      if (inFlight) return;
      inFlight = true;
      // With no endpoint at all (plain browsers, no snapshot), the widget just stays hidden.
      void fetchContributions().then((next) => {
        inFlight = false;
        if (cancelled) return;
        nextFocusLoadAt = Date.now() + (next === null ? FOCUS_RETRY_MS : FOCUS_REFRESH_MS);
        if (next !== null) setData(next);
      });
    };
    const onFocus = () => {
      if (Date.now() >= nextFocusLoadAt) load();
    };
    load();
    const interval = window.setInterval(load, REFRESH_MS);
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  return data;
}

/** Fits as many week columns as the sidebar's width allows, re-measured as it resizes. */
function useWeekCapacity() {
  const [weeks, setWeeks] = useState(18);
  const ref = (element: HTMLDivElement | null) => {
    if (!element) return;
    return observeResize(element, (entries) => {
      const width = entries.at(-1)?.contentRect.width ?? 0;
      if (width > 0) {
        setWeeks(
          Math.min(53, Math.max(MIN_WEEKS, Math.floor((width + GAP_PX) / (CELL_PX + GAP_PX)))),
        );
      }
    });
  };
  return { ref, weeks };
}

/** Parses GitHub's calendar date as a local date, so the weekday matches the grid row. */
function parseDay(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(year!, month! - 1, day!);
}

function GitHubMark(props: { readonly className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={props.className} fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

/** A compact contribution graph for the configured `gh` account, sized to the sidebar. */
export const SidebarGitHubActivity = memo(function SidebarGitHubActivity() {
  const [enabled] = useGitHubActivityEnabled();
  // Unmounting the graph also stops its polling.
  return enabled ? <GitHubActivityGraph /> : null;
});

function GitHubActivityGraph() {
  const gt = useGT();
  const locale = useLocale();
  const data = useContributions();
  const [palette] = useGitHubActivityPalette();
  const { ref, weeks } = useWeekCapacity();
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const detailId = useId();

  const days = data?.days ?? [];
  const firstWeekday = days.length > 0 ? parseDay(days[0]!.date).getDay() : 0;
  const totalColumns = Math.ceil((days.length + firstWeekday) / 7);
  const startColumn = Math.max(0, totalColumns - weeks);
  const visible = days.flatMap((day, index) => {
    const slot = index + firstWeekday;
    const column = Math.floor(slot / 7) - startColumn;
    return column < 0 ? [] : [{ day, column, row: slot % 7 }];
  });
  const today = days.at(-1)?.date;
  const levels = GITHUB_ACTIVITY_LEVELS[palette];
  const selectedIndex = visible.findIndex(({ day }) => day.date === selectedDate);
  const selected = selectedIndex === -1 ? null : visible[selectedIndex]!.day;

  const numberFormat = new Intl.NumberFormat(locale);
  const formatDay = (date: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, options).format(parseDay(date));

  const openProfile = () => {
    if (!data) return;
    void readLocalApi()
      ?.shell.openExternal(`https://github.com/${data.login}`)
      .catch(() => undefined);
  };

  const selectFromPoint = (event: PointerEvent<HTMLDivElement>) => {
    const cell = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>("[data-contribution-date]");
    if (cell && event.currentTarget.contains(cell)) {
      setSelectedDate(cell.dataset.contributionDate ?? null);
    }
  };

  // Columns are weeks and rows are weekdays, so left and right step a week, up and down a day.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (visible.length === 0) return;
    const last = visible.length - 1;
    const step: Record<string, number> = {
      ArrowLeft: -7,
      ArrowRight: 7,
      ArrowUp: -1,
      ArrowDown: 1,
    };
    let to: number;
    // The first arrow press lands on the latest day.
    if (event.key in step) to = selectedIndex === -1 ? last : selectedIndex + step[event.key]!;
    else if (event.key === "Home") to = 0;
    else if (event.key === "End") to = last;
    else if (event.key === "Escape" && selectedDate !== null) {
      event.preventDefault();
      setSelectedDate(null);
      return;
    } else return;
    event.preventDefault();
    setSelectedDate(visible[Math.min(last, Math.max(0, to))]!.day.date);
  };

  const windowTotal = visible.reduce((sum, { day }) => sum + day.count, 0);
  const windowStart = visible[0]?.day.date;
  const detail = selected
    ? gt`${{ date: formatDay(selected.date, { weekday: "short", month: "short", day: "numeric" }) }}: ${plural(
        { count: selected.count },
        {
          one: part`${{ formattedCount: numberFormat.format(selected.count) }} contribution`,
          other: part`${{ formattedCount: numberFormat.format(selected.count) }} contributions`,
        },
      )}`
    : windowStart
      ? gt`${{ formattedCount: numberFormat.format(windowTotal) }} since ${{ date: formatDay(windowStart, { month: "short", day: "numeric" }) }}`
      : null;

  return (
    <div
      ref={ref}
      className={cn(
        "mx-(--sidebar-row-content-inset) flex flex-col gap-2 transition-opacity duration-300 motion-reduce:transition-none group-data-[collapsible=icon]:hidden",
        data ? "opacity-100" : "pointer-events-none h-0 overflow-hidden opacity-0",
      )}
    >
      {data ? (
        <>
          <button
            type="button"
            onClick={openProfile}
            aria-label={gt`Open ${{ login: data.login }} on GitHub`}
            className="group/gh flex h-4 min-w-0 items-center gap-1.5 rounded-xs text-xs leading-none text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:text-sidebar-foreground"
          >
            <GitHubMark className="size-3 shrink-0" />
            <span className="min-w-0 truncate">{data.login}</span>
            <span className="ms-auto shrink-0 tabular-nums">
              {gt`${{ formattedTotal: numberFormat.format(data.total) }} in the past year`}
            </span>
          </button>
          {/* Hover, a tap or drag on touch, or the arrow keys pick a day for the line below. */}
          <div
            role="group"
            tabIndex={0}
            aria-label={gt`GitHub contributions by day. Use the arrow keys to inspect a day.`}
            aria-describedby={detail ? detailId : undefined}
            className="group/graph grid touch-pan-y outline-none"
            style={{
              gridTemplateColumns: `repeat(${weeks}, minmax(0, 1fr))`,
              gridTemplateRows: "repeat(7, auto)",
              gap: GAP_PX,
            }}
            onKeyDown={handleKeyDown}
            // Focus picks the latest day, whose ring then shows where the keys move from.
            onFocus={() =>
              setSelectedDate((current) => current ?? visible.at(-1)?.day.date ?? null)
            }
            onBlur={() => setSelectedDate(null)}
            onPointerDown={selectFromPoint}
            onPointerMove={selectFromPoint}
            onPointerLeave={(event) => {
              // A tap on touch keeps its day in view once the finger lifts.
              if (event.pointerType === "mouse") setSelectedDate(null);
            }}
          >
            {visible.map(({ day, column, row }) => (
              <span
                key={day.date}
                aria-hidden
                data-contribution-date={day.date}
                className={cn(
                  "aspect-square rounded-xs transition-[background-color,box-shadow] duration-150 motion-reduce:transition-none",
                  selected?.date === day.date
                    ? "ring-1 ring-sidebar-foreground/70 group-focus-visible/graph:ring-2 group-focus-visible/graph:ring-inset group-focus-visible/graph:ring-ring"
                    : day.date === today && "ring-1 ring-sidebar-foreground/30",
                )}
                style={{
                  gridColumn: column + 1,
                  gridRow: row + 1,
                  backgroundColor: levels[day.level] ?? levels[0],
                }}
              />
            ))}
          </div>
          {detail ? (
            <p
              id={detailId}
              aria-live="polite"
              className="h-3 truncate text-2xs leading-none text-sidebar-muted-foreground tabular-nums"
            >
              {detail}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
