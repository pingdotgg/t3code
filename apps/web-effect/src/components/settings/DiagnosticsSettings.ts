import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { isStaleProcessSignalMessage } from "@t3tools/client-runtime/process-signal";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { EditorId } from "@t3tools/contracts/editor";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ResourceTelemetryHistory,
  ResourceTelemetrySnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import { type ServerProcessSignal } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { asText, messagesFor } from "../../i18n/messages.ts";
import type { M as Messages } from "gt-i18n";
import { ChevronDown, ChevronRight, FolderOpen, Info, TriangleAlert } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { preferredEditor } from "../../services/SettingsCoreApi.ts";
import * as FilesApi from "../../services/FilesApi.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import {
  Alert,
  Button,
  ConfirmDialog,
  CopyButton,
  InlineButton,
  SegmentedControl,
  Settings,
  Tooltip,
} from "../../ui/index.ts";
import {
  cn,
  colgroup,
  icon,
  IconSection,
  ProcessSignalActions,
  refreshIcon,
  ResourceMonitorSections,
  scroller,
  TIMELINE_WINDOWS,
  VirtualTable,
  withMonoTime,
} from "./DataResourceMonitorView.ts";
import {
  formatBytes,
  formatCount,
  formatCpuPercent,
  formatCpuTime,
  formatDiagnosticsDuration,
  formatHistoryWindowLabel,
} from "./DataFormat.ts";
import { formatRelativeTime } from "../../lib/time.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { Icons } from "../Icons.ts";
import { DiagnosticsTelemetryExport } from "./DiagnosticsTelemetryExport.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

// apps/web's Diagnostics page (DiagnosticsSettings.tsx): the resource monitor, then live
// processes, resource history and the trace sections.

const Signal = Schema.Literals(["SIGINT", "SIGKILL"]);
const SignalSource = Schema.Literals(["telemetry", "processes"]);

const Notice = Schema.Struct({
  tone: Schema.Literals(["error", "info"]),
  title: Schema.String,
  description: Schema.String,
});

const SignalTarget = Schema.Struct({
  source: SignalSource,
  pid: Schema.Number,
  startTimeMs: Schema.Number,
  signal: Signal,
});

export const DiagnosticsSettingsModel = Schema.Struct({
  snapshot: Schema.NullOr(ResourceTelemetrySnapshot),
  telemetryError: Schema.NullOr(Schema.String),
  /** Bumped by refresh, which restarts the live telemetry subscription. */
  telemetryEpoch: Schema.Number,
  retrying: Schema.Boolean,
  timelineWindowMs: Schema.Number,
  timeline: Schema.NullOr(ResourceTelemetryHistory),
  timelineError: Schema.NullOr(Schema.String),
  loadingTimeline: Schema.Boolean,
  collapsedTelemetry: Schema.Array(Schema.String),
  processes: Schema.NullOr(SettingsDataApi.DataProcessDiagnostics),
  processError: Schema.NullOr(Schema.String),
  loadingProcesses: Schema.Boolean,
  collapsedPids: Schema.Array(Schema.Number),
  history: Schema.NullOr(SettingsDataApi.DataResourceHistory),
  historyError: Schema.NullOr(Schema.String),
  historyWindowMs: Schema.Number,
  loadingHistory: Schema.Boolean,
  trace: Schema.NullOr(SettingsDataApi.DataTraceDiagnostics),
  traceError: Schema.NullOr(Schema.String),
  loadingTrace: Schema.Boolean,
  signalingKey: Schema.NullOr(Schema.String),
  /** A SIGKILL waiting on the confirm dialog. */
  confirming: ConfirmDialog.State(SignalTarget),
  notice: Schema.NullOr(Notice),
  logsFolder: Schema.NullOr(
    Schema.Struct({ path: Schema.String, editors: Schema.Array(EditorId) }),
  ),
  openingLogsFolder: Schema.Boolean,
  logsFolderError: Schema.NullOr(Schema.String),
  /** Failure causes and log messages opened past their clamp, by row key. */
  expandedTexts: Schema.Array(Schema.String),
});
export type DiagnosticsSettingsModel = typeof DiagnosticsSettingsModel.Type;

export const DiagnosticsSettingsMessage = UiSchema.TaggedEnum({
  ReceivedTelemetry: { snapshot: ResourceTelemetrySnapshot },
  FailedTelemetry: { message: Schema.String },
  PressedRefreshTelemetry: {},
  PressedRetryMonitor: {},
  CompletedRetryMonitor: { error: Schema.NullOr(Schema.String) },
  SelectedTimelineWindow: { windowMs: Schema.Number },
  PressedRefreshTimeline: {},
  SucceededFetchTimeline: { timeline: ResourceTelemetryHistory },
  FailedFetchTimeline: { message: Schema.String },
  ToggledTelemetryProcess: { key: Schema.String },
  ToggledProcess: { pid: Schema.Number },
  PressedSignal: SignalTarget.fields,
  PressedConfirmSignal: {},
  CancelledSignal: {},
  CompletedSignal: {
    source: SignalSource,
    signal: Signal,
    pid: Schema.Number,
    signaled: Schema.Boolean,
    message: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
  },
  DismissedNotice: {},
  SucceededFetchProcessDiagnostics: { processes: SettingsDataApi.DataProcessDiagnostics },
  SucceededFetchTraceDiagnostics: { trace: SettingsDataApi.DataTraceDiagnostics },
  FailedFetchDiagnostics: { kind: Schema.String, message: Schema.String },
  PressedRefreshProcesses: {},
  PressedRefreshTrace: {},
  SelectedHistoryWindow: { windowMs: Schema.Number },
  PressedRefreshHistory: {},
  TickedHistory: {},
  /** The export's scope notice picked an environment; the settings shell scopes to it. */
  PickedEnvironment: { environmentId: EnvironmentId },
  SucceededFetchResourceHistory: { history: SettingsDataApi.DataResourceHistory },
  FailedFetchResourceHistory: { message: Schema.String },
  ReceivedLogsFolder: {
    folder: Schema.NullOr(Schema.Struct({ path: Schema.String, editors: Schema.Array(EditorId) })),
  },
  PressedOpenLogsFolder: {},
  SucceededOpenLogsFolder: {},
  FailedOpenLogsFolder: { message: Schema.String },
  ToggledExpandedText: { key: Schema.String },
});
export type DiagnosticsSettingsMessage = typeof DiagnosticsSettingsMessage.Type;

const DiagnosticsKind = Schema.Literals(["processes", "trace"]);

export class FetchDiagnostics extends Command.Service<FetchDiagnostics>()(
  "settingsData/FetchDiagnostics",
  { args: { kind: DiagnosticsKind }, success: DiagnosticsSettingsMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ kind }) => {
        const fetched: Effect.Effect<
          DiagnosticsSettingsMessage,
          SettingsDataApi.SettingsDataError
        > =
          kind === "processes"
            ? Effect.map(api.processDiagnostics, (processes) =>
                DiagnosticsSettingsMessage.SucceededFetchProcessDiagnostics({ processes }),
              )
            : Effect.map(api.traceDiagnostics, (trace) =>
                DiagnosticsSettingsMessage.SucceededFetchTraceDiagnostics({ trace }),
              );
        return fetched.pipe(
          Effect.catch((error) =>
            Effect.succeed(
              DiagnosticsSettingsMessage.FailedFetchDiagnostics({
                kind,
                message: SettingsDataApi.dataErrorText(error),
              }),
            ),
          ),
        );
      };
    }),
  );
}

class SignalProcess extends Command.Service<SignalProcess>()("settingsData/SignalProcess", {
  args: SignalTarget.fields,
  success: DiagnosticsSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ source, pid, startTimeMs, signal }) => {
        const settled = { source, signal, pid, signaled: false, message: null, error: null };
        // The server rejects a pid whose start time no longer matches, so a process that
        // exited during confirmation is never signaled by mistake.
        return api.sendProcessSignal({ pid, startTimeMs, signal }).pipe(
          Effect.match({
            onSuccess: ({ signaled, message }) =>
              DiagnosticsSettingsMessage.CompletedSignal({ ...settled, signaled, message }),
            onFailure: (error) =>
              DiagnosticsSettingsMessage.CompletedSignal({
                ...settled,
                error: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
      };
    }),
  );
}

export class FetchTimeline extends Command.Service<FetchTimeline>()("settingsData/FetchTimeline", {
  args: { windowMs: Schema.Number, bucketMs: Schema.Number },
  success: DiagnosticsSettingsMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return (input) =>
        api.resourceTelemetryHistory(input).pipe(
          Effect.match({
            onSuccess: (timeline) =>
              DiagnosticsSettingsMessage.SucceededFetchTimeline({ timeline }),
            onFailure: (error) =>
              DiagnosticsSettingsMessage.FailedFetchTimeline({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

class RetryMonitor extends Command.Service<RetryMonitor>()("settingsData/RetryMonitor", {
  args: {},
  success: DiagnosticsSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return () =>
        api.retryResourceTelemetry.pipe(
          Effect.match({
            onSuccess: () => DiagnosticsSettingsMessage.CompletedRetryMonitor({ error: null }),
            onFailure: (error) =>
              DiagnosticsSettingsMessage.CompletedRetryMonitor({
                error: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

class OpenLogsFolder extends Command.Service<OpenLogsFolder>()("settingsData/OpenLogsFolder", {
  args: { path: Schema.String, editors: Schema.Array(EditorId), environmentName: Schema.String },
  success: DiagnosticsSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return ({ path, editors, environmentName }) =>
        Effect.gen(function* () {
          const editor = yield* preferredEditor(editors);
          if (editor === null) {
            return DiagnosticsSettingsMessage.FailedOpenLogsFolder({
              message: asText(
                // The variable stays `environmentId`: its name is part of the translation key.
                msg`No available editor can open ${{ targetPath: path }} in environment ${{ environmentId: environmentName }}.`,
              ),
            });
          }
          return yield* files.openInEditor({ path, editor }).pipe(
            Effect.match({
              onSuccess: () => DiagnosticsSettingsMessage.SucceededOpenLogsFolder(),
              onFailure: (error) =>
                DiagnosticsSettingsMessage.FailedOpenLogsFolder({
                  message: FilesApi.filesErrorText(error),
                }),
            }),
          );
        });
    }),
  );
}

const HISTORY_WINDOWS = [
  { windowMs: 5 * 60_000, bucketMs: 30_000 },
  { windowMs: 15 * 60_000, bucketMs: 60_000 },
  { windowMs: 30 * 60_000, bucketMs: 2 * 60_000 },
  { windowMs: 60 * 60_000, bucketMs: 5 * 60_000 },
] as const;
const DEFAULT_WINDOW_MS = 15 * 60_000;

export class FetchResourceHistory extends Command.Service<FetchResourceHistory>()(
  "settingsData/FetchResourceHistory",
  {
    args: { windowMs: Schema.Number, bucketMs: Schema.Number },
    success: DiagnosticsSettingsMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return (input) =>
        api.resourceHistory(input).pipe(
          Effect.match({
            onSuccess: (history) =>
              DiagnosticsSettingsMessage.SucceededFetchResourceHistory({ history }),
            onFailure: (error) =>
              DiagnosticsSettingsMessage.FailedFetchResourceHistory({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

const fetchHistory = (windowMs: number) => {
  const window = HISTORY_WINDOWS.find((entry) => entry.windowMs === windowMs) ?? HISTORY_WINDOWS[1];
  return FetchResourceHistory.make({ windowMs: window.windowMs, bucketMs: window.bucketMs });
};

const fetchTimeline = (windowMs: number) => {
  const window =
    TIMELINE_WINDOWS.find((entry) => entry.windowMs === windowMs) ?? TIMELINE_WINDOWS[1];
  return FetchTimeline.make({ windowMs: window.windowMs, bucketMs: window.bucketMs });
};

function formatProcessName({
  command,
  name,
}: {
  readonly command: string;
  readonly name?: string | undefined;
}): string {
  if (name) return name;
  const firstToken = command.trim().split(/\s+/)[0];
  if (!firstToken) return command;
  const normalized = firstToken.replace(/^['"]|['"]$/g, "");
  return normalized.split(/[\\/]/).filter(Boolean).at(-1) ?? normalized;
}

const processNameGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function formatShortProcessName(process: {
  readonly command: string;
  readonly name?: string | undefined;
}): string {
  const name = formatProcessName(process);
  if (name.length <= 42) return name;
  // Never end inside a flag, emoji or other multi-unit character.
  const end = processNameGraphemes.segment(name).containing(39)?.index ?? 39;
  return `${name.slice(0, end)}...`;
}

function formatProcessType(process: SettingsDataApi.DataProcess, m: Messages): string {
  if (process.depth > 0) return m(msg("Subprocess"));
  if (/\b(codex|claude|opencode|cursor)\b/i.test(process.command))
    return m(msg({ context: "process type" })`Agent`);
  return m(msg({ context: "process type" })`Process`);
}

function shortenTraceId(traceId: string): string {
  if (traceId.length <= 32) return traceId;
  return `${traceId.slice(0, 18)}...${traceId.slice(-10)}`;
}

function visibleProcessTree(
  processes: ReadonlyArray<SettingsDataApi.DataProcess>,
  collapsedPids: ReadonlySet<number>,
): ReadonlyArray<SettingsDataApi.DataProcess> {
  const visible: SettingsDataApi.DataProcess[] = [];
  let hiddenChildDepth: number | null = null;
  for (const process of processes) {
    if (hiddenChildDepth !== null) {
      if (process.depth > hiddenChildDepth) continue;
      hiddenChildDepth = null;
    }
    visible.push(process);
    if (collapsedPids.has(process.pid)) hiddenChildDepth = process.depth;
  }
  return visible;
}

const RelativeNoWrap = (iso: string, m: Messages, nowMs: number) =>
  formatRelativeTimeLabel(iso, m, nowMs).replaceAll(" ", " ");

const LastChecked = <M>(h: Html.H<M>, at: string | null, m: Messages, nowMs: number) => {
  if (at === null) {
    return h.span.class("text-2xs text-muted-foreground/50").children(m(msg("Checking")));
  }
  const relative = formatRelativeTime(at, nowMs, m);
  if (relative === null) {
    return h.span
      .class("text-2xs text-muted-foreground/50")
      .children(m(msg("Checked unavailable")));
  }
  return h.span
    .class("text-2xs text-muted-foreground/60")
    .children(
      relative.suffix !== null
        ? withMonoTime(
            h,
            (time) =>
              m(
                msg({ context: "the time is an elapsed time such as 5m" })`Checked ${{ time }} ago`,
              ),
            relative.value,
          )
        : m(msg`Checked ${{ time: relative.value }}`),
    );
};

const DiagnosticsRefreshButton = <M>(h: Html.H<M>, pending: boolean, label: string, onPress: M) =>
  Button(h, { size: "icon-xs", variant: "ghost-muted", disabled: pending, onPress })
    .attr("aria-label", label)
    .attr("title", label)
    .children(refreshIcon(h, pending, ""));

const StatBlock = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: string;
    readonly tooltip?: string | undefined;
    readonly tone?: "default" | "warning" | "danger" | undefined;
    readonly m: Messages;
  },
) =>
  h.div.class("min-w-0 border-border/60 px-4 py-3 sm:px-5").children(
    h.div
      .class(
        "flex min-w-0 items-center gap-1.5 text-2xs font-medium uppercase tracking-widest text-muted-foreground/70",
      )
      .children(
        h.span.class("min-w-0 truncate").children(options.label),
        options.tooltip
          ? h.span
              .attr("role", "img")
              .attr("title", options.tooltip)
              .attr("aria-label", options.m(msg`${{ label: options.label }} details`))
              .class(
                "cursor-pointer inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground/60 hover:text-foreground",
              )
              .children(icon(h, Info, "size-3"))
          : null,
      ),
    h.div
      .class(
        cn(
          "mt-1 truncate font-mono text-lg font-semibold tabular-nums text-foreground",
          options.tone === "warning" && "text-warning-foreground",
          options.tone === "danger" && "text-destructive",
        ),
      )
      .children(options.value),
  );

const StatsGrid = <M, C extends View.Children<M>>(h: Html.H<M>, children: C) =>
  h.div
    .class("relative grid grid-cols-2 sm:grid-cols-4")
    .children(
      h.span
        .class("pointer-events-none absolute inset-y-0 left-1/2 w-px bg-border/60")
        .attr("aria-hidden", "true"),
      h.span
        .class("pointer-events-none absolute inset-x-0 top-1/2 h-px bg-border/60 sm:hidden")
        .attr("aria-hidden", "true"),
      h.span
        .class("pointer-events-none absolute inset-y-0 left-1/4 hidden w-px bg-border/60 sm:block")
        .attr("aria-hidden", "true"),
      h.span
        .class("pointer-events-none absolute inset-y-0 left-3/4 hidden w-px bg-border/60 sm:block")
        .attr("aria-hidden", "true"),
      children,
    );

const ErrorList = <M>(
  h: Html.H<M>,
  errors: ReadonlyArray<{ readonly text: string; readonly warning?: boolean } | null>,
) => {
  const present = errors.filter((entry) => entry !== null);
  return present.length === 0
    ? null
    : h.div
        .class(
          "space-y-2 border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5",
        )
        .children(
          present.map((entry, index) =>
            h.div
              .key(String(index))
              .class(
                cn(
                  "flex items-start gap-2",
                  entry.warning ? "text-warning-foreground" : "text-destructive",
                ),
              )
              .children(
                icon(h, TriangleAlert, "size-3.5 h-lh shrink-0"),
                h.span.children(entry.text),
              ),
          ),
        );
};

const EmptyRows = <M>(h: Html.H<M>, label: string) =>
  h.div.class("px-4 py-4 text-xs text-muted-foreground sm:px-5").children(label);

const DiagnosticsTable = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly headers: ReadonlyArray<string>;
    readonly minTableWidth?: string;
    readonly columnWidths?: ReadonlyArray<string>;
    readonly rows: C;
  },
) =>
  scroller(h, "w-full max-w-full").children(
    h.table
      .class(
        cn(
          "w-full text-left text-xs",
          options.minTableWidth ?? "min-w-[640px]",
          options.columnWidths && "table-fixed",
        ),
      )
      .children(
        options.columnWidths ? colgroup(h, options.columnWidths) : null,
        h.thead
          .class(
            "border-b border-border/60 text-2xs uppercase tracking-widest text-muted-foreground/70",
          )
          .children(
            h.tr.children(
              options.headers.map((header, index) =>
                h.th
                  .key(header)
                  .class(
                    cn(
                      "whitespace-nowrap px-4 py-2.5 font-semibold first:sm:pl-5 last:sm:pr-5",
                      !options.columnWidths && index === options.headers.length - 1 && "w-px",
                    ),
                  )
                  .children(header.replaceAll(" ", " ")),
              ),
            ),
          ),
        h.tbody.class("divide-y divide-border/60").children(options.rows),
      ),
  );

/** `key` names the row: one trace can own several of the slowest spans. */
/** apps/web's ExpandableText: long text clamps, with a toggle to read all of it. */
const ExpandableText = (
  h: Html.H<DiagnosticsSettingsMessage>,
  options: {
    readonly m: Messages;
    readonly key: string;
    readonly text: string;
    readonly expanded: ReadonlyArray<string>;
    readonly collapsedClass?: string;
    readonly expandLabel?: string;
  },
) => {
  const { m, key, text } = options;
  const open = options.expanded.includes(key);
  const canExpand = text.length > 180 || text.includes("\n");
  return h.div.class("min-w-0").children(
    h.div
      .class(
        cn(
          "whitespace-pre-wrap break-words",
          !open && canExpand ? (options.collapsedClass ?? "line-clamp-3") : null,
        ),
      )
      .children(text),
    canExpand
      ? InlineButton(h, {
          tone: "muted",
          onPress: DiagnosticsSettingsMessage.ToggledExpandedText({ key }),
        })
          .class("mt-1")
          .attr("aria-expanded", open ? "true" : "false")
          .children(open ? m(msg("Show less")) : (options.expandLabel ?? m(msg("Show full error"))))
      : null,
  );
};

/** Log rows carry a trace id once SettingsDataApi passes it through. */
const logTraceId = (log: SettingsDataApi.DataTraceDiagnostics["logs"][number]) => {
  const traceId: unknown = "traceId" in log ? log.traceId : undefined;
  return typeof traceId === "string" && traceId.length > 0 ? traceId : null;
};

const TraceIdCell = <M>(h: Html.H<M>, key: string, traceId: string, m: Messages) =>
  h.div.class("flex w-full min-w-0 max-w-full items-center gap-2").children(
    h.span
      .class("min-w-0 flex-1 truncate font-mono text-2xs")
      .attr("title", traceId)
      .children(shortenTraceId(traceId)),
    CopyButton(h, {
      key: `copy:${key}`,
      text: traceId,
      label: m(msg("Copy trace ID")),
      variant: "ghost-muted",
      size: "icon-micro",
      iconOnly: true,
    }),
  );

const loadingAll = [
  FetchDiagnostics.make({ kind: "processes" }),
  FetchDiagnostics.make({ kind: "trace" }),
  fetchHistory(DEFAULT_WINDOW_MS),
  fetchTimeline(DEFAULT_WINDOW_MS),
] as const;

/** apps/web's scope notice changes the settings scope; the shell owns it. */
export const DiagnosticsSettingsEvents = UiSchema.TaggedEnum({
  SelectedEnvironment: { environmentId: EnvironmentId },
});

export const DiagnosticsSettings = Html.component({
  name: "DiagnosticsSettings",
  props: SettingsSectionProps,
  model: DiagnosticsSettingsModel,
  message: DiagnosticsSettingsMessage,
  events: DiagnosticsSettingsEvents,
  reads: { now: AppClock, i18n: I18n },
  // A SIGKILL confirm open when the page left history doesn't come back with it.
  restore: (model) =>
    model.confirming?.open === true
      ? { ...model, confirming: null, signalingKey: null }
      : { ...model, confirming: null },
})
  .make({
    init: ($) =>
      $.set({
        snapshot: null,
        telemetryError: null,
        telemetryEpoch: 0,
        retrying: false,
        timelineWindowMs: DEFAULT_WINDOW_MS,
        timeline: null,
        timelineError: null,
        loadingTimeline: true,
        collapsedTelemetry: [],
        processes: null,
        processError: null,
        loadingProcesses: true,
        collapsedPids: [],
        history: null,
        historyError: null,
        historyWindowMs: DEFAULT_WINDOW_MS,
        loadingHistory: true,
        trace: null,
        traceError: null,
        loadingTrace: true,
        signalingKey: null,
        confirming: null,
        notice: null,
        logsFolder: null,
        openingLogsFolder: false,
        logsFolderError: null,
        expandedTexts: [],
      }).run(...loadingAll),
    update: {
      ReceivedTelemetry: ($, { snapshot }) => $.evolve({ snapshot, telemetryError: null }),
      FailedTelemetry: ($, { message }) =>
        $.evolve({ telemetryError: messagesFor($.reads.i18n.locale)(message) }),
      PressedRefreshTelemetry: ($) =>
        $.evolve({ telemetryEpoch: (epoch) => epoch + 1, snapshot: null, telemetryError: null }),
      PressedRetryMonitor: ($) => $.evolve({ retrying: true }).run(RetryMonitor.make({})),
      CompletedRetryMonitor: ($, { error }) => {
        const m = messagesFor($.reads.i18n.locale);
        return error === null
          ? $.evolve({ retrying: false, telemetryEpoch: (epoch) => epoch + 1 }).run(
              fetchTimeline($.model.timelineWindowMs),
            )
          : $.evolve({
              retrying: false,
              notice: {
                tone: "error",
                title: m(msg("Could not restart resource monitor")),
                description: m(error),
              },
            });
      },
      SelectedTimelineWindow: ($, { windowMs }) =>
        $.evolve({ timelineWindowMs: windowMs, loadingTimeline: true }).run(
          fetchTimeline(windowMs),
        ),
      PressedRefreshTimeline: ($) =>
        $.evolve({ loadingTimeline: true }).run(fetchTimeline($.model.timelineWindowMs)),
      SucceededFetchTimeline: ($, { timeline }) =>
        $.evolve({ timeline, timelineError: null, loadingTimeline: false }),
      FailedFetchTimeline: ($, { message }) =>
        $.evolve({
          loadingTimeline: false,
          timelineError: messagesFor($.reads.i18n.locale)(message),
        }),
      ToggledTelemetryProcess: ($, { key }) =>
        $.evolve({
          collapsedTelemetry: (keys) =>
            keys.includes(key) ? keys.filter((entry) => entry !== key) : [...keys, key],
        }),
      ToggledProcess: ($, { pid }) =>
        $.evolve({
          collapsedPids: (pids) =>
            pids.includes(pid) ? pids.filter((entry) => entry !== pid) : [...pids, pid],
        }),
      PressedSignal: ($, target) => {
        if ($.model.signalingKey !== null) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        const { source, pid, startTimeMs, signal } = target;
        const signaling = $.evolve({
          signalingKey: `${source}:${pid}:${startTimeMs}`,
          notice: null,
        });
        if (signal !== "SIGKILL") {
          return signaling.run(SignalProcess.make({ source, pid, startTimeMs, signal }));
        }
        const question = {
          title: m(msg`Send SIGKILL to process ${{ pid }}? This cannot be handled by the process.`),
          destructive: true,
        };
        return signaling.evolve({
          confirming: ConfirmDialog.opened(question, { source, pid, startTimeMs, signal }),
        });
      },
      PressedConfirmSignal: ($) => {
        const confirming = $.model.confirming;
        if (confirming === null || !confirming.open) return $.model;
        return $.evolve({ confirming: ConfirmDialog.closed }).run(
          SignalProcess.make(confirming.subject),
        );
      },
      CancelledSignal: ($) =>
        $.model.confirming?.open === true
          ? $.evolve({ confirming: ConfirmDialog.closed, signalingKey: null })
          : $.model,
      CompletedSignal: ($, { source, signal, pid, signaled, message, error }) => {
        const m = messagesFor($.reads.i18n.locale);
        const settled = $.evolve({ signalingKey: null });
        const refresh =
          source === "processes"
            ? [FetchDiagnostics.make({ kind: "processes" })]
            : ([] as ReadonlyArray<ReturnType<typeof FetchDiagnostics.make>>);
        const couldNotSend = m(msg`Could not send ${{ signal }}`);
        if (error !== null) {
          return $.evolve({
            signalingKey: null,
            notice: { tone: "error", title: couldNotSend, description: m(error) },
          });
        }
        if (signaled) return settled.run(...refresh);
        if (isStaleProcessSignalMessage(message ?? undefined)) {
          return $.evolve({
            signalingKey: null,
            notice: {
              tone: "info",
              title: m(msg("Process already exited")),
              description: m(
                msg("The process is not a child of the T3 Server. It might already have exited."),
              ),
            },
          }).run(...refresh);
        }
        return $.evolve({
          signalingKey: null,
          notice: {
            tone: "error",
            title: couldNotSend,
            description:
              message ??
              (source === "processes"
                ? m(msg`Failed to send ${{ signal }}.`)
                : m(msg`Failed to send ${{ signal }} to process ${{ pid }}.`)),
          },
        }).run(...refresh);
      },
      DismissedNotice: ($) => $.evolve({ notice: null }),
      SucceededFetchProcessDiagnostics: ($, { processes }) =>
        $.evolve({ processes, processError: null, loadingProcesses: false }),
      SucceededFetchTraceDiagnostics: ($, { trace }) =>
        $.evolve({ trace, traceError: null, loadingTrace: false }),
      FailedFetchDiagnostics: ($, { kind, message }) => {
        const error = messagesFor($.reads.i18n.locale)(message);
        return kind === "processes"
          ? $.evolve({ processError: error, loadingProcesses: false })
          : $.evolve({ traceError: error, loadingTrace: false });
      },
      PressedRefreshProcesses: ($) =>
        $.evolve({ loadingProcesses: true }).run(FetchDiagnostics.make({ kind: "processes" })),
      PressedRefreshTrace: ($) =>
        $.evolve({ loadingTrace: true }).run(FetchDiagnostics.make({ kind: "trace" })),
      SelectedHistoryWindow: ($, { windowMs }) =>
        $.evolve({ historyWindowMs: windowMs, loadingHistory: true }).run(fetchHistory(windowMs)),
      PressedRefreshHistory: ($) =>
        $.evolve({ loadingHistory: true }).run(fetchHistory($.model.historyWindowMs)),
      TickedHistory: ($) => $.run(fetchHistory($.model.historyWindowMs)),
      PickedEnvironment: ($, { environmentId }) =>
        $.emit(DiagnosticsSettingsEvents.SelectedEnvironment({ environmentId })),
      ReceivedLogsFolder: ($, { folder }) => $.evolve({ logsFolder: folder }),
      PressedOpenLogsFolder: ($) => {
        const folder = $.model.logsFolder;
        if (folder === null || $.model.openingLogsFolder) return $.model;
        const environmentId = $.props.environmentId ?? $.props.serverSummary?.environmentId ?? "";
        const label = $.props.environments
          ?.find((environment) => environment.environmentId === environmentId)
          ?.label.trim();
        return $.evolve({ openingLogsFolder: true, logsFolderError: null }).run(
          OpenLogsFolder.make({
            path: folder.path,
            editors: folder.editors,
            environmentName: label || environmentId,
          }),
        );
      },
      SucceededOpenLogsFolder: ($) => $.evolve({ openingLogsFolder: false }),
      FailedOpenLogsFolder: ($, { message }) =>
        $.evolve({
          openingLogsFolder: false,
          logsFolderError: messagesFor($.reads.i18n.locale)(message),
        }),
      ToggledExpandedText: ($, { key }) =>
        $.evolve({
          expandedTexts: (keys) =>
            keys.includes(key) ? keys.filter((entry) => entry !== key) : [...keys, key],
        }),
      SucceededFetchResourceHistory: ($, { history }) =>
        $.evolve({ history, historyError: null, loadingHistory: false }),
      FailedFetchResourceHistory: ($, { message }) =>
        $.evolve({
          loadingHistory: false,
          historyError: messagesFor($.reads.i18n.locale)(message),
        }),
    },
    subscriptions: ({ model }) => [
      Subscription.make(
        "logs-folder",
        Stream.unwrap(
          Effect.map(ServerConfig.ServerConfig, (service) =>
            service.config.pipe(
              ServerConfig.selectConfig(["observability", "availableEditors"], (config) =>
                DiagnosticsSettingsMessage.ReceivedLogsFolder({
                  folder: config.observability.logsDirectoryPath
                    ? {
                        path: config.observability.logsDirectoryPath,
                        editors: config.availableEditors,
                      }
                    : null,
                }),
              ),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
      // apps/web refetches every 5 s; the server samples processes only while someone reads them.
      Subscription.make(
        "resource-history-poll",
        Stream.tick("5 seconds").pipe(
          Stream.drop(1),
          Stream.map(() => DiagnosticsSettingsMessage.TickedHistory()),
        ),
      ),
      Subscription.make(
        `resource-telemetry:${model.telemetryEpoch}`,
        Stream.unwrap(
          Effect.map(SettingsDataApi.SettingsDataApi, (api) =>
            api.resourceTelemetry.pipe(
              Stream.map((snapshot) => DiagnosticsSettingsMessage.ReceivedTelemetry({ snapshot })),
              Stream.catch((error) =>
                Stream.make(
                  DiagnosticsSettingsMessage.FailedTelemetry({
                    message: SettingsDataApi.dataErrorText(error),
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const processes = model.processes;
      const history = model.history;
      const trace = model.trace;
      const processesInitialLoading = model.loadingProcesses && processes === null;
      const historyInitialLoading = model.loadingHistory && history === null;
      const traceInitialLoading = model.loadingTrace && trace === null;
      const collapsedPids = new Set(model.collapsedPids);
      const parentPids = new Set(processes?.processes.map((process) => process.ppid));
      const visibleProcesses = visibleProcessTree(processes?.processes ?? [], collapsedPids);
      const historyProcesses = history?.processes ?? [];
      const signal = (
        source: "telemetry" | "processes",
        pid: number,
        startTimeMs: number,
        signalName: ServerProcessSignal,
      ) =>
        DiagnosticsSettingsMessage.PressedSignal({ source, pid, startTimeMs, signal: signalName });

      const processRow = (process: SettingsDataApi.DataProcess) => {
        const name = formatProcessName(process);
        const isExpanded = !collapsedPids.has(process.pid);
        return h.tr
          .key(String(process.pid))
          .class("hover:bg-muted/20")
          .children(
            h.td.class("px-4 py-2 align-middle sm:pl-5").children(
              h.div
                .class("grid min-w-0 grid-cols-[1.25rem_0.375rem_minmax(0,1fr)] items-center gap-2")
                .attr("style", `padding-left:${Math.min(process.depth, 6) * 10}px`)
                .children(
                  parentPids.has(process.pid)
                    ? Button(h, {
                        size: "icon-micro",
                        variant: "ghost-muted",
                        onPress: DiagnosticsSettingsMessage.ToggledProcess({ pid: process.pid }),
                      })
                        .attr(
                          "aria-label",
                          isExpanded ? m(msg`Collapse ${{ name }}`) : m(msg`Expand ${{ name }}`),
                        )
                        .children(icon(h, isExpanded ? ChevronDown : ChevronRight, "size-3.5"))
                    : h.span.class("size-5 shrink-0").attr("aria-hidden", "true"),
                  h.span.class("size-1.5 shrink-0 rounded-full bg-success/80"),
                  h.span
                    .class("min-w-0 truncate font-medium text-foreground")
                    .attr("title", process.command)
                    .children(name),
                ),
            ),
            h.td
              .class("px-3 py-2 text-right align-middle font-mono tabular-nums")
              .children(`${formatCpuPercent(process.cpuPercent)}%`),
            h.td
              .class("px-3 py-2 text-right align-middle font-mono tabular-nums")
              .children(formatBytes(process.rssBytes)),
            h.td
              .class("px-3 py-2 align-middle text-muted-foreground")
              .children(
                h.span
                  .class("block truncate")
                  .attr("title", process.command)
                  .children(process.command),
              ),
            h.td
              .class(
                "px-3 py-2 text-right align-middle font-mono tabular-nums text-muted-foreground",
              )
              .children(String(process.pid)),
            h.td
              .class("truncate px-3 py-2 align-middle text-muted-foreground")
              .children(formatProcessType(process, m)),
            h.td.class("p-2 align-middle sm:pr-4").children(
              ProcessSignalActions(h, {
                rowKey: `${process.pid}:${process.startTimeMs}`,
                disabled: model.signalingKey !== null,
                onSignal: (signalName) =>
                  signal("processes", process.pid, process.startTimeMs, signalName),
                m,
              }),
            ),
          );
      };

      const shallowestChildDepth = (history?.processes ?? []).reduce<number | null>(
        (minDepth, process) =>
          process.isServerRoot
            ? minDepth
            : minDepth === null
              ? process.depth
              : Math.min(minDepth, process.depth),
        null,
      );
      const maxCpuPercent = Math.max(
        1,
        ...(history?.buckets ?? []).map((bucket) => bucket.maxCpuPercent),
      );

      return Settings.Page(h, { width: "expanded", gap: "loose" }).children(
        model.notice
          ? Alert(h, { variant: model.notice.tone })
              .attr("role", "status")
              .children(
                h.div.class("flex items-start justify-between gap-3").children(
                  h.div.children(
                    h.div.class("font-medium").children(model.notice.title),
                    h.div.class("text-xs").children(model.notice.description),
                  ),
                  Button(h, {
                    size: "icon-micro",
                    variant: "ghost-muted",
                    onPress: DiagnosticsSettingsMessage.DismissedNotice(),
                  })
                    .attr("aria-label", m(msg("Dismiss")))
                    .children(Icons.x(h, 12)),
                ),
              )
          : null,
        ResourceMonitorSections(
          h,
          {
            snapshot: model.snapshot,
            nowMs: appClockMs(h.reads.now),
            telemetryError: model.telemetryError,
            retrying: model.retrying,
            timelineWindowMs: model.timelineWindowMs,
            timeline: model.timeline,
            timelineError: model.timelineError,
            loadingTimeline: model.loadingTimeline,
            collapsed: model.collapsedTelemetry,
            signalingKey: model.signalingKey,
          },
          {
            refreshTelemetry: DiagnosticsSettingsMessage.PressedRefreshTelemetry(),
            retryMonitor: DiagnosticsSettingsMessage.PressedRetryMonitor(),
            selectTimelineWindow: (windowMs) =>
              DiagnosticsSettingsMessage.SelectedTimelineWindow({ windowMs }),
            refreshTimeline: DiagnosticsSettingsMessage.PressedRefreshTimeline(),
            toggleProcess: (key) => DiagnosticsSettingsMessage.ToggledTelemetryProcess({ key }),
            signal: (process, signalName) =>
              signal("telemetry", process.identity.pid, process.identity.startTimeMs, signalName),
          },
          m,
        ),
        IconSection(h, {
          title: m(msg("Live Processes")),
          headerAction: h.div
            .class("flex items-center gap-1.5")
            .children(
              LastChecked(h, processes?.readAt ?? null, m, appClockMs(h.reads.now)),
              DiagnosticsRefreshButton(
                h,
                model.loadingProcesses,
                m(msg("Refresh process diagnostics")),
                DiagnosticsSettingsMessage.PressedRefreshProcesses(),
              ),
            ),
          children: [
            StatsGrid(h, [
              StatBlock(h, {
                m,
                label: m(msg("Child Processes")),
                value: processes ? formatCount(processes.processCount) : "...",
              }),
              StatBlock(h, {
                m,
                label: m(msg("CPU")),
                value: processes ? `${formatCpuPercent(processes.totalCpuPercent)}%` : "...",
                tooltip: m(
                  msg(
                    "Total CPU across live child processes of the current server process. The desktop shell and other parent processes are not included.",
                  ),
                ),
              }),
              StatBlock(h, {
                m,
                label: m(msg("Memory")),
                value: processes ? formatBytes(processes.totalRssBytes) : "...",
                tooltip: m(
                  msg(
                    "Total resident memory across live child processes of the current server process. The desktop shell and other parent processes are not included.",
                  ),
                ),
              }),
              StatBlock(h, {
                m,
                label: m(msg("Server PID")),
                value: processes ? String(processes.serverPid) : "...",
              }),
            ]),
            ErrorList(h, [
              processes?.error ? { text: processes.error } : null,
              model.processError ? { text: model.processError } : null,
            ]),
            h.div.class("border-t border-border/60").children(
              VirtualTable(h, {
                key: "live-processes",
                viewportClass: "max-h-[min(64vh,44rem)] w-full max-w-full",
                tableClass: "w-full min-w-[1040px] table-fixed text-left text-xs",
                columnWidths: [
                  "w-[24%]",
                  "w-[8%]",
                  "w-[10%]",
                  "w-[33%]",
                  "w-[8%]",
                  "w-[11%]",
                  "w-[6%]",
                ],
                head: h.thead
                  .class(
                    "sticky top-0 z-10 border-b border-border/60 bg-card text-2xs uppercase tracking-widest text-muted-foreground/70",
                  )
                  .children(
                    h.tr.children(
                      h.th.class("px-4 py-2 font-semibold sm:pl-5").children(m(msg("Name"))),
                      h.th.class("px-3 py-2 text-right font-semibold").children(m(msg("CPU"))),
                      h.th.class("px-3 py-2 text-right font-semibold").children(m(msg("Memory"))),
                      h.th.class("px-3 py-2 font-semibold").children(m(msg("Command"))),
                      h.th.class("px-3 py-2 text-right font-semibold").children(m(msg("PID"))),
                      h.th.class("px-3 py-2 font-semibold").children(m(msg("Type"))),
                      h.th.class("p-2 text-right font-semibold sm:pr-4").children(m(msg("Kill"))),
                    ),
                  ),
                keys: visibleProcesses.map((process) => String(process.pid)),
                empty: h.tr.children(
                  h.td
                    .attr("colspan", "7")
                    .class("px-4 py-4 text-xs text-muted-foreground sm:px-5")
                    .children(
                      processesInitialLoading
                        ? m(msg("Loading live processes..."))
                        : m(msg("No live descendant processes found.")),
                    ),
                ),
                row: (index) => processRow(visibleProcesses[index]!),
              }),
            ),
          ],
        }),
        IconSection(h, {
          title: m(msg("Resource History")),
          headerAction: h.div.class("flex items-center gap-1.5").children(
            SegmentedControl(h, {
              key: "history-window",
              label: m(msg("Process history period")),
              value: String(model.historyWindowMs),
              options: HISTORY_WINDOWS.map((entry) => ({
                value: String(entry.windowMs),
                label: formatHistoryWindowLabel(entry.windowMs, m),
              })),
              onChange: (value) =>
                DiagnosticsSettingsMessage.SelectedHistoryWindow({ windowMs: Number(value) }),
            }),
            LastChecked(h, history?.readAt ?? null, m, appClockMs(h.reads.now)),
            DiagnosticsRefreshButton(
              h,
              model.loadingHistory,
              m(msg("Refresh resource history")),
              DiagnosticsSettingsMessage.PressedRefreshHistory(),
            ),
          ),
          children: [
            StatsGrid(h, [
              StatBlock(h, {
                m,
                label: m(msg("CPU Time")),
                value: history ? formatCpuTime(history.totalCpuSeconds, m) : "...",
                tooltip: m(
                  msg(
                    "Approximate active CPU time for the T3 server root process and its descendants during the selected window. It grows only while sampled processes use CPU and older samples leave as the window moves.",
                  ),
                ),
              }),
              StatBlock(h, {
                m,
                label: m(msg("Samples")),
                value: history ? formatCount(history.sampleCount) : "...",
                tooltip: m(
                  msg(
                    "In-memory process samples retained by the server. The server samples only while diagnostics is open, and this resets when the server restarts.",
                  ),
                ),
              }),
              StatBlock(h, {
                m,
                label: m(msg("Interval")),
                value: history
                  ? history.sampleIntervalMs === 0
                    ? m(msg("On demand"))
                    : formatDiagnosticsDuration(history.sampleIntervalMs)
                  : "...",
              }),
              StatBlock(h, {
                m,
                label: m(msg("Processes")),
                value: history ? formatCount(history.processes.length) : "...",
              }),
            ]),
            ErrorList(h, [
              history?.error ? { text: history.error } : null,
              model.historyError ? { text: model.historyError } : null,
            ]),
            h.div.class("border-t border-border/60 px-4 py-3 sm:px-5").children(
              h.div
                .class("flex h-28 items-end gap-1 overflow-hidden rounded-sm bg-muted/10 p-2")
                .children(
                  (history?.buckets ?? []).map((bucket, index) => {
                    const peakHeight = Math.max(2, (bucket.maxCpuPercent / maxCpuPercent) * 100);
                    const averageHeight = Math.max(2, (bucket.avgCpuPercent / maxCpuPercent) * 100);
                    const average = formatCpuPercent(bucket.avgCpuPercent);
                    const peak = formatCpuPercent(bucket.maxCpuPercent);
                    // apps/web shows this in a tooltip; the src/ui Tooltip takes only a <button>.
                    return h.div
                      .key(`${bucket.startedAt}:${index}`)
                      .attr("title", m(msg`Avg ${{ average }}%, peak ${{ peak }}%`))
                      .class("flex h-full min-w-1 flex-1 items-end")
                      .children(
                        h.div
                          .class("relative h-full w-full")
                          .children(
                            h.span
                              .class("sr-only")
                              .children(m(msg`Average CPU ${{ average }}%, peak CPU ${{ peak }}%`)),
                            h.div
                              .class("absolute inset-x-0 bottom-0 rounded-t-sm bg-foreground/15")
                              .attr("style", `height:${peakHeight}%`),
                            h.div
                              .class("absolute inset-x-0 bottom-0 rounded-t-sm bg-foreground/60")
                              .attr("style", `height:${averageHeight}%`),
                          ),
                      );
                  }),
                ),
            ),
            h.div.class("border-t border-border/60").children(
              VirtualTable(h, {
                key: "history-processes",
                viewportClass: "max-h-[min(64vh,44rem)] w-full max-w-full",
                tableClass: "w-full min-w-[980px] table-fixed text-left text-xs",
                columnWidths: [
                  "w-[24%]",
                  "w-[10%]",
                  "w-[10%]",
                  "w-[10%]",
                  "w-[10%]",
                  "w-[10%]",
                  "w-[16%]",
                  "w-[10%]",
                ],
                head: h.thead
                  .class(
                    "sticky top-0 z-10 border-b border-border/60 bg-card text-2xs uppercase tracking-widest text-muted-foreground/70",
                  )
                  .children(
                    h.tr.children(
                      h.th.class("px-4 py-2 font-semibold sm:pl-5").children(m(msg("Process"))),
                      ...[
                        m(msg("CPU Time")),
                        m(msg("Current")),
                        m(msg("Average")),
                        m(msg("Peak")),
                        m(msg("Max Mem")),
                      ].map((label) =>
                        h.th.key(label).class("px-3 py-2 text-right font-semibold").children(label),
                      ),
                      h.th.class("px-3 py-2 font-semibold").children(m(msg("Command"))),
                      h.th
                        .class("px-3 py-2 text-right font-semibold sm:pr-5")
                        .children(m(msg("PID"))),
                    ),
                  ),
                keys: historyProcesses.map((process) => process.key),
                empty: h.tr.children(
                  h.td
                    .attr("colspan", "8")
                    .class("px-4 py-4 text-xs text-muted-foreground sm:px-5")
                    .children(
                      historyInitialLoading
                        ? m(msg("Collecting process resource samples..."))
                        : m(msg("No process resource samples found for this window.")),
                    ),
                ),
                row: (index) => {
                  const process = historyProcesses[index]!;
                  const name = formatShortProcessName(process);
                  const visualDepth =
                    process.isServerRoot || shallowestChildDepth === null
                      ? 0
                      : Math.max(1, process.depth - shallowestChildDepth + 1);
                  const num = "px-3 py-2 text-right align-middle font-mono tabular-nums";
                  return h.tr
                    .key(process.key)
                    .class("hover:bg-muted/20")
                    .children(
                      h.td.class("px-4 py-2 align-middle sm:pl-5").children(
                        h.div
                          .class(
                            "grid min-w-0 grid-cols-[1.25rem_0.375rem_minmax(0,1fr)] items-center gap-2",
                          )
                          .attr("style", `padding-left:${Math.min(visualDepth, 6) * 10}px`)
                          .attr(
                            "aria-label",
                            process.isServerRoot
                              ? m(msg`Root process ${{ name }}`)
                              : m(msg`Child process ${{ name }}`),
                          )
                          .children(
                            h.span.class("size-5 shrink-0").attr("aria-hidden", "true"),
                            h.span.class(
                              cn(
                                "size-1.5 shrink-0 rounded-full",
                                process.isServerRoot ? "bg-warning/90" : "bg-success/80",
                              ),
                            ),
                            h.span
                              .class("min-w-0 truncate font-medium text-foreground")
                              .attr("title", process.command)
                              .children(name),
                          ),
                      ),
                      h.td.class(num).children(formatCpuTime(process.cpuSeconds, m)),
                      h.td.class(num).children(`${formatCpuPercent(process.currentCpuPercent)}%`),
                      h.td.class(num).children(`${formatCpuPercent(process.avgCpuPercent)}%`),
                      h.td.class(num).children(`${formatCpuPercent(process.maxCpuPercent)}%`),
                      h.td.class(num).children(formatBytes(process.maxRssBytes)),
                      h.td
                        .class("px-3 py-2 align-middle text-muted-foreground")
                        .children(
                          h.span
                            .class("block truncate")
                            .attr("title", process.command)
                            .children(process.command),
                        ),
                      h.td
                        .class(`${num} text-muted-foreground sm:pr-5`)
                        .children(String(process.pid)),
                    );
                },
              }),
            ),
          ],
        }),
        IconSection(h, {
          title: m(msg("Trace Diagnostics")),
          headerAction: h.div.class("flex items-center gap-1.5").children(
            LastChecked(h, trace?.readAt ?? null, m, appClockMs(h.reads.now)),
            Tooltip.Trigger(h, {
              key: "open-logs-folder",
              label: m(msg("Open logs folder")),
              render: (trigger) =>
                Button(h, {
                  element: trigger(h.button),
                  size: "icon-xs",
                  variant: "ghost-muted",
                  disabled: model.logsFolder === null || model.openingLogsFolder,
                  onPress: DiagnosticsSettingsMessage.PressedOpenLogsFolder(),
                })
                  .attr("aria-label", m(msg("Open logs folder")))
                  .children(icon(h, FolderOpen, "")),
            }),
            DiagnosticsRefreshButton(
              h,
              model.loadingTrace,
              m(msg("Refresh trace diagnostics")),
              DiagnosticsSettingsMessage.PressedRefreshTrace(),
            ),
          ),
          children: [
            StatsGrid(h, [
              StatBlock(h, {
                m,
                label: m(msg("Spans")),
                value: trace ? formatCount(trace.recordCount) : "...",
              }),
              StatBlock(h, {
                m,
                label: m(msg("Failures")),
                value: trace ? formatCount(trace.failureCount) : "...",
                tone: trace && trace.failureCount > 0 ? "danger" : "default",
              }),
              StatBlock(h, {
                m,
                label: m(msg("Slow Spans")),
                value: trace ? formatCount(trace.slowSpanCount) : "...",
                tooltip: trace
                  ? m(
                      msg`Spans with a duration of ${{ duration: formatDiagnosticsDuration(trace.slowSpanThresholdMs) }} or longer.`,
                    )
                  : m(msg("Spans at or above the configured slow-span threshold.")),
                tone: trace && trace.slowSpanCount > 0 ? "warning" : "default",
              }),
              StatBlock(h, {
                m,
                label: m(msg("Parse Errors")),
                value: trace ? formatCount(trace.parseErrorCount) : "...",
                tone: trace && trace.parseErrorCount > 0 ? "warning" : "default",
              }),
            ]),
            ErrorList(h, [
              model.logsFolderError ? { text: model.logsFolderError } : null,
              trace?.error ? { text: trace.error } : null,
              model.traceError ? { text: model.traceError } : null,
            ]),
          ],
        }),
        IconSection(h, {
          title: m(msg("Latest Failures")),
          children: [
            trace && trace.latestFailures.length > 0
              ? DiagnosticsTable(h, {
                  headers: [m(msg("Span")), m(msg("Cause")), m(msg("Duration")), m(msg("Ended"))],
                  rows: trace.latestFailures.map((failure, index) =>
                    h.tr.key(`${failure.name}:${failure.endedAt}:${index}`).children(
                      h.td
                        .class(
                          "px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5",
                        )
                        .children(failure.name),
                      h.td
                        .class("max-w-[360px] px-4 py-3 align-top text-muted-foreground")
                        .children(
                          ExpandableText(h, {
                            m,
                            key: `failure:${failure.name}:${failure.cause}:${index}`,
                            text: failure.cause,
                            expanded: model.expandedTexts,
                          }),
                        ),
                      h.td
                        .class("px-4 py-3 align-top font-mono tabular-nums")
                        .children(formatDiagnosticsDuration(failure.durationMs)),
                      h.td
                        .class(
                          "whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground last:sm:pr-5",
                        )
                        .children(RelativeNoWrap(failure.endedAt, m, appClockMs(h.reads.now))),
                    ),
                  ),
                })
              : EmptyRows(
                  h,
                  traceInitialLoading
                    ? m(msg("Loading failures..."))
                    : m(msg("No failed spans found.")),
                ),
          ],
        }),
        IconSection(h, {
          title: m(msg("Most Common Failures")),
          children: [
            trace && trace.commonFailures.length > 0
              ? DiagnosticsTable(h, {
                  headers: [m(msg("Span")), m(msg("Count")), m(msg("Cause")), m(msg("Last Seen"))],
                  minTableWidth: "min-w-[760px]",
                  rows: trace.commonFailures.map((failure, index) =>
                    h.tr.key(`${failure.name}:${failure.cause}:${index}`).children(
                      h.td
                        .class(
                          "px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5",
                        )
                        .children(failure.name),
                      h.td
                        .class("px-4 py-3 align-top font-mono tabular-nums")
                        .children(formatCount(failure.count)),
                      h.td
                        .class("max-w-[360px] px-4 py-3 align-top text-muted-foreground")
                        .children(
                          ExpandableText(h, {
                            m,
                            key: `failure:${failure.name}:${failure.cause}:${index}`,
                            text: failure.cause,
                            expanded: model.expandedTexts,
                          }),
                        ),
                      h.td
                        .class(
                          "w-px whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground last:sm:pr-5",
                        )
                        .children(RelativeNoWrap(failure.lastSeenAt, m, appClockMs(h.reads.now))),
                    ),
                  ),
                })
              : EmptyRows(
                  h,
                  traceInitialLoading
                    ? m(msg("Loading failure groups..."))
                    : m(msg("No repeated failures found.")),
                ),
          ],
        }),
        IconSection(h, {
          title: m(msg("Slowest Spans")),
          children: [
            trace && trace.slowestSpans.length > 0
              ? DiagnosticsTable(h, {
                  headers: [m(msg("Span")), m(msg("Duration")), m(msg("Ended")), m(msg("Trace"))],
                  minTableWidth: "min-w-[900px]",
                  columnWidths: ["w-[44%]", "w-[14%]", "w-[12%]", "w-[30%]"],
                  rows: trace.slowestSpans.map((span, index) =>
                    h.tr
                      .key(`${span.traceId}:${index}`)
                      .children(
                        h.td
                          .class(
                            "px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5",
                          )
                          .children(span.name),
                        h.td
                          .class("px-4 py-3 align-top font-mono tabular-nums")
                          .children(formatDiagnosticsDuration(span.durationMs)),
                        h.td
                          .class(
                            "w-px whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground",
                          )
                          .children(RelativeNoWrap(span.endedAt, m, appClockMs(h.reads.now))),
                        h.td
                          .class(
                            "min-w-0 whitespace-nowrap px-4 py-3 align-top text-muted-foreground last:sm:pr-5",
                          )
                          .children(TraceIdCell(h, `${span.traceId}:${index}`, span.traceId, m)),
                      ),
                  ),
                })
              : EmptyRows(
                  h,
                  traceInitialLoading ? m(msg("Loading slow spans...")) : m(msg("No spans found.")),
                ),
          ],
        }),
        IconSection(h, {
          title: m(msg("Span Logs")),
          children: [
            trace && trace.logs.length > 0
              ? scroller(h, "w-full max-w-full").children(
                  h.table.class("w-full min-w-[920px] table-fixed text-left text-xs").children(
                    colgroup(h, ["w-[11%]", "w-[9%]", "w-[24%]", "w-[26%]", "w-[30%]"]),
                    h.thead
                      .class(
                        "border-b border-border/60 text-2xs uppercase tracking-widest text-muted-foreground/70",
                      )
                      .children(
                        h.tr.children(
                          h.th
                            .class("whitespace-nowrap px-4 py-2.5 font-semibold sm:pl-5")
                            .children(m(msg("Time"))),
                          h.th
                            .class("whitespace-nowrap px-4 py-2.5 font-semibold")
                            .children(m(msg("Level"))),
                          h.th
                            .class("whitespace-nowrap px-4 py-2.5 font-semibold")
                            .children(m(msg("Span"))),
                          h.th
                            .class("whitespace-nowrap px-4 py-2.5 font-semibold")
                            .children(m(msg("Message"))),
                          h.th
                            .class("whitespace-nowrap px-4 py-2.5 font-semibold sm:pr-5")
                            .children(m(msg("Trace"))),
                        ),
                      ),
                    h.tbody.class("divide-y divide-border/60").children(
                      trace.logs.map((log, index) =>
                        h.tr
                          .key(`${log.seenAt}:${index}`)
                          .class("hover:bg-muted/15")
                          .children(
                            h.td
                              .class(
                                "whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground sm:pl-5",
                              )
                              .children(RelativeNoWrap(log.seenAt, m, appClockMs(h.reads.now))),
                            h.td
                              .class("px-4 py-3 align-top")
                              .children(
                                h.span
                                  .class(
                                    "inline-flex rounded bg-muted px-1.5 py-0.5 font-mono text-2xs font-medium uppercase text-foreground/80",
                                  )
                                  .children(log.level),
                              ),
                            h.td
                              .class("px-4 py-3 align-top")
                              .children(
                                h.div
                                  .class("truncate font-medium text-foreground")
                                  .children(log.spanName),
                              ),
                            h.td.class("px-4 py-3 align-top text-muted-foreground").children(
                              ExpandableText(h, {
                                m,
                                key: `log:${log.seenAt}:${index}`,
                                text: log.message,
                                expanded: model.expandedTexts,
                                collapsedClass: "line-clamp-2",
                                expandLabel: m(msg("Show full message")),
                              }),
                            ),
                            h.td
                              .class(
                                "min-w-0 whitespace-nowrap px-4 py-3 align-top text-muted-foreground sm:pr-5",
                              )
                              .children(
                                (() => {
                                  const traceId = logTraceId(log);
                                  return traceId
                                    ? TraceIdCell(h, `log:${log.seenAt}:${index}`, traceId, m)
                                    : null;
                                })(),
                              ),
                          ),
                      ),
                    ),
                  ),
                )
              : EmptyRows(
                  h,
                  traceInitialLoading
                    ? m(msg("Loading recent logs..."))
                    : m(msg("No warnings or errors found.")),
                ),
          ],
        }),
        IconSection(h, {
          title: m(msg("Top Span Names")),
          children: [
            trace && trace.topSpans.length > 0
              ? DiagnosticsTable(h, {
                  headers: [
                    m(msg("Span")),
                    m(msg("Count")),
                    m(msg("Failures")),
                    m(msg("Average")),
                    m(msg("Max")),
                  ],
                  minTableWidth: "min-w-[760px]",
                  columnWidths: ["w-[48%]", "w-[13%]", "w-[13%]", "w-[13%]", "w-[13%]"],
                  rows: trace.topSpans.map((span) =>
                    h.tr
                      .key(span.name)
                      .children(
                        h.td
                          .class(
                            "px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5",
                          )
                          .children(span.name),
                        h.td
                          .class("whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums")
                          .children(formatCount(span.count)),
                        h.td
                          .class("whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums")
                          .children(formatCount(span.failureCount)),
                        h.td
                          .class("whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums")
                          .children(formatDiagnosticsDuration(span.averageDurationMs)),
                        h.td
                          .class(
                            "whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums last:sm:pr-5",
                          )
                          .children(formatDiagnosticsDuration(span.maxDurationMs)),
                      ),
                  ),
                })
              : EmptyRows(
                  h,
                  traceInitialLoading ? m(msg("Loading span names...")) : m(msg("No spans found.")),
                ),
          ],
        }),
        // As in apps/web, the export form waits for the first reads so search targets settle.
        processesInitialLoading || historyInitialLoading || traceInitialLoading
          ? null
          : DiagnosticsTelemetryExport(h, {
              props: {
                environmentId: h.props.environmentId,
                environments: h.props.environments,
              },
              onEmit: ({ environmentId }) =>
                DiagnosticsSettingsMessage.PickedEnvironment({ environmentId }),
            }),
        ConfirmDialog.Root(h, {
          m,
          state: model.confirming,
          onConfirm: DiagnosticsSettingsMessage.PressedConfirmSignal(),
          onCancel: DiagnosticsSettingsMessage.CancelledSignal(),
        }),
      );
    },
  })
  .pipe(
    Component.provide(FetchDiagnostics.layer),
    Component.provide(SignalProcess.layer),
    Component.provide(FetchResourceHistory.layer),
    Component.provide(FetchTimeline.layer),
    Component.provide(RetryMonitor.layer),
    Component.provide(OpenLogsFolder.layer),
  );
