import {
  EnvironmentId,
  GuestShareId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import { runFoldsAfterLatestRunChange } from "@t3tools/client-runtime/work-log/run-folds";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { TimestampFormat } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";

import { PlainButton, Skeleton, VirtualList } from "../../ui/index.ts";
import { FollowReadAloudTimeline } from "./ReadAloud.ts";
import { Icons } from "../Icons.ts";
import {
  AnchorEndSpace,
  PrefetchEarlierHistory,
  SelectedItems,
  TrackSelectedItems,
  TrackTimelineNavigation,
} from "./mounts.ts";
import { LoadThreadFindText } from "../../queries/LoadThreadFindText.ts";
import { findInRows } from "./threadFind.ts";
import { activeAgentsLabel, AgentRequest, agentLayout } from "./timelineAgents.ts";
import { assistantShowsMeta, ThreadRow } from "../../domain/thread/timeline.ts";
import {
  formatTime,
  needsTimelineRowQueries,
  SimpleTimelineRowCore,
  TimelineRowCore,
  TimelineRowEvents,
  TimelineRowLayers,
  timelineRowEventFields,
} from "./TimelineRow.ts";

/** Where to scroll: a row, or the end when `rowId` is null. Each new `nonce` scrolls again. */
export const ScrollRequest = Schema.Struct({
  rowId: Schema.NullOr(Schema.String),
  nonce: Schema.Number,
  /** Where the row lands; the top when omitted. */
  align: Schema.optional(Schema.Literals(["start", "center"])),
});
export type ScrollRequest = typeof ScrollRequest.Type;

const LatestRun = Schema.Struct({ runId: RunId, status: OrchestrationV2RunStatus });
type LatestRun = typeof LatestRun.Type;

const runFoldId = (runId: string) => `fold:${runId}`;

export const ThreadTimelineProps = Schema.Struct({
  rows: Schema.Array(ThreadRow),
  threadId: ThreadId,
  theme: Schema.Literals(["dark", "light"]),
  busy: Schema.Boolean,
  findQuery: Schema.String,
  readOnly: Schema.Boolean,
  /** apps/web's canForkInView: a pane that cannot fork, as a subagent's, offers no fork. */
  noFork: Schema.optional(Schema.Boolean),
  /** The session may change the environment's settings: approval rows offer to remember. */
  canRememberApproval: Schema.optional(Schema.Boolean),
  guestShareId: Schema.NullOr(GuestShareId),
  hasEarlier: Schema.Boolean,
  loadingEarlier: Schema.Boolean,
  earlierError: Schema.NullOr(Schema.String),
  /** Turns a jump skipped, each drawn before its row (the end when null) to load on press. */
  historyGaps: Schema.optional(
    Schema.Array(Schema.Struct({ seamItemId: Schema.String, rowId: Schema.NullOr(Schema.String) })),
  ),
  scrollRequest: ScrollRequest,
  /** Each new value eases the list to the conversation's start: apps/web's composer Home. */
  scrollToStart: Schema.optional(Schema.Number),
  /** Where the thread opens isn't decided yet: the rows stay unpainted until it is. */
  holdOpening: Schema.optional(Schema.Boolean),
  /**
   * Where the reader was when this thread was last on screen, read as the list mounts: a row, or
   * the end when null. The list opens there instead of replaying `scrollRequest`, which it already
   * followed. A newer request takes over.
   */
  resume: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * The message just sent, held near the top while its reply comes in, as apps/web's anchored
   * turn: the list stops following the end and leaves room below so the message can reach the top.
   */
  anchorRowId: Schema.optional(Schema.NullOr(Schema.String)),
  /** False while the thread stays mounted but hidden; its MCP apps close until it shows. */
  onScreen: Schema.optional(Schema.Boolean),
  /** The row a citation jumped to; its plan shows until the reader collapses it, per nonce. */
  citation: Schema.optional(Schema.Struct({ rowId: Schema.String, nonce: Schema.Number })),
  /** The 12/24-hour setting; the locale's when unset. */
  timestampFormat: Schema.optional(TimestampFormat),
  /** The thread's checkout, for file links in its markdown. */
  cwd: Schema.optional(Schema.String),
  /** The thread's environment, where work entries read their full output; none for a guest. */
  environmentId: Schema.optional(EnvironmentId),
  /** The owner can show HTML and PDF files in the thread's integrated browser. */
  canOpenInBrowser: Schema.optional(Schema.Boolean),
  /** Drawn in a thread pop-out, which has no side panel to open a linked thread in. */
  inPopout: Schema.optional(Schema.Boolean),
  /** The owner shows this thread's Diff beside it, which a file link's menu can open. */
  opensDiff: Schema.optional(Schema.Boolean),
  /** A published page's selection offers Cite, and with "cite-and-ask" Ask in side chat too. */
  htmlRenderSelection: Schema.optional(Schema.Literals(["cite", "cite-and-ask"])),
  /** The thread's host runs Windows: command labels read its shells' paths. */
  windowsHost: Schema.optional(Schema.Boolean),
  /** False where the thread's host cannot open Windows drive paths; find reads them as code. */
  windowsDrivePaths: Schema.optional(Schema.Boolean),
  /**
   * A selector for the element that scrolls the list. Without one the list looks for the nearest
   * scrolling ancestor, reading each ancestor's computed style on every sync.
   */
  scrollContainer: Schema.optional(Schema.String),
  /** Model display names by slug, from the environment's catalog, for model dividers. */
  modelNames: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** The environment's provider instances, which a handoff divider names. */
  providerInstances: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({ driver: Schema.String, displayName: Schema.String }),
    ),
  ),
  /** False while Read Aloud is off so assistant replies skip ReadAloud mounts. */
  readAloudEnabled: Schema.optional(Schema.Boolean),
  /** Child threads waiting on the user, by thread id: their agents' rows say so and stay listed. */
  subagentRequests: Schema.optional(Schema.Record(Schema.String, AgentRequest)),
  /** The thread's latest run, whose changes open and close an interrupted run's fold. */
  latestRun: Schema.optional(Schema.NullOr(LatestRun)),
});
export type ThreadTimelineProps = typeof ThreadTimelineProps.Type;

/** Every row event, plus the request for older turns. */
export const ThreadTimelineEvents = UiSchema.TaggedEnum({
  ...timelineRowEventFields,
  RequestedLoadEarlier: {},
  /** apps/web's composer Home: to the first row, after loading the history above it. */
  RequestedScrollToStart: { loadHistory: Schema.Boolean },
  /** The turns skipped before the gap's seam row. */
  RequestedLoadGap: { seamItemId: Schema.String },
  /** A fold opened, or was pressed again after failing, over work the server deferred. */
  RequestedFoldWork: { anchorIds: Schema.Array(TurnItemId) },
  /** The first item on screen, a row id or a turn fold's, or whether the end is in view changed. */
  Scrolled: { firstRowId: Schema.NullOr(Schema.String), atEnd: Schema.Boolean },
  /** The reader moved the timeline up, letting go of the live end, since it last reached it. */
  NavigatedAway: {},
});
export type ThreadTimelineEvents = typeof ThreadTimelineEvents.Type;

export const ThreadTimelineMessage = UiSchema.TaggedEnum({
  ToggledFold: { foldId: Schema.String, open: Schema.Boolean },
  ChangedLatestRun: { latest: Schema.NullOr(LatestRun) },
  PressedFailedFold: { anchorIds: Schema.Array(TurnItemId) },
  EmittedRow: { event: TimelineRowEvents },
  PressedLoadEarlier: {},
  PressedLoadGap: { seamItemId: Schema.String },
  ScrolledList: { first: Schema.Number, atEnd: Schema.Boolean, scrolling: Schema.Boolean },
  NavigatedUp: {},
  /** The composer's Home key: the conversation's start, with any history not loaded yet. */
  PressedHome: {},
  /** The reader neared unloaded history: the page above the top when null, else the gap's. */
  NearedUnloadedHistory: { seamItemId: Schema.NullOr(Schema.String) },
  /** Read aloud's Jump to current asked for a reply virtualization dropped. */
  RequestedReadAloudReveal: { messageId: Schema.String },
  ChangedSelectedItems: { selected: Schema.NullOr(SelectedItems) },
});

/** How near the end counts as at it: the list follows new content from there. */
const FOLLOW_THRESHOLD_PX = 80;
type ThreadTimelineMessage = typeof ThreadTimelineMessage.Type;
type H = Html.H<ThreadTimelineMessage>;

/** As apps/web MessagesTimeline.logic turn folds; whole seconds, as the working timer showed. */
function foldLabel(header: TurnFoldRow, m: M) {
  const duration =
    header.durationMs === null ? null : formatWholeSecondsDuration(header.durationMs, m);
  switch (header.variant) {
    case "stopped":
      return duration
        ? m(msg`You stopped after ${{ duration }}`)
        : m(msg("You stopped this response"));
    case "continued":
      return duration ? m(msg`Continued for ${{ duration }}`) : m(msg("Continued"));
    default:
      return duration ? m(msg`Worked for ${{ duration }}`) : m(msg("Worked"));
  }
}

type TurnFoldRow = Extract<ThreadRow, { _tag: "TurnFold" }>;
type AttemptFoldRow = Extract<ThreadRow, { _tag: "AttemptFold" }>;
type FoldRow = TurnFoldRow | AttemptFoldRow;

const Opening = Schema.Struct({ nonce: Schema.Number, rowId: Schema.NullOr(Schema.String) });
/** The reply read aloud's Jump to current scrolls back in, for the request it was made under. */
const ReadAloudReveal = Schema.Struct({
  rowId: Schema.String,
  nonce: Schema.Number,
  request: Schema.Number,
});

/**
 * Where the list scrolls: the reader's place while the request it opened on is current, else the
 * request. A row that isn't in the list goes to the end.
 */
function scrollTarget(
  props: ThreadTimelineProps,
  model: {
    readonly opening: typeof Opening.Type | null;
    readonly reopened: number;
    readonly readAloudReveal: typeof ReadAloudReveal.Type | null;
  },
  itemKeyOfRow: ReadonlyMap<string, string>,
) {
  const request = props.scrollRequest;
  const reveal = model.readAloudReveal;
  const revealKey = reveal === null ? undefined : itemKeyOfRow.get(reveal.rowId);
  // Until the next scroll request, which the reader's own navigation makes.
  if (reveal !== null && reveal.request === request.nonce && revealKey !== undefined) {
    return {
      key: revealKey,
      align: "center" as const,
      id: `${props.threadId}:read-aloud:${reveal.nonce}`,
    };
  }
  const opening = openingOf(props, model);
  const resumes = opening !== null && opening.nonce === request.nonce;
  const rowId = resumes ? opening.rowId : request.rowId;
  return {
    key: rowId === null ? undefined : itemKeyOfRow.get(rowId),
    align: resumes ? ("start" as const) : (request.align ?? "start"),
    id: `${props.threadId}:${model.reopened}:${resumes ? "resume:" : ""}${request.nonce}`,
  };
}

/** The place the list opened on; after a history restore, `resume` until the list reports. */
function openingOf(
  props: ThreadTimelineProps,
  model: { readonly opening: typeof Opening.Type | null; readonly reopened: number },
) {
  if (model.opening !== null || model.reopened === 0 || props.resume === undefined) {
    return model.opening;
  }
  return { nonce: props.scrollRequest.nonce, rowId: props.resume };
}
type TimelineItem =
  | { readonly _tag: "Row"; readonly row: ThreadRow }
  | {
      readonly _tag: "Fold";
      readonly header: FoldRow;
      readonly folded: ReadonlyArray<ThreadRow>;
    };

interface TimelineLayout {
  readonly items: ReadonlyArray<TimelineItem>;
  readonly keys: ReadonlyArray<string>;
  /** A row folded into a turn is reached through its fold's item. */
  readonly itemKeyOfRow: ReadonlyMap<string, string>;
  /** Steers straight after another of the user's steers: only the first is marked. */
  readonly continuesSteer: ReadonlySet<string>;
  /** The user's own messages with one of theirs just after or before, which share corners. */
  readonly groupedWithNext: ReadonlySet<string>;
  readonly groupedWithPrevious: ReadonlySet<string>;
  /** An approval or an answer is pending, which an MCP app leaves full screen for. */
  readonly awaitingUser: boolean;
  /** Superseded attempts' folds by id; their rows name one as their `foldId`. */
  readonly attemptFolds: ReadonlyMap<string, AttemptFoldRow>;
}

const isOwnMessage = (row: ThreadRow | undefined) =>
  row?._tag === "UserMessage" && row.attribution === null;

const isOwnSteer = (row: ThreadRow | undefined) =>
  row?._tag === "UserMessage" &&
  row.attribution === null &&
  (row.intent === "steer" || row.intent === "promoted_queued_to_steer");

const inFold = (row: ThreadRow, foldId: string) => "foldId" in row && row.foldId === foldId;

/** The superseded attempt fold a row is folded under, if any. */
const attemptFoldOf = (row: ThreadRow, layout: TimelineLayout) =>
  "foldId" in row && row.foldId !== null ? layout.attemptFolds.get(row.foldId) : undefined;

/** Rows a shut fold still shows, as the projection marks them: in place, with no fold of their own. */
function staysInView(row: ThreadRow) {
  switch (row._tag) {
    case "SecretRequest":
    case "FeedbackRequest":
    case "LinkRequest":
      return true;
    case "Divider":
    case "Compaction":
    case "WorkGroup":
    case "Subagent":
      return row.foldId === null;
    default:
      return false;
  }
}

const layoutCache = new WeakMap<ReadonlyArray<ThreadRow>, TimelineLayout>();

/** The list's items: rows, with each turn's work folded under its header. */
function timelineLayout(rows: ReadonlyArray<ThreadRow>): TimelineLayout {
  const cached = layoutCache.get(rows);
  if (cached) return cached;
  const items: Array<TimelineItem> = [];
  const keys: Array<string> = [];
  const itemKeyOfRow = new Map<string, string>();
  // apps/web MessagesTimeline.logic continuesSteer.
  const continuesSteer = new Set<string>();
  // apps/web MessagesTimeline.logic groupedWithNext / groupedWithPrevious.
  const groupedWithNext = new Set<string>();
  const groupedWithPrevious = new Set<string>();
  rows.forEach((row, at) => {
    if (isOwnSteer(row) && isOwnSteer(rows[at - 1])) continuesSteer.add(row.id);
    if (!isOwnMessage(row)) return;
    if (isOwnMessage(rows[at + 1])) groupedWithNext.add(row.id);
    if (isOwnMessage(rows[at - 1])) groupedWithPrevious.add(row.id);
  });
  const attemptFolds = new Map<string, AttemptFoldRow>();
  for (const row of rows) if (row._tag === "AttemptFold") attemptFolds.set(row.id, row);
  let index = 0;
  while (index < rows.length) {
    const current = rows[index]!;
    index += 1;
    keys.push(current.id);
    itemKeyOfRow.set(current.id, current.id);
    if (current._tag !== "TurnFold" && current._tag !== "AttemptFold") {
      items.push({ _tag: "Row", row: current });
      continue;
    }
    const folded: Array<ThreadRow> = [];
    // The fold holds its rows, and between them the few that stay in view while it is shut. A
    // turn fold holds the attempt folds inside it with their rows.
    const nested = new Set<string>();
    let end = index;
    for (let at = index; at < rows.length; at += 1) {
      const next = rows[at]!;
      if (next._tag === "AttemptFold" && next.foldId === current.id) nested.add(next.id);
      if (inFold(next, current.id) || ("foldId" in next && nested.has(next.foldId ?? ""))) {
        end = at + 1;
      } else if (!staysInView(next)) break;
    }
    for (; index < end; index += 1) {
      const next = rows[index]!;
      folded.push(next);
      itemKeyOfRow.set(next.id, current.id);
    }
    items.push({ _tag: "Fold", header: current, folded });
  }
  const layout = {
    items,
    keys,
    itemKeyOfRow,
    continuesSteer,
    groupedWithNext,
    groupedWithPrevious,
    awaitingUser: rowsAwaitUser(rows),
    attemptFolds,
  };
  layoutCache.set(rows, layout);
  return layout;
}

/** apps/web ChatView's awaitingUser: a pending approval, question or secret request. */
function rowsAwaitUser(rows: ReadonlyArray<ThreadRow>) {
  return rows.some(
    (row) =>
      row._tag === "ApprovalRequest" ||
      (row._tag === "SecretRequest" && row.pending) ||
      (row._tag === "WorkGroup" &&
        row.entries.some(
          (entry) => entry.itemType === "user_input_request" && entry.status === "running",
        )),
  );
}

/** apps/web timelineRowIsWorkLog: rows that read as one work log sit close. */
const continuesWorkLog = (row: ThreadRow | undefined) =>
  row?._tag === "WorkGroup" ||
  row?._tag === "Subagent" ||
  row?._tag === "Notification" ||
  (row?._tag === "Divider" && row.workRow === true);

/** apps/web MessagesTimeline spaces rows by kind, not with one gap. */
function rowSpacing(row: ThreadRow, next: ThreadRow | undefined): string {
  switch (row._tag) {
    case "TurnFold":
    case "Working":
      return "pb-1.5";
    case "AttemptFold":
      return "pb-2";
    case "Status":
      return "";
    case "Thinking":
      return "pb-2";
    case "UserMessage":
      // apps/web: the user's own messages in a row sit close.
      return isOwnMessage(row) && isOwnMessage(next) ? "pb-1" : "pb-4";
    case "WorkGroup":
    case "Subagent":
    case "Notification":
      return continuesWorkLog(next) ? "pb-1" : "pb-2";
    case "Divider":
      return row.workRow === true && continuesWorkLog(next) ? "pb-1" : "pb-2";
    case "AssistantMessage":
      // apps/web: pb-4 only above an answer's meta row.
      return assistantShowsMeta(row) ? "pb-4" : "pb-2";
    case "SentMessage":
    case "HomeWidget":
    case "Compaction":
    case "Notice":
    case "ProviderError":
    case "HtmlRender":
    case "McpApp":
      return "pb-2";
    default:
      return "pb-4";
  }
}

function nextRow(items: ReadonlyArray<TimelineItem>, index: number): ThreadRow | undefined {
  const next = items[index + 1];
  return next === undefined ? undefined : next._tag === "Row" ? next.row : next.header;
}

const NO_REQUESTS: Readonly<Record<string, AgentRequest>> = {};

function row(
  h: H,
  given: ThreadRow,
  props: ThreadTimelineProps,
  expanded: Readonly<Record<string, boolean>>,
  hits: ReadonlySet<string>,
  collapsedCitation: number | null,
) {
  const agents = agentLayout(props.rows, expanded, props.subagentRequests ?? NO_REQUESTS);
  if (agents.hiddenRows.has(given.id)) return null;
  const value = agents.failedOnly.get(given.id) ?? given;
  const subagentView = agents.subagents.get(value.id);
  const layout = timelineLayout(props.rows);
  const continuesSteer = layout.continuesSteer.has(value.id);
  const RowComponent = needsTimelineRowQueries(value) ? TimelineRowCore : SimpleTimelineRowCore;
  return RowComponent(h, {
    key: value.id,
    props: {
      row: value,
      threadId: props.threadId,
      theme: props.theme,
      busy: props.busy,
      // Only a row the query hits gets it, so typing re-renders those rows alone.
      findQuery: hits.has(value.id) ? props.findQuery : "",
      readOnly: props.readOnly,
      ...(props.noFork === true && "canFork" in value && value.canFork ? { noFork: true } : {}),
      // Only an approval row reads it, so a grant change re-renders no other row.
      ...(value._tag === "ApprovalRequest" && props.canRememberApproval === true
        ? { canRememberApproval: true }
        : {}),
      guestShareId: props.guestShareId,
      timestampFormat: props.timestampFormat ?? "locale",
      cwd: props.cwd ?? "",
      ...(props.environmentId === undefined ? {} : { environmentId: props.environmentId }),
      ...(props.canOpenInBrowser === true ? { canOpenInBrowser: true } : {}),
      ...(props.inPopout === true ? { inPopout: true } : {}),
      ...(props.opensDiff === true ? { opensDiff: true } : {}),
      // Only a page row reads it, so a change re-renders no other row.
      ...(value._tag === "HtmlRender" && props.htmlRenderSelection !== undefined
        ? { htmlRenderSelection: props.htmlRenderSelection }
        : {}),
      // Only a work group's live label reads it, so it reaches no other row.
      ...(value._tag === "WorkGroup" && props.windowsHost === true ? { windowsHost: true } : {}),
      // Only an app row reads it, so a switch re-renders no other row.
      ...(value._tag === "McpApp" && props.onScreen === false ? { onScreen: false } : {}),
      ...(value._tag === "McpApp" && layout.awaitingUser ? { awaitingUser: true } : {}),
      // Only a model divider reads them, so a catalog change re-renders no other row.
      ...(value._tag === "Divider" && value.models !== undefined && props.modelNames !== undefined
        ? { modelNames: props.modelNames }
        : {}),
      ...(value._tag === "Divider" &&
      value.models?.kind === "handoff" &&
      props.providerInstances !== undefined
        ? { providerInstances: props.providerInstances }
        : {}),
      // Only an assistant reply mounts ReadAloud controls.
      ...((value._tag === "AssistantMessage" || value._tag === "AssistantMeta") &&
      props.readAloudEnabled === false
        ? { readAloudEnabled: false }
        : {}),
      ...(continuesSteer ? { continuesSteer: true } : {}),
      ...(subagentView === undefined ? {} : { subagentView }),
      ...(value._tag === "Working" && value.agents !== undefined
        ? { workCollapsed: agents.collapsedWorking === value.id }
        : {}),
      ...(layout.groupedWithNext.has(value.id) ? { groupedWithNext: true } : {}),
      ...(layout.groupedWithPrevious.has(value.id) ? { groupedWithPrevious: true } : {}),
      ...(props.citation?.rowId === value.id
        ? { citedPlanOpen: collapsedCitation !== props.citation.nonce }
        : {}),
    },
    onEmit: (event) => ThreadTimelineMessage.EmittedRow({ event }),
  });
}

/** apps/web useDeferredWorkLoading's skeleton, while a fold's deferred work loads. */
function workHistorySkeleton(h: H, m: M) {
  return h.div
    .attr("role", "status")
    .attr("aria-label", m(msg("Loading work history")))
    .class("space-y-2 px-1 pb-1 pt-3")
    .children(
      ["w-2/5", "w-3/5", "w-1/3"].map((width) =>
        h.div
          .key(width)
          .attr("aria-hidden", "true")
          .class("flex items-center gap-2")
          .children(
            Skeleton(h).class("size-3 shrink-0"),
            Skeleton(h, { shape: "pill" }).class("h-2.5", width),
          ),
      ),
    );
}

/** Whether a fold shows its rows: the reader opened it, or a find hit is inside it. */
function foldOpen(
  header: FoldRow,
  rows: ReadonlyArray<ThreadRow>,
  expanded: Readonly<Record<string, boolean>>,
  hits: ReadonlySet<string>,
) {
  return (
    (expanded[header.id] ?? false) ||
    (hits.size > 0 && rows.some((row) => hits.has(row.id) && inFold(row, header.id)))
  );
}

/** The press on a fold row: toggles it, or retries its failed work while open. */
function foldPress(header: FoldRow, open: boolean, stored: boolean) {
  return header.workFailed && open
    ? ThreadTimelineMessage.PressedFailedFold({ anchorIds: header.deferredWork })
    : ThreadTimelineMessage.ToggledFold({ foldId: header.id, open: !stored });
}

/** apps/web AttemptFoldTimelineRow: "Superseded attempt", cut off by a steer. */
function attemptFold(h: H, m: M, header: AttemptFoldRow, open: boolean, stored: boolean) {
  const loading = open && header.deferredWork.length > 0 && !header.workFailed;
  const label = m(msg("Superseded attempt"));
  const reasonId = `${header.id}:reason`;
  return h.div
    .key(header.id)
    .attr("data-timeline-row", "attempt-fold")
    .class("border-b border-border/60 pb-1 pe-0.5")
    .children(
      PlainButton(h, { onPress: foldPress(header, open, stored) })
        .attr("aria-expanded", open ? "true" : "false")
        .attr("aria-busy", loading ? "true" : "false")
        .attr("aria-label", header.workFailed ? undefined : label)
        .attr("aria-describedby", header.workFailed ? undefined : reasonId)
        .attr("data-superseded-attempt-id", header.id.replace(/^attempt-fold:/, ""))
        .class(
          "flex w-full cursor-pointer select-none flex-wrap items-center gap-x-2.5 rounded-md p-1 text-start text-sm leading-relaxed text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        )
        .children(
          h.span
            .class("flex min-w-0 items-center gap-1 wrap-anywhere")
            .children(
              label,
              header.workFailed ? ` · ${m(msg("Couldn't load work. Click to retry."))}` : "",
              h.span
                .class("flex shrink-0")
                .children(open ? Icons.chevronDown(h, 14) : Icons.chevronRight(h, 14)),
            ),
          !header.workFailed &&
            h.span
              .attr("id", reasonId)
              .class("min-w-0 wrap-anywhere text-xs text-muted-foreground")
              .children(m(msg("Cut off by a steer"))),
        ),
      loading && workHistorySkeleton(h, m),
    );
}

function fold(
  h: H,
  m: M,
  header: FoldRow,
  folded: ReadonlyArray<ThreadRow>,
  props: ThreadTimelineProps,
  expanded: Readonly<Record<string, boolean>>,
  hits: ReadonlySet<string>,
  collapsedCitation: number | null,
) {
  const layout = timelineLayout(props.rows);
  const stored = expanded[header.id] ?? false;
  const open = stored || (hits.size > 0 && folded.some((next) => hits.has(next.id)));
  // A row folded under an attempt inside this fold belongs to this fold too.
  const inThisFold = (row: ThreadRow) =>
    inFold(row, header.id) || attemptFoldOf(row, layout)?.foldId === header.id;
  const attemptShut = (row: ThreadRow) => {
    const attempt = attemptFoldOf(row, layout);
    return (
      attempt !== undefined &&
      attempt.id !== header.id &&
      !foldOpen(attempt, folded, expanded, hits)
    );
  };
  const rows = folded.map((value, index) => {
    if ((!open && inThisFold(value)) || attemptShut(value)) return false;
    const spaced = h.div.key(value.id).class(rowSpacing(value, folded[index + 1]));
    if (value._tag === "AttemptFold") {
      return spaced.children(
        attemptFold(
          h,
          m,
          value,
          foldOpen(value, folded, expanded, hits),
          expanded[value.id] ?? false,
        ),
      );
    }
    const drawn = row(h, value, props, expanded, hits, collapsedCitation);
    return drawn === null ? false : spaced.children(drawn);
  });
  if (header._tag === "AttemptFold") {
    return h.div.key(header.id).children(attemptFold(h, m, header, open, stored), rows);
  }
  // apps/web useDeferredWorkLoading: loading until the anchors' work lands or a load fails.
  const loading = open && header.deferredWork.length > 0 && !header.workFailed;
  const time =
    header.createdAt === ""
      ? ""
      : formatTime(header.createdAt, props.timestampFormat ?? "locale", m);
  return h.div
    .key(header.id)
    .attr("data-timeline-row", "turn-fold")
    .children(
      // apps/web TurnFoldTimelineRow: a ruled row whose timestamp shows on hover.
      h.div.class("group/timeline-row mb-1.5 border-b border-border/60 pb-2 pe-0.5 pt-1").children(
        h.div.class("relative flex items-center gap-1").children(
          PlainButton(h, { onPress: foldPress(header, open, stored) })
            .attr("aria-expanded", open ? "true" : "false")
            .attr("aria-busy", loading ? "true" : "false")
            .class(
              "flex cursor-pointer select-none items-center gap-1 rounded-md px-1 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            )
            .children(
              h.span.children(
                foldLabel(header, m),
                header.workFailed ? ` · ${m(msg("Couldn't load work. Click to retry."))}` : "",
                !open && (header.agents ?? 0) > 0
                  ? ` · ${activeAgentsLabel(m, header.agents ?? 0)}`
                  : "",
              ),
              open ? Icons.chevronDown(h, 14) : Icons.chevronRight(h, 14),
            ),
          time &&
            h.span
              .class(
                "ms-auto me-1 shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:opacity-100",
              )
              .children(time),
        ),
        loading && workHistorySkeleton(h, m),
      ),
      rows,
    );
}

function item(
  h: H,
  m: M,
  value: TimelineItem,
  props: ThreadTimelineProps,
  expanded: Readonly<Record<string, boolean>>,
  hits: ReadonlySet<string>,
  collapsedCitation: number | null,
) {
  if (value._tag === "Fold") {
    return fold(h, m, value.header, value.folded, props, expanded, hits, collapsedCitation);
  }
  // A superseded attempt's row away from its fold row still hides while that fold is shut.
  const attempt = attemptFoldOf(value.row, timelineLayout(props.rows));
  if (attempt !== undefined && !foldOpen(attempt, props.rows, expanded, hits)) return null;
  return row(h, value.row, props, expanded, hits, collapsedCitation);
}

/**
 * A thread's rows, folds and "Load earlier", with nothing it needs from a live connection: the
 * owner's ThreadView and the guest page both draw it, the guest with `readOnly`. Turn folds keep
 * their open state here; each row keeps its own.
 */
export const ThreadTimeline = Html.component({
  name: "ThreadTimeline",
  props: ThreadTimelineProps,
  model: Schema.Struct({
    expanded: Schema.Record(Schema.String, Schema.Boolean),
    /** The citation nonce whose plan the reader collapsed; rows remount, so it lives here. */
    collapsedCitation: Schema.NullOr(Schema.Number),
    /**
     * A disclosure opened or closed: as apps/web keeps it in place, its growth must not pull the
     * view to the end. Following resumes at the next scroll report.
     */
    followHeld: Schema.Boolean,
    /** `NavigatedAway` was reported and the list hasn't reached the end since. */
    released: Schema.Boolean,
    /**
     * The composer's Home key for this scroll request, as apps/web's scrollToStart releases follow:
     * the list doesn't follow its end, or rows measured on the way up pin the eased scroll there.
     * It ends once the list leaves the end and comes back to rest there, or a new request.
     */
    toStart: Schema.NullOr(Schema.Struct({ nonce: Schema.Number, leftEnd: Schema.Boolean })),
    /** The reader's place the list opened on; see `resume`. */
    opening: Schema.NullOr(Opening),
    /**
     * History restores put back a list whose scroll is done in a fresh scroller at its top: each
     * one asks the list to scroll again, to `resume` or the request.
     */
    reopened: Schema.Number,
    /**
     * A list mounts before its rows are measured, its markdown drawn and its target reached, which
     * take a few frames: it stays invisible until it reports reaching the target, or a scroll it
     * reported settling, so its first painted frame is where it lands.
     */
    placement: Schema.Literals(["waiting", "scrolling", "placed"]),
    /** apps/web fullscreenAppRowId: the app or page row in full screen stays rendered. */
    fullscreenRowId: Schema.NullOr(Schema.String),
    /** apps/web useSelectedTimelineRowIds: the items a text selection spans stay rendered. */
    selectedItems: Schema.NullOr(SelectedItems),
    readAloudReveal: Schema.NullOr(ReadAloudReveal),
    /** The latest run last seen; undefined until the first is seen. */
    observedRun: Schema.optional(Schema.NullOr(LatestRun)),
    /** apps/web's autoExpandedRunId: the interrupted run whose fold opened by itself. */
    autoOpenedRun: Schema.optional(Schema.NullOr(RunId)),
  }),
  message: ThreadTimelineMessage,
  events: ThreadTimelineEvents,
  reads: { i18n: I18n },
  // Highlights draw once find's text extraction has loaded; see `findInRows`.
  queries: {
    findText: {
      query: LoadThreadFindText,
      args: ({ props }) => (props.findQuery.trim() === "" ? undefined : {}),
      restore: false,
    },
  },
  /**
   * `footer` follows the rows inside the list, so following the end keeps it in view. `status` is
   * a transient line drawn in the end padding after it, taking no height, so it never shifts the rows.
   */
  slots: ["footer", "status"],
  restore: (model) => ({
    ...model,
    opening: null,
    reopened: model.reopened + 1,
    placement: "waiting" as const,
    fullscreenRowId: null,
    selectedItems: null,
    readAloudReveal: null,
  }),
})
  .make({
    init: ($) => ({
      expanded: {},
      collapsedCitation: null,
      followHeld: false,
      toStart: null,
      opening:
        $.props.resume === undefined
          ? null
          : { nonce: $.props.scrollRequest.nonce, rowId: $.props.resume },
      placement: $.props.rows.length === 0 ? "placed" : "waiting",
      reopened: 0,
      fullscreenRowId: null,
      selectedItems: null,
      released: false,
      readAloudReveal: null,
    }),
    update: {
      ChangedLatestRun: ($, { latest }) => {
        const previous = $.model.observedRun ?? null;
        const observed = $.evolve({ observedRun: latest });
        if (previous === null || latest === null) return observed;
        const folds = runFoldsAfterLatestRunChange(
          {
            expandedRunIds: new Set(
              [previous.runId, latest.runId].filter(
                (runId) => $.model.expanded[runFoldId(runId)] === true,
              ),
            ),
            autoExpandedRunId: $.model.autoOpenedRun ?? null,
          },
          previous,
          latest,
        );
        return observed.evolve({
          autoOpenedRun: folds.autoExpandedRunId,
          expanded: (map) => ({
            ...map,
            ...Object.fromEntries(
              [previous.runId, latest.runId].map((runId) => [
                runFoldId(runId),
                folds.expandedRunIds.has(runId),
              ]),
            ),
          }),
        });
      },
      ToggledFold: ($, { foldId, open }) => {
        const step = $.evolve({
          expanded: (map) => ({ ...map, [foldId]: open }),
          followHeld: true,
          // apps/web: a fold the reader closes is theirs from then on.
          ...(!open && $.model.autoOpenedRun != null && foldId === runFoldId($.model.autoOpenedRun)
            ? { autoOpenedRun: null }
            : {}),
        });
        const header = open
          ? $.props.rows.find(
              (row): row is FoldRow =>
                (row._tag === "TurnFold" || row._tag === "AttemptFold") && row.id === foldId,
            )
          : undefined;
        return header !== undefined && header.deferredWork.length > 0
          ? step.emit(ThreadTimelineEvents.RequestedFoldWork({ anchorIds: header.deferredWork }))
          : step;
      },
      PressedFailedFold: ($, { anchorIds }) =>
        $.emit(ThreadTimelineEvents.RequestedFoldWork({ anchorIds })),
      EmittedRow: ($, { event }) =>
        event._tag === "RequestedCitedPlanOpen"
          ? $.evolve({
              collapsedCitation: event.open ? null : ($.props.citation?.nonce ?? null),
            })
          : event._tag === "ToggledDisclosure"
            ? $.evolve({ followHeld: true })
            : event._tag === "ToggledAgentDisclosure"
              ? $.evolve({
                  expanded: (map) => ({ ...map, [event.groupId]: event.stored }),
                  followHeld: true,
                })
              : event._tag === "ChangedAppFullscreen"
                ? $.evolve({
                    fullscreenRowId: (current) =>
                      event.fullscreen ? event.rowId : current === event.rowId ? null : current,
                  }).emit(event)
                : $.emit(event),
      NavigatedUp: ($) =>
        $.model.released
          ? $
          : $.evolve({ released: true }).emit(ThreadTimelineEvents.NavigatedAway()),
      PressedLoadEarlier: ($) => $.emit(ThreadTimelineEvents.RequestedLoadEarlier()),
      PressedHome: ($) => {
        const held = $.evolve({
          toStart: { nonce: $.props.scrollRequest.nonce, leftEnd: false },
        });
        return (
          $.model.released
            ? held
            : held.evolve({ released: true }).emit(ThreadTimelineEvents.NavigatedAway())
        ).emit(ThreadTimelineEvents.RequestedScrollToStart({ loadHistory: $.props.hasEarlier }));
      },
      ChangedSelectedItems: ($, { selected }) => $.evolve({ selectedItems: selected }),
      PressedLoadGap: ($, { seamItemId }) =>
        $.emit(ThreadTimelineEvents.RequestedLoadGap({ seamItemId })),
      RequestedReadAloudReveal: ($, { messageId }) => {
        const row = $.props.rows.find(
          (candidate) => candidate._tag === "AssistantMessage" && candidate.messageId === messageId,
        );
        return row === undefined
          ? $
          : $.evolve({
              readAloudReveal: {
                rowId: row.id,
                nonce: ($.model.readAloudReveal?.nonce ?? 0) + 1,
                request: $.props.scrollRequest.nonce,
              },
            });
      },
      NearedUnloadedHistory: ($, { seamItemId }) =>
        $.emit(
          seamItemId === null
            ? ThreadTimelineEvents.RequestedLoadEarlier()
            : ThreadTimelineEvents.RequestedLoadGap({ seamItemId }),
        ),
      ScrolledList: ($, { first, atEnd, scrolling }) => {
        const layout = timelineLayout($.props.rows);
        const toRow = scrollTarget($.props, $.model, layout.itemKeyOfRow).key !== undefined;
        const placement =
          $.model.placement === "placed" ||
          atEnd ||
          toRow ||
          ($.model.placement === "scrolling" && !scrolling)
            ? "placed"
            : scrolling
              ? "scrolling"
              : $.model.placement;
        // Held before the report moves `resume`, which follows the reader from here.
        const opening = openingOf($.props, $.model);
        const released = $.model.released && !atEnd;
        const held = $.model.toStart;
        const toStart =
          held === null || held.nonce !== $.props.scrollRequest.nonce
            ? null
            : !atEnd
              ? held.leftEnd
                ? held
                : { ...held, leftEnd: true }
              : held.leftEnd && !scrolling
                ? null
                : held;
        return (
          $.model.followHeld ||
          placement !== $.model.placement ||
          opening !== $.model.opening ||
          released !== $.model.released ||
          toStart !== $.model.toStart
            ? $.evolve({ followHeld: false, placement, opening, released, toStart })
            : $
        ).emit(ThreadTimelineEvents.Scrolled({ firstRowId: layout.keys[first] ?? null, atEnd }));
      },
    },
    subscriptions: ({ props, model }) => {
      const latest = props.latestRun ?? null;
      const observed = model.observedRun;
      return observed !== undefined &&
        observed?.runId === latest?.runId &&
        observed?.status === latest?.status
        ? []
        : [
            Subscription.make(
              `latest-run:${latest?.runId ?? ""}:${latest?.status ?? ""}`,
              Stream.succeed(ThreadTimelineMessage.ChangedLatestRun({ latest })),
            ),
          ];
    },
    view: (h, model) => {
      const props = h.props;
      const m = messagesFor(h.reads.i18n.locale);
      const { items, keys, itemKeyOfRow } = timelineLayout(props.rows);
      const hits = findInRows(props.rows, props.findQuery, {
        cwd: props.cwd,
        windowsDrivePaths: props.windowsDrivePaths,
      }).rowIds;
      const target = scrollTarget(props, model, itemKeyOfRow);
      const fullscreenKey =
        model.fullscreenRowId === null ? undefined : itemKeyOfRow.get(model.fullscreenRowId);
      const fullscreenIndex = fullscreenKey === undefined ? -1 : keys.indexOf(fullscreenKey);
      const selectedIndices =
        model.selectedItems === null
          ? []
          : [
              keys.indexOf(model.selectedItems.first),
              keys.indexOf(model.selectedItems.last),
            ].filter((index) => index >= 0);
      const anchorKey = props.anchorRowId == null ? undefined : itemKeyOfRow.get(props.anchorRowId);
      const scrollContainer = props.scrollContainer ?? null;
      const gapsByKey = new Map<string | null, Array<string>>();
      for (const gap of props.historyGaps ?? []) {
        const key = gap.rowId === null ? null : (itemKeyOfRow.get(gap.rowId) ?? null);
        gapsByKey.set(key, [...(gapsByKey.get(key) ?? []), gap.seamItemId]);
      }
      // apps/web TimelineHistoryGap: a dashed rule where a jump skipped turns.
      const gapControls = (key: string | null) =>
        (gapsByKey.get(key) ?? []).map((seamItemId) =>
          historyDivider(h, {
            key: `gap:${seamItemId}`,
            dashed: true,
            disabled: props.loadingEarlier,
            onPress: ThreadTimelineMessage.PressedLoadGap({ seamItemId }),
            label: props.loadingEarlier
              ? m(msg("Loading skipped items…"))
              : m(msg("Load skipped items")),
          })
            .attr("data-history-gap", seamItemId)
            .class("mb-4"),
        );
      const placed = model.placement === "placed";
      const root = h.div
        .class(
          placed && props.holdOpening !== true
            ? "flex flex-col gap-4"
            : "invisible flex flex-col gap-4",
        )
        .onMount(
          TrackTimelineNavigation({
            scrollContainer,
            hasEarlier: props.hasEarlier,
            startRequest: props.scrollToStart ?? 0,
            scrollRequest: props.scrollRequest.nonce,
          }).pipe(
            Mount.map((navigation) =>
              navigation === "home"
                ? ThreadTimelineMessage.PressedHome()
                : ThreadTimelineMessage.NavigatedUp(),
            ),
          ),
        );
      const firstRow = props.rows[0];
      const leadingRowId =
        firstRow === undefined
          ? null
          : firstRow._tag === "WorkGroup"
            ? (firstRow.entries[0]?.id ?? firstRow.id)
            : firstRow.id;
      return root.children(
        h.span
          .key("read-aloud")
          .attr("hidden", "")
          .onMount(
            FollowReadAloudTimeline({
              threadKey: `${props.environmentId ?? ""}:${props.threadId}`,
            }).pipe(
              Mount.map((messageId) =>
                ThreadTimelineMessage.RequestedReadAloudReveal({ messageId }),
              ),
            ),
          ),
        h.span
          .key("selected-items")
          .attr("hidden", "")
          .onMount(
            TrackSelectedItems({}).pipe(
              Mount.map((selected) => ThreadTimelineMessage.ChangedSelectedItems({ selected })),
            ),
          ),
        h.div
          .key("history-prefetch")
          .attr("aria-hidden", "true")
          .onMount(
            PrefetchEarlierHistory({
              threadId: props.threadId,
              scrollContainer,
              edge: {
                hasEarlier: props.hasEarlier,
                loading: props.loadingEarlier,
                error: props.earlierError,
                leadingRowId,
                gaps: (props.historyGaps ?? []).map((gap) => ({
                  seamItemId: gap.seamItemId,
                  atEnd: gap.rowId === null,
                })),
                suppressed: !placed || anchorKey !== undefined || props.findQuery.trim() !== "",
              },
            }).pipe(
              Mount.map((seamItemId) =>
                ThreadTimelineMessage.NearedUnloadedHistory({ seamItemId }),
              ),
            ),
          ),
        // apps/web TimelineHistoryControl: a ruled "Load earlier turns" row.
        (props.hasEarlier || props.earlierError !== null) &&
          h.div.class("flex flex-col gap-1.5 pb-2").children(
            props.hasEarlier &&
              historyDivider(h, {
                key: "earlier",
                dashed: false,
                disabled: props.loadingEarlier,
                onPress: ThreadTimelineMessage.PressedLoadEarlier(),
                label: props.loadingEarlier
                  ? m(msg("Loading earlier turns…"))
                  : m(msg("Load earlier turns")),
              }).attr("aria-label", m(msg("Load earlier turns"))),
            props.earlierError !== null &&
              h.p
                .attr("role", "status")
                .class("text-center text-xs text-muted-foreground")
                .children(props.earlierError),
          ),
        VirtualList.Root(h, {
          props: {
            keys,
            itemSize: 120,
            initialCount: 12,
            overscan: 3,
            dataset: props.threadId,
            scrollContainer:
              props.scrollContainer === undefined ? "nearest" : { selector: props.scrollContainer },
            // An anchored turn stays where it was placed; the reply grows below it.
            followEnd:
              model.followHeld ||
              anchorKey !== undefined ||
              model.toStart?.nonce === props.scrollRequest.nonce
                ? false
                : { threshold: FOLLOW_THRESHOLD_PX },
            ...(fullscreenIndex < 0 ? {} : { sticky: [fullscreenIndex] }),
            ...(selectedIndices.length === 0
              ? {}
              : {
                  keepRange: [
                    Math.min(...selectedIndices),
                    Math.max(...selectedIndices) + 1,
                  ] as const,
                }),
            scrollTo: {
              target:
                target.key === undefined
                  ? VirtualList.ScrollTarget.End()
                  : VirtualList.ScrollTarget.Key({ key: target.key }),
              align: target.align,
              id: target.id,
            },
          },
          onEmit: (event) =>
            ThreadTimelineMessage.ScrolledList({
              first: event.first,
              atEnd: event.atEnd,
              scrolling: event.scrolling,
            }),
          view: (virtualList) =>
            VirtualList.List(h, virtualList).children(
              virtualList.items.map((itemIndex) => {
                const value = items[itemIndex]!;
                const last = itemIndex === items.length - 1;
                return VirtualList.Item(h, virtualList, { index: itemIndex, key: keys[itemIndex]! })
                  .class(
                    value._tag === "Fold" ? "" : rowSpacing(value.row, nextRow(items, itemIndex)),
                  )
                  .children(
                    gapControls(keys[itemIndex]!),
                    item(h, m, value, props, model.expanded, hits, model.collapsedCitation),
                    // What follows the rows rides in the last item, so following the end keeps
                    // it in view.
                    last &&
                      h.div
                        .key("timeline-footer")
                        .class("pt-4")
                        .children(
                          h.div
                            .class("flex flex-col gap-4")
                            .children(
                              gapControls(null),
                              h.slots.footer,
                              anchorKey !== undefined &&
                                h.div
                                  .key("anchor-end-space")
                                  .attr("aria-hidden", "true")
                                  .onMount(AnchorEndSpace({ anchorKey, scrollContainer })),
                            ),
                          h.div
                            .class("relative h-6 overflow-clip")
                            .children(
                              h.div
                                .class("pointer-events-none absolute inset-x-0 top-0")
                                .children(h.slots.status),
                            ),
                        ),
                  );
              }),
            ),
        }),
      );
    },
  })
  .pipe(Component.provide([LoadThreadFindText.layer, ...TimelineRowLayers]));

function historyDivider(
  h: H,
  options: {
    readonly key: string;
    readonly dashed: boolean;
    readonly disabled: boolean;
    readonly onPress: ThreadTimelineMessage;
    readonly label: string;
  },
) {
  const rule = options.dashed
    ? "h-px flex-1 border-t border-dashed border-border/70"
    : "h-px flex-1 bg-border/70";
  return PlainButton(h, { props: { disabled: options.disabled }, onPress: options.onPress })
    .key(options.key)
    .class(
      "flex w-full cursor-pointer items-center gap-3 py-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default",
    )
    .children(
      h.span.attr("aria-hidden", "true").class(rule),
      h.span.class("shrink-0").children(options.label),
      h.span.attr("aria-hidden", "true").class(rule),
    );
}
