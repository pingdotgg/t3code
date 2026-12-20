import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type {
  BackgroundBooleanState,
  ResourceAttributionEntry,
  ResourceTelemetryAggregate,
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryBucket,
  ResourceTelemetryIoSemantics,
  ResourceTelemetryProcess,
  ResourceTelemetryProcessCategory,
  ResourceTelemetryProcessSummary,
  ResourceTelemetrySnapshot,
  ResourceTelemetrySourceHealth,
  ResourceTelemetrySourceStatus,
  ServerProcessSignal,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { msg, plural, part } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import {
  Activity,
  Battery,
  ChevronDown,
  ChevronRight,
  Cpu,
  Database,
  Gauge,
  HardDrive,
  MemoryStick,
  RefreshCw,
  TriangleAlert,
} from "lucide";

import {
  Button,
  LucideIcon,
  PlainButton,
  SegmentedControl,
  VirtualList,
  Tooltip,
} from "../../ui/index.ts";
import type { LucideIconNode } from "../../ui/index.ts";
import {
  formatBytes,
  formatCpuPercent,
  formatCpuTime,
  formatDurationMicros,
  formatDurationSeconds,
  formatFixed,
  formatHistoryWindowLabel,
  formatRate,
} from "./DataFormat.ts";
import { formatRelativeTime } from "../../lib/time.ts";

// apps/web's ResourceTelemetryDiagnostics.tsx (+ .logic.ts) as view functions; class strings and
// copy are copied from there. Tooltips are native `title`s.

export const cn = (...tokens: ReadonlyArray<string | false | null | undefined>) =>
  tokens.filter((token): token is string => typeof token === "string" && token !== "").join(" ");

/** A translated phrase with its `{time}` drawn in mono digits, as apps/web wraps its `<Var>`. */
export const withMonoTime = <M>(
  h: Html.H<M>,
  translate: (time: string) => string,
  time: string,
) => {
  const [before = "", after = ""] = translate("\u0000").split("\u0000");
  return [before, h.span.class("font-mono tabular-nums").children(time), after];
};

export const icon = <M>(h: Html.H<M>, node: LucideIconNode, className: string) =>
  LucideIcon(h, node).attr("class", `pointer-events-none shrink-0 ${className}`);

export const TIMELINE_WINDOWS = [
  { windowMs: 5 * 60_000, bucketMs: 15_000 },
  { windowMs: 15 * 60_000, bucketMs: 30_000 },
  { windowMs: 30 * 60_000, bucketMs: 60_000 },
  { windowMs: 60 * 60_000, bucketMs: 2 * 60_000 },
] as const;

function formatSamplingStatus(intervalMs: number, m: Messages): string {
  // The server reports 0 while the native monitor is idle and samples only on request.
  if (intervalMs <= 0) return m(msg("Sampling on demand"));
  if (intervalMs < 1_000) {
    return m(msg`Sampling every ${{ ms: Math.round(intervalMs) }} ms`);
  }
  const seconds = intervalMs / 1_000;
  return m(
    msg`${plural({ count: seconds }, { one: part`Sampling every ${{ seconds: seconds.toLocaleString(undefined, { maximumFractionDigits: 1 }) }} second`, other: part`Sampling every ${{ seconds: seconds.toLocaleString(undefined, { maximumFractionDigits: 1 }) }} seconds` })}`,
  );
}

export function processIdentityKey(process: Pick<ResourceTelemetryProcess, "identity">): string {
  return `${process.identity.pid}:${process.identity.startTimeMs}`;
}

function visibleResourceTelemetryProcesses(
  processes: ReadonlyArray<ResourceTelemetryProcess>,
  collapsed: ReadonlySet<string>,
): ReadonlyArray<ResourceTelemetryProcess> {
  const childrenByParent = new Map<number, ResourceTelemetryProcess[]>();
  for (const process of processes) {
    const children = childrenByParent.get(process.ppid) ?? [];
    children.push(process);
    childrenByParent.set(process.ppid, children);
  }
  const hidden = new Set<string>();
  const hideDescendants = (pid: number): void => {
    for (const child of childrenByParent.get(pid) ?? []) {
      // Depth 0 rows are their own roots, e.g. the server launched by Electron main.
      if (child.depth === 0) continue;
      const key = processIdentityKey(child);
      if (hidden.has(key)) continue;
      hidden.add(key);
      hideDescendants(child.identity.pid);
    }
  };
  for (const process of processes) {
    if (collapsed.has(processIdentityKey(process))) hideDescendants(process.identity.pid);
  }
  return processes.filter((process) => !hidden.has(processIdentityKey(process)));
}

export function shouldShowResourceMonitorRetry(input: {
  readonly nativeStatus: ResourceTelemetrySourceStatus | null;
  readonly error: string | null;
}): boolean {
  return (
    (input.nativeStatus === null && input.error !== null) ||
    input.nativeStatus === "degraded" ||
    input.nativeStatus === "unavailable" ||
    input.nativeStatus === "stopped"
  );
}

function resourceHistoryBarHeight(value: number, max: number, minimumVisiblePercent: number) {
  if (value <= 0) return 0;
  return Math.max(minimumVisiblePercent, (value / Math.max(1, max)) * 100);
}

function processName(process: Pick<ResourceTelemetryProcess, "command" | "name">): string {
  if (process.name.trim()) return process.name;
  const firstToken = process.command.trim().split(/\s+/)[0] ?? process.command;
  const normalized = firstToken.replace(/^['"]|['"]$/g, "");
  return normalized.split(/[\\/]/).findLast((segment) => segment.length > 0) ?? normalized;
}

function categoryLabel(category: ResourceTelemetryProcessCategory, m: Messages): string {
  switch (category) {
    case "server":
      return m(msg("Server"));
    case "server-child":
      return m(msg("Backend child"));
    case "provider-root":
      return m(msg("Provider"));
    case "terminal-root":
      return m(msg("Terminal"));
    case "electron-main":
      return m(msg("Electron main"));
    case "electron-renderer":
      return m(msg("Renderer"));
    case "electron-gpu":
      return "GPU";
    case "electron-utility":
      return m(msg("Electron utility"));
    case "resource-monitor":
      return m(msg("Monitor"));
    case "unknown-t3":
      return m(msg("T3 process"));
  }
}

function categoryDotClass(category: ResourceTelemetryProcessCategory): string {
  if (category === "resource-monitor") return "bg-warning";
  if (category.startsWith("electron-")) return "bg-info";
  if (category === "server") return "bg-violet-500";
  return "bg-success";
}

function ioSemanticsLabel(semantics: ResourceTelemetryIoSemantics, m: Messages): string {
  switch (semantics) {
    case "storage":
      return m(msg("Storage bytes"));
    case "logical":
      return m(msg("Logical bytes"));
    case "all-io":
      return m(msg("All I/O bytes"));
    case "unavailable":
      return m(msg("Unavailable"));
  }
}

function booleanStateLabel(
  value: BackgroundBooleanState,
  labels: { readonly true: string; readonly false: string },
  m: Messages,
): string {
  if (value === "true") return labels.true;
  if (value === "false") return labels.false;
  return m(msg("Unknown"));
}

function canSignalProcess(process: ResourceTelemetryProcess): boolean {
  return (
    process.category === "server-child" ||
    process.category === "provider-root" ||
    process.category === "terminal-root"
  );
}

/** A settings section with apps/web's optional title icon, which ui's Settings.Section lacks. */
export const IconSection = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly icon?: View.Input<M> | undefined;
    readonly headerAction?: View.Input<M> | undefined;
    readonly children: C;
  },
) =>
  h.section
    .attr("aria-label", options.title)
    .attr("data-slot", "settings-section")
    .class("space-y-2.5")
    .children(
      h.div
        .class("flex min-h-7 flex-wrap items-start justify-between gap-x-4 gap-y-1 px-3 sm:px-4")
        .children(
          h.div
            .class("flex min-w-0 items-center gap-1")
            .children(
              h.h2
                .class("flex min-h-7 items-center gap-2 text-base font-semibold text-foreground")
                .children(options.icon ?? null, options.title),
            ),
          options.headerAction === undefined || options.headerAction === null
            ? null
            : h.div
                .class("flex min-h-7 min-w-7 items-center justify-end")
                .children(options.headerAction),
        ),
      h.div
        .attr("data-slot", "settings-group")
        .class(
          "relative overflow-visible text-foreground rounded-xl border border-border/60 bg-card/40 shadow-xs/5 *:not-first:border-t *:not-first:border-border/50",
        )
        .children(options.children),
    );

/** apps/web's RefreshIcon: spins only while a refresh is pending. */
export const refreshIcon = <M>(h: Html.H<M>, refreshing: boolean, className = "size-3") =>
  icon(h, RefreshCw, cn(className, refreshing && "motion-safe:animate-spin"));

export const ErrorBanner = <M>(h: Html.H<M>, message: string, border: "border-t" | "border-b") =>
  h.div
    .class(
      cn(
        "flex items-start gap-2 border-destructive/20 bg-destructive/5 px-4 py-3 text-xs text-destructive sm:px-5",
        border,
      ),
    )
    .children(icon(h, TriangleAlert, "size-3.5 h-lh shrink-0"), h.span.children(message));

/** INT and KILL as apps/web's ProcessSignalActions (InlineButton look). */
export const ProcessSignalActions = <M>(
  h: Html.H<M>,
  options: {
    readonly disabled: boolean;
    readonly onSignal: (signal: ServerProcessSignal) => M;
    readonly m: Messages;
    /** Unique among the rows, as each button's tooltip is a keyed child. */
    readonly rowKey: string;
  },
) => {
  const inline =
    "inline-flex shrink-0 cursor-pointer items-center gap-0.5 font-medium underline-offset-2 [text-align:var(--inline-button-text-align,center)] [white-space:var(--inline-button-white-space,nowrap)] hover:underline focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-64";
  const action = (signal: ServerProcessSignal, short: string, tone: string) =>
    Tooltip.Trigger(h, {
      key: `${options.rowKey}:${signal}`,
      label: options.m(msg`Send ${{ signal }}`),
      render: (trigger) =>
        PlainButton(h, {
          element: trigger(h.button),
          onPress: options.onSignal(signal),
          props: { disabled: options.disabled, type: "button" },
        })
          .attr("data-slot", "inline-button")
          .attr("aria-label", options.m(msg`Send ${{ signal }}`))
          .class(`${inline} ${tone}`)
          .children(short),
    });
  return h.div
    .class("flex items-center justify-end gap-1.5")
    .children(
      action("SIGINT", "INT", "text-muted-foreground hover:text-foreground"),
      action("SIGKILL", "KILL", "text-destructive/80 hover:text-destructive"),
    );
};

const SourceStatusBadge = <M>(
  h: Html.H<M>,
  label: string,
  status: ResourceTelemetrySourceStatus,
  presentation?: { readonly label: string; readonly tone: "neutral" },
) => {
  const tone =
    presentation?.tone ??
    (status === "healthy"
      ? "default"
      : status === "starting" || status === "degraded"
        ? "warning"
        : "danger");
  return h.span
    .class(
      cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-3xs font-semibold uppercase tracking-widest",
        tone === "neutral" && "border-border/70 bg-muted/45 text-muted-foreground",
        tone === "default" && "border-success/25 bg-success/10 text-success-foreground",
        tone === "warning" && "border-warning/30 bg-warning/10 text-warning-foreground",
        tone === "danger" && "border-destructive/30 bg-destructive/10 text-destructive",
      ),
    )
    .children(
      h.span.class(
        cn(
          "size-1.5 rounded-full",
          tone === "neutral" && "bg-muted-foreground/55",
          tone === "default" && "bg-success",
          tone === "warning" && "bg-warning",
          tone === "danger" && "bg-destructive",
        ),
      ),
      `${label} ${presentation?.label ?? status}`.trim(),
    );
};

const IconStat = <M>(
  h: Html.H<M>,
  options: {
    readonly icon: LucideIconNode;
    readonly label: string;
    readonly value: string;
    readonly detail?: string | undefined;
    readonly tone?: "default" | "warning" | "danger" | undefined;
  },
) =>
  h.div
    .class("group min-w-0 px-4 py-4 sm:px-5")
    .children(
      h.div
        .class(
          "flex items-center gap-2 text-3xs font-semibold uppercase tracking-widest text-muted-foreground/70",
        )
        .children(
          h.span
            .class("text-muted-foreground/55 transition-colors group-hover:text-foreground/65")
            .children(icon(h, options.icon, "size-3.5")),
          h.span.class("min-w-0 break-words").children(options.label),
        ),
      h.div
        .class(
          cn(
            "mt-2.5 truncate font-mono text-2xl font-semibold tracking-tighter tabular-nums text-foreground",
            options.tone === "warning" && "text-warning-foreground",
            options.tone === "danger" && "text-destructive",
          ),
        )
        .children(options.value),
      options.detail
        ? h.div.class("mt-1.5 truncate text-3xs text-muted-foreground/60").children(options.detail)
        : null,
    );

const MetricPair = <M>(h: Html.H<M>, label: string, value: string) =>
  h.div
    .class("min-w-0")
    .children(
      h.div
        .class("text-3xs font-semibold uppercase tracking-widest text-muted-foreground/45")
        .children(label),
      h.div
        .class("truncate font-mono text-xs font-medium tabular-nums text-foreground/90")
        .children(value),
    );

const AggregateCard = <M>(
  h: Html.H<M>,
  label: string,
  accentClass: string,
  aggregate: ResourceTelemetryAggregate,
  m: Messages,
) =>
  h.div
    .class(
      "relative overflow-hidden border-t border-border/60 px-4 py-4 first:border-t-0 md:border-t-0 md:border-l md:first:border-l-0 sm:px-5",
    )
    .children(
      h.span.class(cn("absolute inset-x-5 top-0 h-0.5 rounded-full opacity-75", accentClass)),
      h.div
        .class("flex items-center justify-between gap-3")
        .children(
          h.div
            .class("text-3xs font-semibold uppercase tracking-widest text-muted-foreground/75")
            .children(label),
          h.div
            .class(
              "rounded-md bg-muted/55 px-1.5 py-0.5 font-mono text-3xs tabular-nums text-muted-foreground/70",
            )
            .children(
              m(
                msg`${plural({ count: aggregate.processCount }, { one: part`${{ count: aggregate.processCount }} process`, other: part`${{ count: aggregate.processCount }} processes` })}`,
              ),
            ),
        ),
      h.div
        .class("mt-3.5 grid grid-cols-2 gap-x-4 gap-y-2.5")
        .children(
          MetricPair(h, m(msg("CPU")), `${formatCpuPercent(aggregate.currentCpuPercent)}%`),
          MetricPair(h, m(msg("Memory")), formatBytes(aggregate.currentRssBytes)),
          MetricPair(h, m(msg("Read")), formatRate(aggregate.ioReadBytesPerSecond)),
          MetricPair(h, m(msg("Write")), formatRate(aggregate.ioWriteBytesPerSecond)),
        ),
    );

const HealthSource = <M>(
  h: Html.H<M>,
  label: string,
  health: ResourceTelemetrySourceHealth,
  m: Messages,
) => {
  // This is the web app: the desktop source reports 'web' mode, which is expected, not a fault.
  const expectedInBrowser =
    health.status === "unavailable" &&
    Option.exists(health.lastError, (error) => error.includes("'web' mode"));
  return h.div
    .class("flex items-start justify-between gap-4 border-t border-border/50 py-3 first:border-t-0")
    .children(
      h.div.class("min-w-0").children(
        h.div.class("text-sm font-medium text-foreground").children(label),
        h.div.class("mt-1 text-2xs leading-relaxed text-muted-foreground/65").children(
          expectedInBrowser
            ? m(msg("Available when this page runs inside the desktop app."))
            : Option.match(health.lastError, {
                onNone: () => m(msg("No reported errors")),
                onSome: (error) => error,
              }),
        ),
      ),
      SourceStatusBadge(
        h,
        "",
        health.status,
        expectedInBrowser ? { label: m(msg("Desktop only")), tone: "neutral" } : undefined,
      ),
    );
};

const DetailRow = <M>(h: Html.H<M>, label: string, value: string, valueClassName?: string) =>
  h.div
    .class(
      "flex items-center justify-between gap-4 border-t border-border/50 py-2.5 first:border-t-0",
    )
    .children(
      h.span.class("text-2xs text-muted-foreground/75").children(label),
      h.span
        .class(
          cn(
            "min-w-0 truncate text-right font-mono text-2xs tabular-nums text-foreground/85",
            valueClassName,
          ),
        )
        .children(value),
    );

const ResourceHistoryChart = <M>(
  h: Html.H<M>,
  buckets: ReadonlyArray<ResourceTelemetryHistoryBucket>,
  m: Messages,
) => {
  const maxCpu = Math.max(1, ...buckets.map((bucket) => bucket.avgCpuPercent));
  const maxIo = Math.max(1, ...buckets.map((bucket) => bucket.ioReadBytes + bucket.ioWriteBytes));
  const legend = (swatch: string, label: string) =>
    h.span
      .class("inline-flex items-center gap-1.5")
      .children(h.span.class(`h-1.5 w-3 rounded-full ${swatch}`), label);
  return h.div.class("border-t border-border/60 px-4 py-4 sm:px-5").children(
    h.div
      .class("mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-3xs text-muted-foreground/65")
      .children(
        legend("bg-foreground/70", m(msg("CPU average"))),
        legend("bg-info/70", m(msg("I/O reads"))),
        legend("bg-warning/80", m(msg("I/O writes"))),
      ),
    h.div
      .class(
        "flex h-32 items-end gap-1 overflow-hidden rounded-lg border border-border/40 bg-muted/8 px-2 pt-3 pb-2",
      )
      .children(
        buckets.map((bucket) =>
          h.div
            .key(DateTime.formatIso(bucket.startedAt))
            .attr(
              "title",
              [
                m(msg`CPU avg ${{ percent: formatCpuPercent(bucket.avgCpuPercent) }}%`),
                m(msg`CPU peak ${{ percent: formatCpuPercent(bucket.maxCpuPercent) }}%`),
                m(msg`Read ${{ bytes: formatBytes(bucket.ioReadBytes) }}`),
                m(msg`Write ${{ bytes: formatBytes(bucket.ioWriteBytes) }}`),
              ].join("\n"),
            )
            .class("grid h-full min-w-1 flex-1 grid-cols-3 items-end gap-px text-left")
            .children(
              h.span
                .class("block rounded-t-sm bg-foreground/65")
                .attr(
                  "style",
                  `height:${resourceHistoryBarHeight(bucket.avgCpuPercent, maxCpu, 2)}%`,
                ),
              h.span
                .class("block rounded-t-sm bg-info/70")
                .attr("style", `height:${resourceHistoryBarHeight(bucket.ioReadBytes, maxIo, 1)}%`),
              h.span
                .class("block rounded-t-sm bg-warning/80")
                .attr(
                  "style",
                  `height:${resourceHistoryBarHeight(bucket.ioWriteBytes, maxIo, 1)}%`,
                ),
            ),
        ),
      ),
  );
};

const TH = "px-3 py-2 font-semibold";
const TH_RIGHT = "px-3 py-2 text-right font-semibold";
const TD_NUM = "px-3 py-2 text-right font-mono tabular-nums";
const THEAD =
  "sticky top-0 z-10 border-b border-border/60 bg-card text-3xs uppercase tracking-widest text-muted-foreground/65";

/** apps/web's ScrollArea (chainVerticalScroll, scrollFade, hideScrollbars) as a plain scroller. */
export const scroller = <M>(h: Html.H<M>, className: string) =>
  h.div.class(
    cn(
      "overflow-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden overscroll-auto",
      className,
    ),
  );

export const colgroup = <M>(h: Html.H<M>, widths: ReadonlyArray<string>) =>
  h.colgroup.children(widths.map((width, index) => h.col.key(String(index)).class(width)));

/** A process table in a bounded scroller that renders only the rows near the visible ones. */
export const VirtualTable = <M, Row extends View.PartTarget<"tr">>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly viewportClass: string;
    readonly tableClass: string;
    readonly columnWidths: ReadonlyArray<string>;
    readonly head: View.Content<M>;
    readonly keys: ReadonlyArray<string>;
    /** The row with no rows to show; null while they load, which claims nothing yet. */
    readonly empty: View.Content<M> | null;
    readonly row: (index: number) => Row;
  },
) =>
  VirtualList.Root(h, {
    key: options.key,
    props: {
      keys: options.keys,
      itemSize: 37,
      overscan: 8,
      initialCount: 24,
      firstPosition: 2,
      setSize: options.keys.length + 1,
    },
    view: (list) =>
      list
        .viewport(scroller(h, options.viewportClass))
        .children(
          list
            .table(h.table.class(options.tableClass))
            .children(
              colgroup(h, options.columnWidths),
              options.head,
              options.keys.length === 0 && options.empty !== null
                ? h.tbody.children(options.empty)
                : null,
              list
                .list(h.tbody.class("divide-y divide-border/50"))
                .children(
                  list.items.map((index) => list.item({ element: options.row(index), index })),
                ),
            ),
        ),
  });

const emptyRow = <M>(h: Html.H<M>, colSpan: number, label: string, py = "py-5") =>
  h.tr.children(
    h.td
      .attr("colspan", String(colSpan))
      .class(`px-4 ${py} text-xs text-muted-foreground sm:px-5`)
      .children(label),
  );

/** `loaded` is null while the history loads, which claims no empty window yet. */
const HistoryProcessTable = <M>(
  h: Html.H<M>,
  loaded: ReadonlyArray<ResourceTelemetryProcessSummary> | null,
  m: Messages,
) => {
  const processes = loaded ?? [];
  const empty =
    loaded === null ? null : emptyRow(h, 9, m(msg("No retained process samples in this window.")));
  return h.div.class("border-t border-border/60").children(
    VirtualTable(h, {
      key: "telemetry-history-processes",
      viewportClass: "max-h-[28rem] w-full max-w-full",
      tableClass: "w-full min-w-[1020px] table-fixed text-left text-xs",
      columnWidths: [
        "w-[24%]",
        "w-[11%]",
        "w-[10%]",
        "w-[10%]",
        "w-[11%]",
        "w-[11%]",
        "w-[11%]",
        "w-[7%]",
        "w-[5%]",
      ],
      head: h.thead
        .class(THEAD)
        .children(
          h.tr.children(
            h.th.class("px-4 py-2 font-semibold sm:pl-5").children(m(msg("Process"))),
            h.th.class(TH).children(m(msg("Category"))),
            h.th.class(TH_RIGHT).children(m(msg("CPU Time"))),
            h.th.class(TH_RIGHT).children(m(msg("Peak CPU"))),
            h.th.class(TH_RIGHT).children(m(msg("Peak Mem"))),
            h.th.class(TH_RIGHT).children(m(msg("Read"))),
            h.th.class(TH_RIGHT).children(m(msg("Write"))),
            h.th.class(TH_RIGHT).children(m(msg("Samples"))),
            h.th.class("px-3 py-2 text-right font-semibold sm:pr-5").children(m(msg("PID"))),
          ),
        ),
      keys: processes.map(processIdentityKey),
      empty,
      row: (index) => {
        const process = processes[index]!;
        return h.tr
          .key(processIdentityKey(process))
          .class("hover:bg-muted/20")
          .children(
            h.td.class("px-4 py-2 sm:pl-5").children(
              h.span
                .class("block truncate font-medium text-foreground")
                .attr("title", process.command || process.name)
                .children(process.name || process.command),
            ),
            h.td
              .class("truncate px-3 py-2 text-2xs text-muted-foreground")
              .children(categoryLabel(process.category, m)),
            h.td.class(TD_NUM).children(formatCpuTime(process.cpuTimeMs / 1_000, m)),
            h.td.class(TD_NUM).children(`${formatCpuPercent(process.maxCpuPercent)}%`),
            h.td.class(TD_NUM).children(formatBytes(process.peakRssBytes)),
            h.td.class(`${TD_NUM} text-info-foreground`).children(formatBytes(process.ioReadBytes)),
            h.td
              .class(`${TD_NUM} text-warning-foreground`)
              .children(formatBytes(process.ioWriteBytes)),
            h.td.class(`${TD_NUM} text-muted-foreground`).children(String(process.sampleCount)),
            h.td
              .class(`${TD_NUM} text-muted-foreground sm:pr-5`)
              .children(String(process.identity.pid)),
          );
      },
    }),
  );
};

export interface ResourceMonitorState {
  readonly snapshot: ResourceTelemetrySnapshot | null;
  readonly telemetryError: string | null;
  readonly retrying: boolean;
  readonly timelineWindowMs: number;
  readonly timeline: ResourceTelemetryHistory | null;
  readonly timelineError: string | null;
  readonly loadingTimeline: boolean;
  readonly collapsed: ReadonlyArray<string>;
  readonly signalingKey: string | null;
}

export interface ResourceMonitorActions<M> {
  readonly refreshTelemetry: M;
  readonly retryMonitor: M;
  readonly selectTimelineWindow: (windowMs: number) => M;
  readonly refreshTimeline: M;
  readonly toggleProcess: (key: string) => M;
  readonly signal: (process: ResourceTelemetryProcess, signal: ServerProcessSignal) => M;
}

/** The five resource-monitor sections apps/web's Diagnostics page opens with. */
export const ResourceMonitorSections = <M>(
  h: Html.H<M>,
  state: ResourceMonitorState,
  on: ResourceMonitorActions<M>,
  m: Messages,
) => {
  const snapshot = state.snapshot;
  const allT3 = snapshot?.groups.allT3;
  const speedLimit = snapshot ? Option.getOrNull(snapshot.speedLimitPercent) : null;
  const collectorNeedsRetry = shouldShowResourceMonitorRetry({
    nativeStatus: snapshot?.health.native.status ?? null,
    error: state.telemetryError,
  });
  const telemetryPending = snapshot === null && state.telemetryError === null;
  const hasHostPowerSignal =
    snapshot !== null &&
    (snapshot.power.onBattery !== "unknown" ||
      snapshot.power.lowPowerMode !== "unknown" ||
      snapshot.power.idle !== "unknown" ||
      snapshot.power.locked !== "unknown" ||
      snapshot.power.thermalState !== "unknown");
  const updated = snapshot
    ? formatRelativeTime(DateTime.formatIso(snapshot.readAt), Date.now(), m)
    : null;
  const collapsed = new Set(state.collapsed);
  const visible = visibleResourceTelemetryProcesses(snapshot?.processes ?? [], collapsed);
  const sectionHeading = (node: LucideIconNode, label: string) =>
    h.div
      .class(
        "mb-3 flex items-center gap-2 text-3xs font-semibold uppercase tracking-widest text-muted-foreground/70",
      )
      .children(
        h.span
          .class("flex size-6 items-center justify-center rounded-md bg-muted/60")
          .children(icon(h, node, "size-3.5")),
        label,
      );

  const footprint = IconSection(h, {
    title: m(msg("Resource monitor")),
    icon: icon(h, Activity, "size-4 text-muted-foreground"),
    headerAction: h.div.class("flex items-center gap-2").children(
      snapshot ? SourceStatusBadge(h, m(msg("Native")), snapshot.health.native.status) : null,
      updated === null
        ? h.span.class("text-2xs text-muted-foreground/55").children(m(msg("Waiting for sample")))
        : h.span.class("text-2xs text-muted-foreground/60").children(
            withMonoTime(
              h,
              (time) =>
                updated.suffix !== null
                  ? m(
                      msg({
                        context: "the time is an elapsed time such as 5m",
                      })`Updated ${{ time }} ago`,
                    )
                  : m(msg`Updated ${{ time }}`),
              updated.value,
            ),
          ),
      Tooltip.Trigger(h, {
        key: "refresh-telemetry",
        label: m(msg("Refresh telemetry snapshot")),
        render: (trigger) =>
          Button(h, {
            element: trigger(h.button),
            size: "icon-micro",
            variant: "ghost",
            disabled: telemetryPending,
            onPress: on.refreshTelemetry,
          })
            .attr("aria-label", m(msg("Refresh resource telemetry")))
            .children(refreshIcon(h, telemetryPending)),
      }),
    ),
    children: [
      h.div.class("overflow-hidden rounded-[inherit]").children(
        h.div
          .class(
            "flex flex-col gap-3 border-b border-border/60 bg-linear-to-r from-muted/45 via-muted/20 to-transparent px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5",
          )
          .children(
            h.div.children(
              h.div
                .class("text-3xs font-semibold uppercase tracking-widest text-muted-foreground/70")
                .children(m(msg("T3 system footprint"))),
              h.p
                .class("mt-1 max-w-xl text-xs leading-relaxed text-muted-foreground")
                .children(
                  m(
                    msg(
                      "Live native counters for the server, providers, terminals, desktop processes, and the monitor itself.",
                    ),
                  ),
                ),
            ),
            h.div
              .class("flex items-center gap-2 text-3xs text-muted-foreground/65")
              .children(
                h.span.class(
                  cn(
                    "size-1.5 rounded-full",
                    snapshot && snapshot.sampleIntervalMs > 0
                      ? "bg-success"
                      : "bg-muted-foreground/55",
                  ),
                ),
                snapshot
                  ? formatSamplingStatus(snapshot.sampleIntervalMs, m)
                  : m(msg("Sampling every ...")),
              ),
          ),
        h.div
          .class(
            "grid grid-cols-1 divide-x divide-y divide-border/55 sm:grid-cols-2 lg:grid-cols-3",
          )
          .children(
            IconStat(h, {
              icon: Cpu,
              label: m(msg("Current CPU")),
              value: allT3 ? `${formatCpuPercent(allT3.currentCpuPercent)}%` : "...",
              detail: allT3
                ? m(msg`${{ time: formatCpuTime(allT3.cpuTimeMs / 1_000, m) }} observed CPU time`)
                : undefined,
            }),
            IconStat(h, {
              icon: MemoryStick,
              label: m(msg("Resident memory")),
              value: allT3 ? formatBytes(allT3.currentRssBytes) : "...",
              detail: allT3
                ? m(msg`${{ bytes: formatBytes(allT3.peakRssBytes) }} combined process peaks`)
                : undefined,
            }),
            IconStat(h, {
              icon: Activity,
              label: m(msg("Process count")),
              value: allT3 ? String(allT3.processCount) : "...",
              detail: allT3
                ? m(
                    msg`${plural(
                      { processStarts: allT3.processStarts },
                      {
                        one: part`${{ processStarts: allT3.processStarts }} start`,
                        other: part`${{ processStarts: allT3.processStarts }} starts`,
                      },
                    )} · ${plural(
                      { processExits: allT3.processExits },
                      {
                        one: part`${{ processExits: allT3.processExits }} exit`,
                        other: part`${{ processExits: allT3.processExits }} exits`,
                      },
                    )}`,
                  )
                : undefined,
            }),
            IconStat(h, {
              icon: HardDrive,
              label: m(msg("Read throughput")),
              value: allT3 ? formatRate(allT3.ioReadBytesPerSecond) : "...",
              detail: allT3
                ? m(msg`${{ bytes: formatBytes(allT3.ioReadBytes) }} observed`)
                : undefined,
            }),
            IconStat(h, {
              icon: Database,
              label: m(msg("Write throughput")),
              value: allT3 ? formatRate(allT3.ioWriteBytesPerSecond) : "...",
              detail: allT3
                ? m(msg`${{ bytes: formatBytes(allT3.ioWriteBytes) }} observed`)
                : undefined,
              tone:
                allT3 && allT3.ioWriteBytesPerSecond >= 10 * 1_024 * 1_024
                  ? "danger"
                  : allT3 && allT3.ioWriteBytesPerSecond >= 1_024 * 1_024
                    ? "warning"
                    : "default",
            }),
            IconStat(h, {
              icon: Gauge,
              label: m(msg("CPU speed limit")),
              value: snapshot
                ? speedLimit === null
                  ? m(msg("Unknown"))
                  : `${formatFixed(speedLimit, 0)}%`
                : "...",
              detail: snapshot
                ? m(msg`${{ thermalState: snapshot.power.thermalState }} thermal state`)
                : undefined,
              tone: speedLimit !== null && speedLimit < 80 ? "warning" : "default",
            }),
          ),
        state.telemetryError ? ErrorBanner(h, state.telemetryError, "border-t") : null,
        snapshot
          ? h.div
              .class("grid border-t border-border/60 bg-muted/10 md:grid-cols-3")
              .children(
                AggregateCard(
                  h,
                  m(msg("Backend + agents")),
                  "bg-success/80",
                  snapshot.groups.backend,
                  m,
                ),
                AggregateCard(h, m(msg("Desktop")), "bg-info/80", snapshot.groups.electron, m),
                AggregateCard(
                  h,
                  m(msg("Monitor overhead")),
                  "bg-warning/80",
                  snapshot.groups.monitor,
                  m,
                ),
              )
          : null,
      ),
    ],
  });

  const power = snapshot?.power;
  const hostAndCollection = IconSection(h, {
    title: m(msg("Host & collection")),
    icon: icon(h, Gauge, "size-4 text-muted-foreground"),
    headerAction: collectorNeedsRetry
      ? Button(h, {
          size: "xs",
          variant: "outline",
          disabled: state.retrying,
          onPress: on.retryMonitor,
        }).children(refreshIcon(h, state.retrying), m(msg("Retry monitor")))
      : null,
    children: [
      h.div
        .class(
          "grid overflow-hidden rounded-[inherit] md:grid-cols-2 md:divide-x md:divide-border/60",
        )
        .children(
          h.div.class("px-4 py-4 sm:px-5").children(
            sectionHeading(Battery, m(msg("Host state"))),
            hasHostPowerSignal && power
              ? [
                  DetailRow(
                    h,
                    m(msg("Power source")),
                    booleanStateLabel(
                      power.onBattery,
                      { true: m(msg("Battery")), false: m(msg("External power")) },
                      m,
                    ),
                  ),
                  DetailRow(
                    h,
                    m(msg("Low power mode")),
                    booleanStateLabel(
                      power.lowPowerMode,
                      { true: m(msg("Enabled")), false: m(msg("Disabled")) },
                      m,
                    ),
                  ),
                  DetailRow(
                    h,
                    m(msg("Idle")),
                    `${booleanStateLabel(
                      power.idle,
                      {
                        true: m(msg({ context: "host power state" })`Idle`),
                        false: m(msg({ context: "host power state" })`Active`),
                      },
                      m,
                    )}${power.idleSeconds === null ? "" : ` · ${Math.round(power.idleSeconds)}s`}`,
                  ),
                  DetailRow(
                    h,
                    m(msg("Session")),
                    power.suspended
                      ? m(msg("Suspended"))
                      : booleanStateLabel(
                          power.locked,
                          { true: m(msg("Locked")), false: m(msg("Unlocked")) },
                          m,
                        ),
                  ),
                  DetailRow(
                    h,
                    m(msg("Thermal")),
                    power.thermalState,
                    power.thermalState === "serious" || power.thermalState === "critical"
                      ? "text-destructive"
                      : undefined,
                  ),
                ]
              : h.div
                  .class("rounded-xl border border-dashed border-border/70 bg-muted/20 px-4 py-5")
                  .children(
                    h.div
                      .class("text-sm font-medium text-foreground")
                      .children(m(msg("Desktop host signals not connected"))),
                    h.p
                      .class("mt-1.5 max-w-sm text-2xs leading-relaxed text-muted-foreground/70")
                      .children(
                        m(
                          msg(
                            "Power, idle, lock, and thermal state are supplied by the desktop host. Process telemetry remains fully active in this browser session.",
                          ),
                        ),
                      ),
                  ),
          ),
          h.div.class("border-t border-border/60 px-4 py-4 md:border-t-0 sm:px-5").children(
            sectionHeading(Gauge, m(msg("Collection health"))),
            snapshot
              ? [
                  HealthSource(h, m(msg("Native process monitor")), snapshot.health.native, m),
                  HealthSource(h, m(msg("Electron main process")), snapshot.health.desktop, m),
                  DetailRow(
                    h,
                    m(msg("Collection time")),
                    formatDurationMicros(snapshot.health.collectionDurationMicros),
                  ),
                  DetailRow(
                    h,
                    m(msg("Process scan")),
                    m(
                      msg`${{ retained: snapshot.health.retainedProcessCount }}/${{ scanned: snapshot.health.scannedProcessCount }} retained`,
                    ),
                  ),
                  DetailRow(
                    h,
                    m(msg("Inaccessible")),
                    String(snapshot.health.inaccessibleProcessCount),
                    snapshot.health.inaccessibleProcessCount > 0
                      ? "text-warning-foreground"
                      : undefined,
                  ),
                  DetailRow(
                    h,
                    m(msg("Sidecar")),
                    Option.match(snapshot.health.sidecarVersion, {
                      onNone: () => m(msg("Unavailable")),
                      onSome: (version) =>
                        `${version}${Option.match(snapshot.health.sidecarPid, {
                          onNone: () => "",
                          onSome: (pid) => ` · PID ${pid}`,
                        })}`,
                    }),
                  ),
                  DetailRow(h, m(msg("Restarts")), String(snapshot.health.restartCount)),
                ]
              : h.div
                  .class("py-4 text-xs text-muted-foreground")
                  .children(m(msg("Waiting for collector health."))),
          ),
        ),
    ],
  });

  const timeline = IconSection(h, {
    title: m(msg("Resource timeline")),
    icon: icon(h, HardDrive, "size-4 text-muted-foreground"),
    headerAction: h.div.class("flex items-center gap-2").children(
      SegmentedControl(h, {
        key: "timeline-window",
        label: m(msg("Resource history period")),
        value: String(state.timelineWindowMs),
        options: TIMELINE_WINDOWS.map((option) => ({
          value: String(option.windowMs),
          label: formatHistoryWindowLabel(option.windowMs, m),
        })),
        onChange: (value) => on.selectTimelineWindow(Number(value)),
      }),
      Button(h, {
        size: "icon-micro",
        variant: "ghost",
        disabled: state.loadingTimeline,
        onPress: on.refreshTimeline,
      })
        .attr("aria-label", m(msg("Refresh resource history")))
        .children(refreshIcon(h, state.loadingTimeline)),
    ),
    children: [
      h.div
        .class("overflow-hidden rounded-[inherit]")
        .children(
          state.timelineError ? ErrorBanner(h, state.timelineError, "border-b") : null,
          ResourceHistoryChart(h, state.timeline?.buckets ?? [], m),
          HistoryProcessTable(h, state.timeline?.topProcesses ?? null, m),
        ),
    ],
  });

  const processRow = (process: ResourceTelemetryProcess) => {
    const key = processIdentityKey(process);
    const name = processName(process);
    const isCollapsed = collapsed.has(key);
    return h.tr
      .key(key)
      .class("hover:bg-muted/20")
      .children(
        h.td.class("px-4 py-2 sm:pl-5").children(
          h.div
            .class("grid min-w-0 grid-cols-[1.25rem_0.375rem_minmax(0,1fr)] items-center gap-2")
            .attr("style", `padding-left:${Math.min(process.depth, 7) * 10}px`)
            .children(
              process.childPids.length > 0
                ? Button(h, {
                    size: "icon-micro",
                    variant: "ghost-muted",
                    onPress: on.toggleProcess(key),
                  })
                    .attr(
                      "aria-label",
                      isCollapsed ? m(msg`Expand ${{ name }}`) : m(msg`Collapse ${{ name }}`),
                    )
                    .children(icon(h, isCollapsed ? ChevronRight : ChevronDown, "size-3.5"))
                : h.span.class("size-5").attr("aria-hidden", "true"),
              h.span.class(cn("size-1.5 rounded-full", categoryDotClass(process.category))),
              h.span
                .class("min-w-0 truncate font-medium text-foreground")
                .attr("title", process.command || process.name)
                .children(name),
            ),
        ),
        h.td
          .class("truncate px-3 py-2 text-2xs text-muted-foreground")
          .children(categoryLabel(process.category, m)),
        h.td.class(TD_NUM).children(`${formatCpuPercent(process.cpuPercent)}%`),
        h.td.class(TD_NUM).children(formatCpuTime(process.cpuTimeMs / 1_000, m)),
        h.td.class(TD_NUM).children(formatBytes(process.residentBytes)),
        h.td
          .class(`${TD_NUM} text-info-foreground`)
          .children(formatRate(process.ioReadBytesPerSecond)),
        h.td
          .class(`${TD_NUM} text-warning-foreground`)
          .children(formatRate(process.ioWriteBytesPerSecond)),
        h.td.class(`${TD_NUM} text-muted-foreground`).children(formatBytes(process.ioReadBytes)),
        h.td
          .class(`${TD_NUM} text-muted-foreground`)
          .children(
            h.span
              .attr("title", ioSemanticsLabel(process.ioSemantics, m))
              .children(formatBytes(process.ioWriteBytes)),
          ),
        h.td.class(`${TD_NUM} text-muted-foreground`).children(String(process.identity.pid)),
        h.td.class("px-2 py-2 text-right sm:pr-4").children(
          canSignalProcess(process)
            ? ProcessSignalActions(h, {
                rowKey: processIdentityKey(process),
                disabled: state.signalingKey !== null,
                onSignal: (signal) => on.signal(process, signal),
                m,
              })
            : h.span.class("text-3xs text-muted-foreground/35").children("-"),
        ),
      );
  };

  const tree = IconSection(h, {
    title: m(msg("Live process tree")),
    icon: icon(h, Cpu, "size-4 text-muted-foreground"),
    headerAction: snapshot
      ? h.span
          .class("text-3xs text-muted-foreground/55")
          .children(m(msg`Identity: ${{ identity: "PID + start time" }}`))
      : null,
    children: [
      h.div.class("overflow-hidden rounded-[inherit]").children(
        h.div.class("border-t border-border/60").children(
          VirtualTable(h, {
            key: "telemetry-processes",
            viewportClass: "max-h-[min(68vh,48rem)] w-full max-w-full",
            tableClass: "w-full min-w-[1320px] table-fixed text-left text-xs",
            columnWidths: [
              "w-[20%]",
              "w-[10%]",
              "w-[7%]",
              "w-[8%]",
              "w-[9%]",
              "w-[9%]",
              "w-[9%]",
              "w-[10%]",
              "w-[8%]",
              "w-[6%]",
              "w-[4%]",
            ],
            head: h.thead
              .class(THEAD)
              .children(
                h.tr.children(
                  h.th.class("px-4 py-2 font-semibold sm:pl-5").children(m(msg("Process"))),
                  h.th.class(TH).children(m(msg("Category"))),
                  h.th.class(TH_RIGHT).children(m(msg("CPU"))),
                  h.th.class(TH_RIGHT).children(m(msg("CPU Time"))),
                  h.th.class(TH_RIGHT).children(m(msg("Memory"))),
                  h.th.class(TH_RIGHT).children(m(msg("Read/s"))),
                  h.th.class(TH_RIGHT).children(m(msg("Write/s"))),
                  h.th.class(TH_RIGHT).children(m(msg("Read Total"))),
                  h.th.class(TH_RIGHT).children(m(msg("Write Total"))),
                  h.th.class(TH_RIGHT).children(m(msg("PID"))),
                  h.th.class("px-2 py-2 text-right font-semibold sm:pr-4").children(m(msg("Kill"))),
                ),
              ),
            keys: visible.map(processIdentityKey),
            empty: emptyRow(h, 11, m(msg("Waiting for the native process monitor."))),
            row: (index) => processRow(visible[index]!),
          }),
        ),
      ),
    ],
  });

  const attribution = IconSection(h, {
    title: m(msg("Instrumented application I/O")),
    icon: icon(h, Database, "size-4 text-muted-foreground"),
    headerAction: h.span
      .class("text-3xs text-muted-foreground/55")
      .children(m(msg("Logical bytes by operation"))),
    children: [
      h.div
        .class("overflow-hidden rounded-[inherit]")
        .children(
          h.div
            .class("bg-muted/15 px-4 py-3 text-2xs leading-relaxed text-muted-foreground sm:px-5")
            .children(
              m(
                msg(
                  "Native counters identify which process is reading or writing. These application-level counters identify known T3 operations so process spikes can be correlated with specific persistence and logging paths.",
                ),
              ),
            ),
          AttributionTable(h, snapshot?.attribution.entries ?? null, m),
        ),
    ],
  });

  return [footprint, hostAndCollection, timeline, tree, attribution] as const;
};

/** `entries` is null until the first snapshot, which claims no empty record yet. */
const AttributionTable = <M>(
  h: Html.H<M>,
  entries: ReadonlyArray<ResourceAttributionEntry> | null,
  m: Messages,
) =>
  h.div.class("overflow-x-auto border-t border-border/60").children(
    h.table.class("w-full min-w-[720px] table-fixed text-left text-xs").children(
      colgroup(h, ["w-[22%]", "w-[28%]", "w-[14%]", "w-[14%]", "w-[10%]", "w-[12%]"]),
      h.thead
        .class(
          "border-b border-border/60 text-3xs uppercase tracking-widest text-muted-foreground/65",
        )
        .children(
          h.tr.children(
            h.th.class("px-4 py-2 font-semibold sm:pl-5").children(m(msg("Component"))),
            h.th.class(TH).children(m(msg("Operation"))),
            h.th.class(TH_RIGHT).children(m(msg("Logical Read"))),
            h.th.class(TH_RIGHT).children(m(msg("Logical Write"))),
            h.th.class(TH_RIGHT).children(m(msg("Count"))),
            h.th.class("px-3 py-2 text-right font-semibold sm:pr-5").children(m(msg("Time"))),
          ),
        ),
      h.tbody.class("divide-y divide-border/50").children(
        entries !== null && entries.length === 0
          ? emptyRow(h, 6, m(msg("No instrumented application I/O has been recorded yet.")))
          : null,
        (entries ?? []).map((entry) =>
          h.tr
            .key(`${entry.component}:${entry.operation}`)
            .class("hover:bg-muted/20")
            .children(
              h.td
                .class("truncate px-4 py-2 font-medium text-foreground sm:pl-5")
                .children(entry.component),
              h.td.class("truncate px-3 py-2 text-muted-foreground").children(entry.operation),
              h.td
                .class(`${TD_NUM} text-info-foreground`)
                .children(formatBytes(entry.logicalReadBytes)),
              h.td
                .class(`${TD_NUM} text-warning-foreground`)
                .children(formatBytes(entry.logicalWriteBytes)),
              h.td.class(TD_NUM).children(String(entry.count)),
              h.td
                .class(`${TD_NUM} text-muted-foreground sm:pr-5`)
                .children(`${formatDurationSeconds(entry.durationMs / 1_000)}s`),
            ),
        ),
      ),
    ),
  );
