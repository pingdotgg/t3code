import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { textDirection } from "@t3tools/shared/textDirection";
import type * as Renderer from "effect/ui/Renderer";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";

import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  listedWorkflowRuns,
  workflowReferenceThreadId,
  workflowResultLines,
  workflowRunInvolves,
  workflowRunLists,
  withWorkflowRun,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import { EDITORS } from "@t3tools/contracts/editor";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ServerConfig } from "@t3tools/contracts/server";
import {
  WorkflowRequestError,
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  type WorkflowRunReference,
  type WorkflowRunSubject,
  type WorkflowStep,
} from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { ExternalLink, FileCode2, Maximize2, PanelsTopLeft } from "lucide";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part as gtPart } from "gt-i18n";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { currentPlatform, isCommentSendKey } from "../lib/keybindings.ts";
import { MountWordsMarkdown } from "../lib/wordsMarkdown.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { GetWorkflowRun } from "../queries/GetWorkflowRun.ts";
import { LiveWorkflowRuns } from "../queries/LiveWorkflowRuns.ts";
import { AppRoute } from "../routes.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as WorkflowsApi from "../services/WorkflowsApi.ts";
import { Icons } from "./Icons.ts";
import { WorkflowDefinitions } from "./workflows/WorkflowDefinitions.ts";
import {
  FileTitleMenu,
  fileTitleMenuAction,
  fileTitleMenuActions,
  LoadFileTitleMenu,
  nativeFileTitleMenuItems,
  pageFileTitleMenuItems,
} from "./workflows/fileTitleMenu.ts";
import { nativeMenu, ShowNativeMenu } from "./desktop/menus/nativeMenu.ts";
import { OpenFileInEditor, workspaceHostPath } from "./files/fileActions.ts";
import { CopyTextReportingFailure } from "./panel/clipboard.ts";
import { RowContextMenu } from "./pullRequest/listShared.ts";
import * as FilesApi from "../services/FilesApi.ts";
import { WorkflowFilterSelect } from "./workflows/WorkflowFilterSelect.ts";
import { WorkflowLinkedItem, workflowReferencePage } from "./workflows/WorkflowLinkedItem.ts";
import { PoppedOutThreadAction } from "./thread/PoppedOutThreadState.ts";
import {
  activeWorkflowPaneTab,
  toggleWorkflowPaneTab,
  workflowPaneFromSearch,
  workflowPaneSearch,
  type WorkflowPaneState,
  type WorkflowPaneTab,
} from "./workflows/paneTabs.ts";
import { revisionOf, WorkflowRunFeed } from "./workflows/WorkflowRunFeed.ts";
import {
  workflowInboxLinks,
  workflowInboxNext,
  workflowInboxPrimaryLink,
  workflowInboxQueue,
  workflowInboxRowData,
  WorkflowInboxRowData,
  workflowInboxRowOf,
  workflowInboxRows,
  workflowInboxRunList,
  workflowInboxRunRows,
  workflowInboxStep,
  type WorkflowInboxAsk,
  type WorkflowInboxLinks,
  type WorkflowInboxRow,
} from "./workflows/workflowInbox.logic.ts";
import {
  WORKFLOW_TONE_TEXT,
  workflowRunPhase,
  WorkflowRunTrack,
} from "./workflows/workflowRunProgress.ts";
import { interleave, part, WorkflowReferenceChip } from "./workflows/workflowUi.ts";
import {
  Alert,
  Breadcrumb,
  Button,
  Empty,
  Input,
  Kbd,
  LinkButton,
  LucideIcon,
  NativeSelect,
  PlainButton,
  Spinner,
  Textarea,
  Toast,
  VirtualList,
} from "../ui/index.ts";
import { SegmentedControl } from "../ui/ToggleGroup.ts";
import { AppClock, appClockMs } from "../lib/appClock.ts";
import {
  CopyFile,
  CopyFileOutcome,
  copyFileOutcomeToast,
  copyFileStartedToast,
} from "../lib/copyFile.ts";
import { DesktopCopyFile } from "../lib/desktop.ts";

const WORKFLOWS_GUIDE_URL = "https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md";
const EVERY_WORKFLOW = "";
const EVERY_KIND = "*";
const SKELETON_ROWS = Array.from({ length: 14 }, (_, index) => index);

const ListRef = Html.ref("WorkflowInboxList", "div");
const FilterRef = Html.ref("WorkflowInboxFilter", "input");
const ReasonRef = Html.ref("WorkflowInboxReason", "textarea");
// The run and the linked item each take focus to be read; what opened them takes it back.
const RunRegionRef = Html.ref("WorkflowRunRegion", "div");
const ViewerRegionRef = Html.ref("WorkflowLinkedRegion", "div");
const OpenRunRef = Html.ref("WorkflowOpenRun", "button");
const ChipRef = Html.ref("WorkflowLinkChip", "button");
const focusList = HtmlCommand.focus(ListRef, () => Component.noop);

const rowId = (key: string) => `workflow-inbox-${encodeURIComponent(key)}`;

/** Tells the page where focus went, as a `focusin` handler on one of its regions. */
const focusedIn = (area: FocusArea, layer: "run" | "viewer" | null = null) =>
  WorkflowsMessage.FocusedArea({ area, layer });

/** The keys the run or the linked item takes while it has focus; the rest go to the page. */
const layerKeys =
  (layer: "run" | "viewer") =>
  ({ key, editable, composing, meta, ctrl, alt }: Html.KeyPayload) =>
    editable || composing || meta || ctrl || alt || !["Escape", "j", "k", "l"].includes(key)
      ? undefined
      : WorkflowsMessage.PressedLayerKey({ layer, key });

/**
 * What the address keeps of the page: the open run and the linked item over it (apps/web's `pane`
 * and `tab`, kept as written), the scope and whether the picked question's run shows, or the
 * definitions and the open file.
 */
export const WorkflowsSearch = Schema.Struct({
  /** The environment a run or file was opened on, so the same address never means another's. */
  env: Schema.optional(EnvironmentId),
  run: Schema.optional(Schema.String),
  pane: Schema.optional(Schema.String),
  tab: Schema.optional(Schema.String),
  /** The list to return to from a file, which always opens on its own server. */
  definitions: Schema.optional(Schema.Literals(["true", "all"])),
  file: Schema.optional(Schema.String),
  /** Only what needs you, worked through as a queue, instead of every run. */
  view: Schema.optional(Schema.Literal("queue")),
  /** The picked question's run shows in place of the question. */
  detail: Schema.optional(Schema.Literal("run")),
});
export type WorkflowsSearch = typeof WorkflowsSearch.Type;

export const WorkflowsProps = Schema.Struct({
  theme: Schema.optional(Schema.Literals(["dark", "light"])),
  /** The route's search. Given, it is the only copy of what is open, and changes go out as `RequestedSearch`. */
  search: Schema.optional(WorkflowsSearch),
  /** The environment whose workflows show. Everything below reads it. */
  environmentId: EnvironmentId,
  /** The environments to pick from; the picker shows when there are several. */
  environments: Schema.optional(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
  ),
  /** The environment the address names while it is not connected; its runs mean nothing elsewhere. */
  away: Schema.optional(
    Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
  ),
  /** The environment the address names is still making its first connection. */
  starting: Schema.optional(Schema.Boolean),
  /** This environment's threads open in their own windows, which an agent's pane says. */
  poppedOutThreads: Schema.optional(Schema.Array(ThreadId)),
});
export type WorkflowsProps = typeof WorkflowsProps.Type;

const Decision = Schema.Struct({ row: WorkflowInboxRowData, choice: Schema.String });

/** Where focus goes once it is there to take it: a layer as it opens, its opener as it closes. */
const FocusTarget = Schema.Union([
  Schema.Literals(["run", "viewer", "open-run"]),
  /** The linked item chip, by `kind:key`. */
  Schema.Struct({ chip: Schema.String }),
  /** A control in the run's feed, which the feed focuses by its `opener`. */
  Schema.Struct({ feed: Schema.String }),
]);

/**
 * apps/web's FocusArea: where focus is, which decides what the keys do and what the footer says
 * they do. Told by `focusin` on the regions of the page.
 */
const FocusArea = Schema.Literals([
  /** The list, or nothing focused: every list key. */
  "list",
  /** A reading region, the run's or the linked item's: its scroll keys, and moving on. */
  "viewer",
  /** A control in the run or linked item: moving on, Esc back. */
  "viewer-control",
  /** A field of the list or decision: its keys, and Esc back to the list. */
  "field",
  /** A picker beside the list that takes letters: its keys, and Esc back. */
  "widget",
  /** A button beside the list: moving on, Esc back to the list. */
  "control",
  /** Elsewhere on the Workflows page, such as its header: moving on. */
  "page",
  "outside",
]);
type FocusArea = typeof FocusArea.Type;
/**
 * Where the numbers arm a choice. Not in a field or letter-taking widget, nor on a control of the
 * run or linked item: those are another view's, whose own Enter must stay theirs.
 */
const KEY_AREAS: ReadonlySet<FocusArea> = new Set<FocusArea>(["list", "viewer", "control", "page"]);
type FocusTarget = typeof FocusTarget.Type;

export const WorkflowsModel = Schema.Struct({
  /** All runs' workflow filter. */
  workflow: Schema.String,
  showSkipped: Schema.Boolean,
  filterText: Schema.String,
  /** Needs you's kind filter; null for every kind. */
  filterKind: Schema.NullOr(Schema.String),
  sort: Schema.Literals(["oldest", "newest"]),
  /** The row itself, not its key: one closed elsewhere stays shown where it was. */
  picked: Schema.NullOr(WorkflowInboxRowData),
  /** A run the address came to name, shown as itself until a row is picked. */
  named: Schema.NullOr(Schema.String),
  /** The run the address named when the Model last looked, so a new one is noticed. */
  seenRunId: Schema.NullOr(Schema.String),
  /** On narrow screens the list and the detail take turns. */
  reading: Schema.Boolean,
  narrow: Schema.Boolean,
  /** Decisions are kept by question, so a draft or an answer is the same in either scope. */
  answered: Schema.Record(Schema.String, Decision),
  pending: Schema.Record(Schema.String, Decision),
  errors: Schema.Record(Schema.String, Schema.String),
  reasons: Schema.Record(Schema.String, Schema.String),
  /** The reason field has focus: Enter there is a new line, so the hint offers the modified Enter. */
  reasonFocused: Schema.Boolean,
  /** A number only arms a choice; Enter sends it, so a stray key never answers. */
  armed: Schema.NullOr(Schema.Struct({ key: Schema.String, choice: Schema.String })),
  /**
   * A number armed the choice from a button, which could not hand focus to a hidden list: its
   * Enter confirms instead of pressing the button, until focus moves.
   */
  armedOffList: Schema.Boolean,
  /** Picks made by the person, so an answer that lands later knows whether they moved on. */
  picks: Schema.Number,
  /** The list took focus when it first showed. */
  listClaimed: Schema.Boolean,
  selectedRunId: Schema.NullOr(Schema.String),
  /** Showing the definition files instead of the runs; `file` is the one open in the editor. */
  editing: Schema.Boolean,
  /** The definitions list is every server's, grouped by server, not only this one's. */
  allServers: Schema.Boolean,
  file: Schema.NullOr(Schema.String),
  /** The open file's title menu, while it shows. */
  fileMenu: Schema.NullOr(FileTitleMenu),
  /** The linked item over the detail, as the address writes it. */
  pane: Schema.NullOr(Schema.String),
  tab: Schema.NullOr(Schema.String),
  /** Needs you instead of All runs. */
  queue: Schema.Boolean,
  runOpen: Schema.Boolean,
  /** Whether the server has workflows on in Labs; null until it says. */
  enabled: Schema.NullOr(Schema.Boolean),
  /** Focus asked for by a layer opening or closing, which waits for its target to show. */
  focusPending: Schema.NullOr(FocusTarget),
  /** The run was opened with its button, which takes focus back when it closes. */
  runFromButton: Schema.Boolean,
  /** This page pushed the entry that shows the run, so closing it goes Back to the one under. */
  runPushed: Schema.Boolean,
  /**
   * What opened the linked item: "run", a chip's `kind:key`, or `feed:` and a control of the
   * run's feed; null for the list.
   */
  linkedFrom: Schema.NullOr(Schema.String),
  focusArea: FocusArea,
  /** The layer focus is in, for where Esc goes back to. */
  focusLayer: Schema.NullOr(Schema.Literals(["run", "viewer"])),
});
export type WorkflowsModel = typeof WorkflowsModel.Type;

export const WorkflowsMessage = UiSchema.TaggedEnum({
  ChangedWorkflowsEnabled: { enabled: Schema.Boolean },
  ChangedViewport: { narrow: Schema.Boolean },
  ReceivedRuns: {},
  SelectedScope: { scope: Schema.Literals(["queue", "all"]) },
  SelectedWorkflow: { workflow: Schema.String },
  SelectedKind: { kind: Schema.String },
  SelectedSort: { sort: Schema.Literals(["oldest", "newest"]) },
  UpdatedFilter: { text: Schema.String },
  PressedFilterKey: { key: Schema.String },
  ToggledSkipped: {},
  PickedRow: { key: Schema.String },
  PressedListKey: { key: Schema.String },
  PressedShortcut: { key: Schema.String },
  PressedReasonKey: { key: Schema.String },
  UpdatedReason: { key: Schema.String, value: Schema.String },
  PressedChoice: { choice: Schema.String },
  PressedCancelArmed: {},
  SucceededDecideQuestion: {
    key: Schema.String,
    choice: Schema.String,
    picks: Schema.Number,
    advance: Schema.Boolean,
  },
  FailedDecideQuestion: { key: Schema.String, message: Schema.String },
  PressedOpenRun: {},
  PressedCloseRun: {},
  PressedBackToList: {},
  PressedOpenLink: { kind: Schema.String, key: Schema.String },
  PressedCloseLinked: {},
  PressedShowAllQuestions: {},
  PressedNotHereBack: {},
  PressedOpenDefinitions: {},
  PressedBackToRuns: {},
  /** `environmentId` is the server whose list the file was picked from, when it is not this one. */
  RequestedOpenFileDefinitions: {
    name: Schema.NullOr(Schema.String),
    environmentId: Schema.optional(EnvironmentId),
  },
  PickedAllServers: {},
  OpenedFileTitleMenu: { x: Schema.Number, y: Schema.Number },
  LoadedFileTitleMenu: { menu: Schema.NullOr(FileTitleMenu) },
  PickedFileTitleMenuItem: { value: Schema.String },
  DismissedFileTitleMenu: {},
  FailedFileTitleMenuAction: { title: Schema.String, message: Schema.String },
  SettledCopyFile: { outcome: CopyFileOutcome },
  RequestedOpenRunFeed: { runId: Schema.String },
  FocusedArea: { area: FocusArea, layer: Schema.NullOr(Schema.Literals(["run", "viewer"])) },
  FocusedReason: {},
  BlurredReason: {},
  FocusedFeedOpener: { found: Schema.Boolean },
  RequestedOpenThreadFeed: {
    runId: Schema.String,
    threadId: Schema.String,
    environmentId: Schema.NullOr(Schema.String),
    opener: Schema.String,
  },
  RequestedOpenReferenceFeed: {
    runId: Schema.String,
    kind: Schema.String,
    key: Schema.String,
    opener: Schema.String,
  },
  RequestedOpenThreadPane: { thread: ScopedThreadRef },
  RequestedSideChatOf: { thread: ScopedThreadRef, parentThreadId: ThreadId },
  PressedOpenLinkedPage: {},
  /** A key pressed while the run or the linked item has focus, which it closes or moves on from. */
  PressedLayerKey: { layer: Schema.Literals(["run", "viewer"]), key: Schema.String },
  ReadiedFocus: {},
  SelectedEnvironment: { environmentId: EnvironmentId },
  PressedPoppedOutThread: { thread: ScopedThreadRef, action: PoppedOutThreadAction },
});
export type WorkflowsMessage = typeof WorkflowsMessage.Type;

export const WorkflowsEvents = UiSchema.TaggedEnum({
  /** `via` reads the thread through the run's environment, which links to the thread's. */
  RequestedOpenThread: { thread: ScopedThreadRef, via: Schema.NullOr(EnvironmentId) },
  /** A subagent or side chat of a run's thread, in that thread's panel on its own page. */
  RequestedSideChatOf: { thread: ScopedThreadRef, parentThreadId: ThreadId },
  /** An issue or pull request on its own page. */
  RequestedOpenRoute: { route: AppRoute },
  RequestedEnvironment: { environmentId: EnvironmentId },
  /** An agent's thread is in its own window: bring it back here, or raise that window. */
  RequestedPoppedOutThread: { thread: ScopedThreadRef, action: PoppedOutThreadAction },
  /** Asks for the address to name what is open now; "push" for a level Back should step out of. */
  RequestedSearch: { search: WorkflowsSearch, history: Schema.Literals(["push", "replace"]) },
});
export type WorkflowsEvents = typeof WorkflowsEvents.Type;

/** Sends a decision; the reply says which question it was and how many picks came before it. */
export class DecideWorkflowQuestion extends Command.Service<DecideWorkflowQuestion>()(
  "workflows/DecideWorkflowQuestion",
  {
    args: {
      runId: Schema.String,
      name: Schema.String,
      choice: Schema.String,
      reason: Schema.NullOr(Schema.String),
      key: Schema.String,
      picks: Schema.Number,
      /** Sent from Needs you, which moves on once it lands. */
      advance: Schema.Boolean,
    },
    success: WorkflowsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkflowsApi.WorkflowsApi,
      (api) =>
        ({ runId, name, choice, reason, key, picks, advance }) =>
          api.answer({ runId, name, choice, ...(reason === null ? {} : { reason }) }).pipe(
            Effect.match({
              onSuccess: () =>
                WorkflowsMessage.SucceededDecideQuestion({ key, choice, picks, advance }),
              onFailure: (error) =>
                WorkflowsMessage.FailedDecideQuestion({
                  key,
                  message: WorkflowsApi.workflowsErrorText(error),
                }),
            }),
          ),
    ),
  );
}

/** The shown environment's server config, once it has loaded. */
const configOf = (
  queries: {
    readonly configs: {
      readonly get: (args: {
        readonly environmentId: EnvironmentId;
      }) => Option.Option<{ readonly result: AsyncResult.AsyncResult<ServerConfig, unknown> }>;
    };
  },
  environmentId: EnvironmentId,
) =>
  Option.getOrNull(
    Option.flatMap(queries.configs.get({ environmentId }), (entry) =>
      AsyncResult.value(entry.result),
    ),
  );

const editorName = (id: string) => EDITORS.find((editor) => editor.id === id)?.label ?? id;

/** What is open: from the address when the page has one, else from the Model. */
const opened = (model: WorkflowsModel, props: WorkflowsProps): WorkflowsModel => {
  const search = props.search;
  const editing =
    search === undefined
      ? model.editing
      : search.definitions !== undefined || search.file !== undefined;
  const fromAddress =
    search === undefined
      ? model
      : {
          ...model,
          selectedRunId: search.run ?? null,
          editing,
          allServers: search.definitions === "all",
          file: search.file ?? null,
          pane: search.pane ?? null,
          tab: search.tab ?? null,
          queue: search.view === "queue" && !editing,
          runOpen: search.detail === "run",
        };
  const named = fromAddress.selectedRunId;
  // A run the address comes to name, as from a link, shows as itself; a link to it is read.
  return named === model.seenRunId
    ? fromAddress
    : { ...fromAddress, named, seenRunId: named, reading: named !== null || fromAddress.reading };
};

/** The linked item over the detail, which belongs to the run: picking another closes it. */
const paneOf = (model: WorkflowsModel): WorkflowPaneState =>
  model.editing
    ? {}
    : workflowPaneFromSearch({ pane: model.pane ?? undefined, tab: model.tab ?? undefined });

const withPane = (state: WorkflowPaneState) => {
  const written = workflowPaneSearch(state);
  return { pane: written.pane ?? null, tab: written.tab ?? null };
};
const NO_PANE = { pane: null, tab: null } as const;

/** Every server's definitions list, which no one server's address holds. */
const listsAllServers = (model: WorkflowsModel) =>
  model.editing && model.allServers && model.file === null;

const searchOf = (next: WorkflowsModel, env: EnvironmentId): WorkflowsSearch => ({
  ...(listsAllServers(next) ? {} : { env }),
  ...(next.selectedRunId === null || listsAllServers(next) ? {} : { run: next.selectedRunId }),
  ...(next.pane === null ? {} : { pane: next.pane }),
  ...(next.tab === null ? {} : { tab: next.tab }),
  ...(next.editing ? { definitions: next.allServers ? ("all" as const) : ("true" as const) } : {}),
  ...(next.file === null ? {} : { file: next.file }),
  ...(next.queue && !next.editing ? { view: "queue" as const } : {}),
  ...(next.runOpen && !next.editing ? { detail: "run" as const } : {}),
});

type Runs = AsyncResult.AsyncResult<WorkflowRunsSnapshot, WorkflowsApi.WorkflowsRequestError>;
type Detail = AsyncResult.AsyncResult<WorkflowRunDetail, WorkflowsApi.WorkflowsRequestError>;

/** The last runs the server pushed, kept through a failure that follows them. */
const snapshotOf = (runs: Runs): WorkflowRunsSnapshot | null =>
  Option.getOrNull(AsyncResult.value(runs));

/**
 * The run the page wants that the list leaves out, read on its own: the list holds only the
 * newest runs. A link's run, else the picked row's, so picking it after a link keeps it.
 */
const unlistedRunId = (model: WorkflowsModel, snapshot: WorkflowRunsSnapshot | null) => {
  const wanted = model.named ?? model.picked?.runId ?? null;
  return wanted !== null && snapshot !== null && !snapshot.runs.some((run) => run.runId === wanted)
    ? wanted
    : null;
};

const isWorkflowRequestError = Schema.is(WorkflowRequestError);

const tabOf = (reference: WorkflowRunSubject): WorkflowPaneTab => {
  // A thread opens as an agent's does, as its transcript.
  const threadId = workflowReferenceThreadId(reference);
  return threadId === null ? { kind: reference.kind, key: reference.key } : { thread: threadId };
};

const showsTab = (shown: WorkflowPaneTab | null, tab: WorkflowPaneTab) =>
  shown !== null &&
  ("thread" in shown
    ? "thread" in tab && shown.thread === tab.thread && shown.env === tab.env
    : "kind" in tab && shown.kind === tab.kind && shown.key === tab.key);

/** Whether `tab` over the detail shows `reference`. */
const showsReference = (tab: WorkflowPaneTab | null, reference: WorkflowRunSubject) => {
  if (tab === null) return false;
  if ("thread" in tab) return workflowReferenceThreadId(reference) === tab.thread;
  return tab.kind === reference.kind && tab.key === reference.key;
};

/**
 * The list a person reads and the row picked in it, from the live snapshot and their picks:
 * apps/web's WorkflowInbox, read in one place by the view and every update.
 */
function inboxOf(model: WorkflowsModel, snapshot: WorkflowRunsSnapshot) {
  const allRuns = !model.queue;
  const open = workflowInboxRows(snapshot);
  const openKeys = new Set(open.map((row) => row.key));
  const isAnswered = (key: string) => model.answered[key] !== undefined;
  /** A question still to decide here: open on the server and not answered in this session. */
  const askOpen = (ask: WorkflowInboxAsk | null): ask is WorkflowInboxAsk =>
    ask !== null && openKeys.has(ask.key) && !isAnswered(ask.key);
  const groups = groupWorkflowRuns(
    snapshot.workflows,
    listedWorkflowRuns(snapshot.runs, true).runs,
    snapshot.questions,
  );
  const nodes = allWorkflowRunNodes(groups);
  const nodeById = new Map(nodes.map((node) => [node.run.runId, node]));
  // A run another invoked is reached through the piece of work it is part of.
  const rootOf = (runId: string) => {
    let node = nodeById.get(runId);
    while (node?.run.parentRunId != null && nodeById.has(node.run.parentRunId)) {
      node = nodeById.get(node.run.parentRunId);
    }
    return node?.run.runId ?? runId;
  };
  const skipped = listedWorkflowRuns(snapshot.runs, false).skipped;
  const workflowNames = groups.workflows.filter((section) => !section.neverRan);
  const section = workflowNames.find((candidate) => candidate.name === model.workflow) ?? null;
  const picked = model.picked === null ? null : workflowInboxRowOf(model.picked);
  const answeredRows = Object.values(model.answered).map((entry) => workflowInboxRowOf(entry.row));
  const closedElsewhere =
    !allRuns &&
    picked !== null &&
    picked.ask !== null &&
    picked.key === picked.ask.key &&
    !openKeys.has(picked.key) &&
    !isAnswered(picked.key)
      ? picked
      : null;
  const queue = allRuns
    ? workflowInboxRunList(
        workflowInboxRunRows(
          workflowRunLists(groups).all.filter(
            (node) =>
              (section === null || workflowRunInvolves(node, section.name)) &&
              (model.showSkipped ||
                node.run.status !== "skipped" ||
                node.run.runId === picked?.runId),
          ),
        ),
        model.filterText,
      )
    : workflowInboxQueue(
        open,
        closedElsewhere === null ? answeredRows : [...answeredRows, closedElsewhere],
        { text: model.filterText, kind: model.filterKind, sort: model.sort },
      );
  const queueByKey = new Map(queue.map((row) => [row.key, row]));
  // Under Needs you the list moves over answered rows; under All runs every run is a stop.
  const stops = (key: string) => allRuns || askOpen(queueByKey.get(key)?.ask ?? null);
  const names = (row: WorkflowInboxRow, runId: string | null) =>
    runId !== null &&
    (row.runId === runId || row.runId === rootOf(runId) || row.ask?.question.runId === runId);
  const waiting = open.filter((row) => !isAnswered(row.key)).length;
  const shownWaiting = allRuns ? 0 : queue.filter((row) => askOpen(row.ask)).length;
  const named = model.named;
  const namedNode = named === null ? undefined : nodeById.get(named);
  const namedMissing = named !== null && namedNode === undefined;
  const namedRow = namedNode === undefined ? null : (workflowInboxRunRows([namedNode])[0] ?? null);
  /** The row of the list that stands for `row`: itself, its question, or its piece of work. */
  const listedRow = (row: WorkflowInboxRow) =>
    queueByKey.get(row.key) ??
    (row.ask === null
      ? undefined
      : queue.find((candidate) => candidate.ask?.key === row.ask?.key)) ??
    (allRuns ? queueByKey.get(`run:${rootOf(row.runId)}`) : undefined) ??
    null;
  // The pick follows across scopes: the same question, else the same run, else the first stop.
  const pickedRow =
    picked === null
      ? null
      : (queueByKey.get(picked.key) ??
        queue.find(
          (row) =>
            names(row, picked.runId) || (picked.ask !== null && row.ask?.key === picked.ask.key),
        ) ??
        null);
  // Opening the picked question's run names that run; the question stays the one picked, even
  // while a filter hides it from the list.
  const selected: WorkflowInboxRow | null =
    named !== null && picked !== null && picked.runId === named
      ? (queueByKey.get(picked.key) ?? picked)
      : named !== null
        ? namedRow === null
          ? null
          : (queueByKey.get(namedRow.key) ?? namedRow)
        : (pickedRow ?? queue.find((row) => stops(row.key)) ?? null);
  /** The row the list highlights and J and K move from. */
  const current = selected === null ? null : listedRow(selected);
  // What shows is kept as picked, so the list reordering under it, an answer closing its question
  // or a switch of scope never moves the detail to another run, including one a link opened.
  const shownRow = current ?? selected;
  const keptPick =
    shownRow !== null && (picked === null || (named !== null && picked.key !== shownRow.key))
      ? shownRow
      : picked;
  const ask = selected?.ask ?? null;
  const runLayer = model.runOpen && ask !== null;
  const kindCounts = new Map<string, number>();
  for (const row of open) {
    const kind = row.ask?.kind ?? "";
    if (!isAnswered(row.key)) kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
  }
  return {
    allRuns,
    open,
    openKeys,
    askOpen,
    nodeById,
    skipped,
    workflowNames,
    section,
    queue,
    stops,
    waiting,
    shownWaiting,
    hiddenWaiting: waiting - shownWaiting,
    namedMissing,
    closedElsewhere,
    selected,
    current,
    keptPick,
    ask,
    deciding: askOpen(ask),
    runLayer,
    runShown: selected !== null && (ask === null || model.runOpen),
    runNode: selected === null ? undefined : nodeById.get(selected.runId),
    detailRunId: ask?.question.runId ?? selected?.runId ?? null,
    kindCounts,
  };
}
type Inbox = ReturnType<typeof inboxOf>;

interface Queries {
  readonly runs: Runs;
  /** The run `unlistedRunId` names. */
  readonly unlisted: Detail;
}

interface Resolved {
  /** The environment shown, which every address the page writes pins. */
  readonly env: EnvironmentId;
  readonly model: WorkflowsModel;
  readonly snapshot: WorkflowRunsSnapshot | null;
  readonly inbox: Inbox | null;
}

/** The Model as the page reads it now: the address applied and the shown row kept as picked. */
const resolve = (stored: WorkflowsModel, props: WorkflowsProps, queries: Queries): Resolved => {
  const model = opened(stored, props);
  const live = snapshotOf(queries.runs);
  const lookUp = unlistedRunId(model, live);
  const unlisted = detailOf(queries.unlisted, lookUp);
  // A link's run shows once it is read, so the page does not first say it is not here.
  const lookingUp =
    model.named !== null &&
    lookUp !== null &&
    unlisted === null &&
    Option.isNone(AsyncResult.error(queries.unlisted));
  const snapshot = live === null || lookingUp ? null : withWorkflowRun(live, unlisted);
  const env = props.environmentId;
  if (snapshot === null || model.enabled !== true) return { env, model, snapshot, inbox: null };
  const inbox = inboxOf(model, snapshot);
  const picked = inbox.keptPick === null ? null : workflowInboxRowData(inbox.keptPick);
  return { env, model: { ...model, picked }, snapshot, inbox };
};

/** What `resolve` settled, written back so the next message starts from it. */
const settled = (model: WorkflowsModel) => ({
  picked: model.picked,
  named: model.named,
  seenRunId: model.seenRunId,
  reading: model.reading,
});

const detailOf = (result: Detail, runId: string | null): WorkflowRunDetail | null =>
  Option.getOrNull(
    Option.filter(AsyncResult.value(result), (detail) => detail.run.runId === runId),
  );

const linksOf = (
  inbox: Inbox,
  detail: WorkflowRunDetail | null,
  rowDetail: WorkflowRunDetail | null,
): WorkflowInboxLinks | null =>
  inbox.selected === null
    ? null
    : workflowInboxLinks(inbox.selected, [
        ...(detail?.references ?? []),
        ...(inbox.selected.runId === inbox.detailRunId ? [] : (rowDetail?.references ?? [])),
      ]);

/**
 * The linked item the address names, among what the run lists. It belongs to the run the address
 * names; a link that names no run shows no other run's.
 */
const shownReferenceOf = (
  r: Resolved,
  detail: WorkflowRunDetail | null,
  rowDetail: WorkflowRunDetail | null,
): WorkflowRunReference | null => {
  const tab = activeWorkflowPaneTab(paneOf(r.model));
  const selected = r.inbox?.selected ?? null;
  if (tab === null || r.model.selectedRunId === null || selected === null) return null;
  const subject = selected.run?.subject;
  // A subject read from the run list says nothing of where it stands.
  const subjects: ReadonlyArray<WorkflowRunReference> =
    subject === undefined || subject === null
      ? []
      : [{ ...subject, state: null, steps: [], origin: "step" }];
  return (
    [...subjects, ...(detail?.references ?? []), ...(rowDetail?.references ?? [])].find(
      (reference) => showsReference(tab, reference),
    ) ?? null
  );
};

// apps/web's workflowReasonsAtom: unsent reasons outlive the page, which unmounts while its
// environment reconnects.
const keptReasons = new Map<EnvironmentId, Readonly<Record<string, string>>>();

const KeepWorkflowReasons = Command.make(
  "KeepWorkflowReasons",
  {
    args: {
      environmentId: EnvironmentId,
      reasons: Schema.Record(Schema.String, Schema.String),
    },
  },
  ({ environmentId, reasons }) =>
    Effect.sync(() => {
      keptReasons.set(environmentId, reasons);
      return Component.noop;
    }),
);

const setIn = <V>(
  record: Readonly<Record<string, V>>,
  key: string,
  value: NoInfer<V> | undefined,
) => {
  const next = { ...record };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
};

const focusFilter = HtmlCommand.focus(FilterRef, () => Component.noop);
const focusReason = HtmlCommand.focus(ReasonRef, () => Component.noop);
const focusAt = <N extends HTMLElement>(ref: Renderer.Ref<N>) =>
  HtmlCommand.focus(ref, () => Component.noop, { preventScroll: true });
const focusOf = (target: Exclude<FocusTarget, { readonly feed: string }>) =>
  typeof target !== "string"
    ? focusAt(ChipRef.at(target.chip))
    : target === "open-run"
      ? focusAt(OpenRunRef)
      : focusAt(target === "run" ? RunRegionRef : ViewerRegionRef);
const goBack = Router.Back.make({}).pipe(Command.asNoop);
type PlanCommand =
  | typeof focusList
  | ReturnType<typeof focusOf>
  | typeof goBack
  | ReturnType<typeof DecideWorkflowQuestion.make>;

/** What a message does: the Model's new fields, what the parent hears, and what runs. */
interface Plan {
  readonly patch: Partial<WorkflowsModel>;
  readonly events: ReadonlyArray<WorkflowsEvents>;
  readonly commands: ReadonlyArray<PlanCommand>;
}

const stay = (r: Resolved, patch: Partial<WorkflowsModel> = {}): Plan => ({
  patch: { ...settled(r.model), ...patch },
  events: [],
  commands: [],
});

const withCommands = (plan: Plan, ...commands: ReadonlyArray<PlanCommand>): Plan => ({
  ...plan,
  commands: [...plan.commands, ...commands],
});

const withEvents = (plan: Plan, ...events: ReadonlyArray<WorkflowsEvents>): Plan => ({
  ...plan,
  events: [...plan.events, ...events],
});

/** A change to what is open, which the address keeps; "push" for a level Back steps out of. */
const address = (
  r: Resolved,
  change: Partial<WorkflowsModel>,
  history: "push" | "replace",
): Plan => ({
  patch: { ...settled(r.model), ...change },
  events: [
    WorkflowsEvents.RequestedSearch({
      search: searchOf({ ...r.model, ...change }, r.env),
      history,
    }),
  ],
  commands: [],
});

/** Opening a linked item pins the run it is from; a tab of another run's starts its own. */
const paneChange = (r: Resolved, runId: string, tab: WorkflowPaneTab) => ({
  selectedRunId: runId,
  ...withPane(toggleWorkflowPaneTab(runId === r.model.selectedRunId ? paneOf(r.model) : {}, tab)),
});

const paneShows = (model: WorkflowsModel) => activeWorkflowPaneTab(paneOf(model)) !== null;

/**
 * Shows `tab` in place of the detail, or closes it when it already shows. Focus moves into the
 * item; `from` is what takes it back on close, unless an item already shows.
 */
const toggleLinkedTab = (
  r: Resolved,
  runId: string,
  tab: WorkflowPaneTab,
  from: string | null,
): Plan => {
  const showing = paneShows(r.model);
  const plan = address(r, paneChange(r, runId, tab), "replace");
  if (showing && showsTab(activeWorkflowPaneTab(paneOf(r.model)), tab)) {
    return closeLinked(r, true, plan);
  }
  return {
    ...plan,
    patch: {
      ...plan.patch,
      focusPending: "viewer",
      linkedFrom: showing ? r.model.linkedFrom : from,
    },
  };
};

/** Where focus goes back to once what `from` opened closes; null for the list. */
const openerTarget = (r: Resolved, from: string | null): FocusTarget | null => {
  if (from === null) return null;
  if (from === "run") return r.inbox?.runShown === true ? "run" : null;
  if (from.startsWith("feed:")) {
    return r.inbox?.runShown === true ? { feed: from.slice("feed:".length) } : null;
  }
  return { chip: from };
};

/**
 * apps/web's closeLinked: focus in the item goes back to what opened it (a chip once it shows
 * again, or the run's control once the run is no longer covered), else to the list. Closed from
 * the list (`moveFocus` false), focus stays where it is.
 */
const closeLinked = (
  r: Resolved,
  moveFocus = true,
  plan: Plan = address(r, NO_PANE, "replace"),
): Plan => {
  const closed = { ...plan, patch: { ...plan.patch, linkedFrom: null, focusPending: null } };
  const target = moveFocus ? openerTarget(r, r.model.linkedFrom) : null;
  return target === null
    ? withCommands(closed, focusList)
    : { ...closed, patch: { ...closed.patch, focusPending: target } };
};

/**
 * apps/web's closeRunDetail: Back when this page pushed the run's entry, else the address drops
 * it. Focus goes back to the Open run button that opened it, else to the list.
 */
const closeRun = (r: Resolved, moveFocus = true): Plan => {
  const reset = { runOpen: false, runPushed: false, runFromButton: false };
  const back = r.model.runPushed && r.model.runOpen;
  const plan = back
    ? withCommands(stay(r, reset), goBack)
    : address(r, { ...reset, ...NO_PANE }, "replace");
  return moveFocus && r.model.runFromButton
    ? { ...plan, patch: { ...plan.patch, focusPending: "open-run" } }
    : withCommands({ ...plan, patch: { ...plan.patch, focusPending: null } }, focusList);
};

/**
 * O: the run, read in the detail; for a question, shown in its place as a level Browser Back
 * steps out of. The entry under it names the run first, since a pick never reaches the address.
 */
const openRun = (r: Resolved, fromButton: boolean): Plan => {
  const selected = r.inbox?.selected ?? null;
  if (selected === null) return stay(r);
  if (r.inbox?.ask == null) return stay(r, { reading: true, focusPending: "run" });
  const named = { selectedRunId: selected.runId, runOpen: false, ...NO_PANE };
  const opened = {
    selectedRunId: selected.runId,
    runOpen: true,
    reading: true,
    ...NO_PANE,
  };
  return withEvents(
    {
      patch: {
        ...settled(r.model),
        ...opened,
        runPushed: true,
        runFromButton: fromButton,
        focusPending: "run",
        linkedFrom: null,
      },
      events: [
        WorkflowsEvents.RequestedSearch({
          search: searchOf({ ...r.model, ...named }, r.env),
          history: "replace",
        }),
      ],
      commands: [],
    },
    WorkflowsEvents.RequestedSearch({
      search: searchOf({ ...r.model, ...opened }, r.env),
      history: "push",
    }),
  );
};

/** While a linked item is open, moving on shows the next row's own, or closes it. */
const follow = (r: Resolved, row: WorkflowInboxRow | null): Partial<WorkflowsModel> | null => {
  if (!paneShows(r.model) || row === null || row.key === r.inbox?.current?.key) return null;
  const primary = workflowInboxPrimaryLink(row);
  // The opener belonged to the row being left.
  return primary === null
    ? { ...NO_PANE, linkedFrom: null }
    : { ...paneChange(r, row.runId, tabOf(primary)), linkedFrom: null };
};

const pick = (r: Resolved, key: string | null): Plan => {
  const row = r.inbox?.queue.find((candidate) => candidate.key === key) ?? null;
  const patch: Partial<WorkflowsModel> = {
    picked: row === null ? null : workflowInboxRowData(row),
    named: null,
    armed: null,
    picks: r.model.picks + 1,
    reading: key !== null ? true : r.model.reading,
    focusPending: null,
  };
  const followed = follow(r, row);
  return followed === null ? stay(r, patch) : address(r, { ...patch, ...followed }, "replace");
};

const move = (r: Resolved, step: 1 | -1) =>
  r.inbox === null
    ? stay(r)
    : pick(r, workflowInboxStep(r.inbox.queue, r.inbox.current?.key ?? null, step, r.inbox.stops));

/**
 * A number arms its choice and Enter sends it, so a stray key never answers. A focused button's
 * own Enter must not answer too, so arming from one (`toList`) hands focus to the list, where the
 * Enter that follows confirms. Null when the key arms nothing.
 */
const arm = (r: Resolved, key: string, toList: boolean): Plan | null => {
  const ask = r.inbox?.ask ?? null;
  if (r.inbox === null || !r.inbox.askOpen(ask) || !/^[1-9]$/.test(key)) return null;
  const choice = ask.view.choices[Number(key) - 1];
  if (choice === undefined || r.model.pending[ask.key] !== undefined) return null;
  const armed = stay(r, { armed: { key: ask.key, choice: choice.value }, armedOffList: toList });
  if (choice.requireReason && (r.model.reasons[ask.key] ?? "").trim() === "") {
    return withCommands(armed, focusReason);
  }
  return toList ? withCommands(armed, focusList) : armed;
};

const armedChoice = (r: Resolved) => {
  const armed = r.model.armed;
  return armed !== null && armed.key === r.inbox?.ask?.key ? armed.choice : null;
};

/** Enter sends the armed choice where focus is on no button of its own. */
const enterConfirms = (r: Resolved) =>
  armedChoice(r) !== null &&
  (r.model.focusArea === "viewer" ||
    r.model.focusArea === "list" ||
    (r.model.armedOffList && (r.model.focusArea === "control" || r.model.focusArea === "page")));

const confirm = (r: Resolved): Plan => {
  const choice = armedChoice(r);
  return choice === null ? stay(r) : submit(r, choice);
};

const submit = (r: Resolved, value: string): Plan => {
  const inbox = r.inbox;
  const selected = inbox?.selected ?? null;
  const ask = inbox?.ask ?? null;
  if (inbox === null || selected === null || !inbox.askOpen(ask)) return stay(r);
  if (r.model.pending[ask.key] !== undefined) return stay(r);
  const choice = ask.view.choices.find((candidate) => candidate.value === value);
  if (choice === undefined) return stay(r);
  const reason = (r.model.reasons[ask.key] ?? "").trim();
  if (choice.requireReason && reason === "") {
    return withCommands(stay(r, { armed: { key: ask.key, choice: value } }), focusReason);
  }
  return withCommands(
    stay(r, {
      armed: null,
      errors: setIn(r.model.errors, ask.key, undefined),
      pending: setIn(r.model.pending, ask.key, {
        row: workflowInboxRowData(selected),
        choice: value,
      }),
    }),
    DecideWorkflowQuestion.make({
      runId: ask.question.runId,
      name: ask.question.name,
      choice: value,
      reason: reason === "" ? null : reason,
      key: ask.key,
      picks: r.model.picks,
      advance: !inbox.allRuns,
    }),
    // The choices are locked while it sends; the list keeps the keys.
    focusList,
  );
};

const toggleRun = (r: Resolved, fromButton: boolean) =>
  r.inbox?.selected == null
    ? stay(r)
    : r.inbox.runLayer
      ? closeRun(r, fromButton)
      : openRun(r, fromButton);

/**
 * L: the subject, or else the first linked item, in place of the detail; again, closed. Opened
 * while reading the run, it goes back to the run; else to the list.
 */
const toggleLinked = (r: Resolved, links: WorkflowInboxLinks | null, fromRun: boolean) => {
  const selected = r.inbox?.selected ?? null;
  if (selected === null || links === null) return stay(r);
  if (paneShows(r.model)) return closeLinked(r, false);
  const target = links.inApp[0];
  if (target === undefined) return stay(r);
  return toggleLinkedTab(r, selected.runId, tabOf(target), fromRun ? "run" : null);
};

/** Whether the pending focus has its target on screen, so focusing it lands. */
const focusReady = (r: Resolved): boolean => {
  const target = r.model.focusPending;
  if (target === null || r.inbox === null) return false;
  const covered = paneShows(r.model);
  if (target === "viewer") return covered;
  if (target === "run") return r.inbox.runShown && !covered;
  if (target === "open-run") return r.inbox.ask !== null && !r.inbox.runLayer;
  if ("feed" in target) return r.inbox.runShown && !covered;
  return !covered;
};

/** One server's definitions among every server's, read through that server's services. */
const WorkflowDefinitionsOn = Component.provide(WorkflowDefinitions, {
  key: (props) => props.environmentId,
  layer: (environmentId) =>
    environmentId === undefined
      ? EnvironmentServices.parentLayer
      : EnvironmentServices.environmentLayer(environmentId),
});

const WorkflowsViewBase = Html.component({
  name: "WorkflowsView",
  props: WorkflowsProps,
  model: WorkflowsModel,
  message: WorkflowsMessage,
  events: WorkflowsEvents,
  reads: { now: AppClock, i18n: I18n, canCopyFiles: DesktopCopyFile },
  queries: {
    runs: {
      query: LiveWorkflowRuns,
      args: ({ props, model }) =>
        model.enabled === true ? { environmentId: props.environmentId } : undefined,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? WorkflowsMessage.ReceivedRuns() : undefined,
    },
    unlisted: {
      query: GetWorkflowRun,
      args: ({ props, model, queries }) => {
        const snapshot = snapshotOf(queries.runs);
        const runId = unlistedRunId(opened(model, props), snapshot);
        return snapshot === null || runId === null
          ? undefined
          : { environmentId: props.environmentId, runId, revision: revisionOf(snapshot, runId) };
      },
    },
    detail: {
      query: GetWorkflowRun,
      args: ({ props, model, queries }) => {
        const { snapshot, inbox } = resolve(model, props, queries);
        const runId = inbox?.detailRunId ?? null;
        return snapshot === null || runId === null
          ? undefined
          : { environmentId: props.environmentId, runId, revision: revisionOf(snapshot, runId) };
      },
    },
    // Each environment's config, for which have workflows on and can be picked.
    configs: {
      queryMany: LiveServerConfig,
      args: ({ props }) =>
        (props.environments ?? []).map((environment) => ({
          environmentId: environment.environmentId,
        })),
      restore: false,
    },
    // A question asked by a run the row's run invoked: the row's own run lists items too.
    rowDetail: {
      query: GetWorkflowRun,
      args: ({ props, model, queries }) => {
        const { snapshot, inbox } = resolve(model, props, queries);
        const runId = inbox?.selected?.runId ?? null;
        return snapshot === null || runId === null || runId === inbox?.detailRunId
          ? undefined
          : { environmentId: props.environmentId, runId, revision: revisionOf(snapshot, runId) };
      },
    },
  },
}).make({
  init: ({ props }) => {
    const run = props.search?.run ?? null;
    return {
      workflow: EVERY_WORKFLOW,
      showSkipped: false,
      filterText: "",
      filterKind: null,
      sort: "oldest",
      picked: null,
      named: run,
      seenRunId: run,
      // On narrow screens a link to a run or an item opens on it.
      reading: run !== null || props.search?.pane !== undefined,
      narrow: false,
      answered: {},
      pending: {},
      errors: {},
      reasons: keptReasons.get(props.environmentId) ?? {},
      reasonFocused: false,
      armed: null,
      armedOffList: false,
      picks: 0,
      listClaimed: false,
      selectedRunId: run,
      editing: false,
      allServers: false,
      file: null,
      fileMenu: null,
      pane: null,
      tab: null,
      queue: false,
      runOpen: false,
      enabled: null,
      focusPending: null,
      runFromButton: false,
      runPushed: false,
      linkedFrom: null,
      focusArea: "list",
      focusLayer: null,
    };
  },
  update: {
    ChangedWorkflowsEnabled: ($, { enabled }) => $.evolve({ enabled }),
    ChangedViewport: ($, { narrow }) => $.evolve({ narrow }),
    ReceivedRuns: ($) => {
      const r = resolve($.model, $.props, $.queries);
      // The list is where the keys work, so it takes focus when it first shows.
      const plan =
        r.inbox === null || $.model.listClaimed
          ? stay(r)
          : withCommands(stay(r, { listClaimed: true }), focusList);
      return $.evolve(plan.patch).run(...plan.commands);
    },
    SelectedScope: ($, { scope }) => {
      const r = resolve($.model, $.props, $.queries);
      if ((scope === "queue") === r.model.queue) return $;
      // The two views are one list in two scopes; the list keeps its own pick across the switch.
      const plan = address(
        r,
        {
          queue: scope === "queue",
          selectedRunId: null,
          runOpen: false,
          runPushed: false,
          focusPending: null,
          ...NO_PANE,
        },
        "push",
      );
      return $.evolve(plan.patch).emit(...plan.events);
    },
    SelectedWorkflow: ($, { workflow }) => {
      const plan = stay(resolve($.model, $.props, $.queries), { workflow });
      return $.evolve(plan.patch).run(focusList);
    },
    SelectedKind: ($, { kind }) => {
      const plan = stay(resolve($.model, $.props, $.queries), {
        filterKind: kind === EVERY_KIND ? null : kind,
      });
      return $.evolve(plan.patch).run(focusList);
    },
    SelectedSort: ($, { sort }) => {
      const plan = stay(resolve($.model, $.props, $.queries), { sort });
      return $.evolve(plan.patch).run(focusList);
    },
    UpdatedFilter: ($, { text }) =>
      $.evolve(stay(resolve($.model, $.props, $.queries), { filterText: text }).patch),
    PressedFilterKey: ($) => $.run(focusList),
    ToggledSkipped: ($) => $.evolve({ showSkipped: (shown) => !shown }),
    PickedRow: ($, { key }) => {
      const plan = pick(resolve($.model, $.props, $.queries), key);
      return $.evolve(plan.patch).emit(...plan.events);
    },
    PressedListKey: ($, { key }) => {
      const r = resolve($.model, $.props, $.queries);
      const ask = r.inbox?.ask ?? null;
      const plan = ((): Plan => {
        if (key === "ArrowDown") return move(r, 1);
        if (key === "ArrowUp") return move(r, -1);
        if (key === "Enter") return confirm(r);
        if (key === "r") {
          return r.inbox !== null && r.inbox.askOpen(ask)
            ? withCommands(stay(r), focusReason)
            : stay(r);
        }
        return arm(r, key, false) ?? stay(r);
      })();
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(...plan.commands);
    },
    // apps/web's keys by where focus is: the list takes them all; elsewhere J, K and L move on
    // where they mean nothing else, and Esc goes back a step.
    PressedShortcut: ($, { key }) => {
      const r = resolve($.model, $.props, $.queries);
      const area = r.model.focusArea;
      const layer = r.model.focusLayer;
      const links = () =>
        r.inbox === null
          ? null
          : linksOf(
              r.inbox,
              detailOf($.queries.detail, r.inbox.detailRunId),
              detailOf($.queries.rowDetail, r.inbox.selected?.runId ?? null),
            );
      const plan = ((): Plan => {
        if (area === "outside") return stay(r);
        if (key === "j") return area === "field" || area === "widget" ? stay(r) : move(r, 1);
        if (key === "k") return area === "field" || area === "widget" ? stay(r) : move(r, -1);
        if (key === "l") {
          if (area === "field" || area === "widget") return stay(r);
          const inLayer = area === "viewer" || area === "viewer-control";
          return inLayer && layer === "viewer"
            ? closeLinked(r)
            : toggleLinked(r, links(), inLayer && layer === "run");
        }
        if (key === "Escape") {
          if (area === "page") return stay(r);
          if (area === "viewer" || area === "viewer-control") {
            return layer === "viewer"
              ? closeLinked(r)
              : r.inbox?.runLayer === true
                ? closeRun(r)
                : withCommands(stay(r, { reading: false }), focusList);
          }
          if (area !== "list") return withCommands(stay(r, { reading: false }), focusList);
          // From the list, closing a layer leaves focus on the list.
          return r.model.armed !== null
            ? stay(r, { armed: null })
            : paneShows(r.model)
              ? closeLinked(r, false)
              : r.inbox?.runLayer === true
                ? closeRun(r, false)
                : stay(r);
        }
        if (key === "Enter") return enterConfirms(r) ? confirm(r) : stay(r);
        if (/^[1-9]$/.test(key)) {
          if (!KEY_AREAS.has(area)) return stay(r);
          return arm(r, key, area === "control" || area === "page") ?? stay(r);
        }
        if (area !== "list") return stay(r);
        if (key === "o") return toggleRun(r, false);
        if (key === "/") return withCommands(stay(r), focusFilter);
        return stay(r);
      })();
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(...plan.commands);
    },
    PressedReasonKey: ($, { key }) => {
      const r = resolve($.model, $.props, $.queries);
      const armed = r.model.armed;
      // The reason field's own way to send the choice it is armed with.
      const plan =
        key === "Enter" && armed !== null && armed.key === r.inbox?.ask?.key
          ? submit(r, armed.choice)
          : key === "Escape"
            ? withCommands(stay(r), focusList)
            : stay(r);
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(...plan.commands);
    },
    UpdatedReason: ($, { key, value }) => {
      const reasons = setIn($.model.reasons, key, value === "" ? undefined : value);
      return $.evolve({ reasons }).run(
        KeepWorkflowReasons.make({ environmentId: $.props.environmentId, reasons }),
      );
    },
    PressedChoice: ($, { choice }) => {
      const plan = submit(resolve($.model, $.props, $.queries), choice);
      return $.evolve(plan.patch).run(...plan.commands);
    },
    PressedCancelArmed: ($) => $.evolve({ armed: null }),
    SucceededDecideQuestion: ($, { key, choice, picks, advance }) => {
      const r = resolve($.model, $.props, $.queries);
      const reasons = setIn(r.model.reasons, key, undefined);
      const keep = KeepWorkflowReasons.make({ environmentId: $.props.environmentId, reasons });
      const listed = r.inbox?.open.find((row) => row.key === key);
      const row = listed === undefined ? r.model.pending[key]?.row : workflowInboxRowData(listed);
      const answered =
        row === undefined ? r.model.answered : setIn(r.model.answered, key, { row, choice });
      const pending = setIn(r.model.pending, key, undefined);
      // Needs you is worked through, so it moves on; not if the person picked something else or
      // left Needs you meanwhile. Not by the row's key: the live runs can drop the question first.
      if (
        r.snapshot === null ||
        !advance ||
        r.model.picks !== picks ||
        r.inbox?.allRuns !== false
      ) {
        return $.evolve(stay(r, { answered, pending, reasons }).patch).run(keep);
      }
      const after: Resolved = {
        ...r,
        inbox: inboxOf({ ...r.model, answered, pending }, r.snapshot),
      };
      const queue = after.inbox?.queue ?? [];
      const next = workflowInboxNext(
        queue,
        key,
        (candidate) => candidate !== key && after.inbox?.stops(candidate) === true,
      );
      const nextRow = queue.find((candidate) => candidate.key === next) ?? null;
      const patch: Partial<WorkflowsModel> = {
        answered,
        pending,
        reasons,
        picked: nextRow === null ? null : workflowInboxRowData(nextRow),
        named: null,
      };
      const followed = follow(after, nextRow);
      const plan =
        followed === null
          ? stay(after, patch)
          : address(after, { ...patch, ...followed }, "replace");
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(keep);
    },
    FailedDecideQuestion: ($, { key, message }) =>
      $.evolve({
        pending: (pending) => setIn(pending, key, undefined),
        errors: (errors) => setIn(errors, key, message),
      }),
    PressedOpenRun: ($) => {
      const plan = toggleRun(resolve($.model, $.props, $.queries), true);
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(...plan.commands);
    },
    PressedCloseRun: ($) => {
      const plan = closeRun(resolve($.model, $.props, $.queries));
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(...plan.commands);
    },
    PressedBackToList: ($) =>
      $.evolve(stay(resolve($.model, $.props, $.queries), { reading: false }).patch),
    PressedOpenLink: ($, { kind, key }) => {
      const r = resolve($.model, $.props, $.queries);
      const selected = r.inbox?.selected ?? null;
      if (selected === null) return $;
      const plan = toggleLinkedTab(r, selected.runId, { kind, key }, `${kind}:${key}`);
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(...plan.commands);
    },
    PressedCloseLinked: ($) => {
      const plan = closeLinked(resolve($.model, $.props, $.queries));
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(...plan.commands);
    },
    PressedShowAllQuestions: ($) => $.evolve({ filterText: "", filterKind: null }),
    PressedNotHereBack: ($) =>
      $.evolve(stay(resolve($.model, $.props, $.queries), { named: null, reading: false }).patch),
    PressedOpenDefinitions: ($) => {
      const r = resolve($.model, $.props, $.queries);
      const plan = address(r, { editing: true, allServers: false, file: null, ...NO_PANE }, "push");
      return $.evolve(plan.patch).emit(...plan.events);
    },
    PickedAllServers: ($) => {
      const r = resolve($.model, $.props, $.queries);
      const plan = address(r, { editing: true, allServers: true, file: null, ...NO_PANE }, "push");
      return $.evolve(plan.patch).emit(...plan.events);
    },
    PressedBackToRuns: ($) => {
      const r = resolve($.model, $.props, $.queries);
      const plan = address(
        r,
        { editing: false, allServers: false, file: null, ...NO_PANE },
        "push",
      );
      return $.evolve(plan.patch).emit(...plan.events);
    },
    // A file always opens on its own server, even from every server's list.
    RequestedOpenFileDefinitions: ($, { name, environmentId }) => {
      const r = resolve($.model, $.props, $.queries);
      const plan = address(
        { ...r, env: environmentId ?? r.env },
        { editing: true, file: name, ...NO_PANE },
        "push",
      );
      return $.evolve(plan.patch).emit(...plan.events);
    },
    OpenedFileTitleMenu: ($, { x, y }) =>
      $.model.file === null
        ? $
        : $.run(
            LoadFileTitleMenu.make({ x, y }).pipe(
              Command.map((menu) => WorkflowsMessage.LoadedFileTitleMenu({ menu })),
            ),
          ),
    // apps/web's Workflows file title menu: Copy path, then the file's Open, Reveal and Open with.
    LoadedFileTitleMenu: ($, { menu }) => {
      if (menu === null || $.model.file === null) return $;
      const actions = fileTitleMenuActions(
        configOf($.queries, $.props.environmentId),
        $.reads.canCopyFiles,
      );
      return $.evolve({ fileMenu: menu }).run(
        ...nativeMenu(
          nativeFileTitleMenuItems(actions, messagesFor($.reads.i18n.locale)),
          menu,
          (value) =>
            value === null
              ? WorkflowsMessage.DismissedFileTitleMenu()
              : WorkflowsMessage.PickedFileTitleMenuItem({ value }),
        ),
      );
    },
    DismissedFileTitleMenu: ($) => $.evolve({ fileMenu: null }),
    PickedFileTitleMenuItem: ($, { value }) => {
      const menu = $.model.fileMenu;
      const file = $.model.file;
      if (menu === null || file === null) return $;
      const step = $.evolve({ fileMenu: null });
      const actions = fileTitleMenuActions(
        configOf($.queries, $.props.environmentId),
        $.reads.canCopyFiles,
      );
      const action = fileTitleMenuAction(value, actions);
      if (action === null) return step;
      const m = messagesFor($.reads.i18n.locale);
      if (action._tag === "copy-file") {
        return step.send(Toast.Owner, copyFileStartedToast(m)).run(
          CopyFile.make({
            environmentId: $.props.environmentId,
            source: { _tag: "Workspace", cwd: menu.directory, path: file },
          }).pipe(Command.map((outcome) => WorkflowsMessage.SettledCopyFile({ outcome }))),
        );
      }
      if (action._tag === "copy") {
        return step.run(
          CopyTextReportingFailure.make({ text: workspaceHostPath(menu.directory, file) }).pipe(
            Command.map((failure) =>
              failure === null
                ? Component.noop
                : WorkflowsMessage.FailedFileTitleMenuAction({
                    title: m(msg("Failed to copy path")),
                    message: m(failure),
                  }),
            ),
          ),
        );
      }
      const title =
        value === "open"
          ? m(msg("Could not open file"))
          : action.reveal
            ? m(msg("Unable to reveal file"))
            : m(msg`Could not open in ${{ editor: editorName(action.editor) }}`);
      return step.run(
        OpenFileInEditor.make({
          cwd: menu.directory,
          relativePath: file,
          editor: action.editor,
          line: 0,
          reveal: action.reveal,
        }).pipe(
          Command.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              WorkflowsMessage.FailedFileTitleMenuAction({
                title,
                message: FilesApi.filesErrorText(error),
              }),
          }),
        ),
      );
    },
    SettledCopyFile: ($, { outcome }) => {
      const toast = copyFileOutcomeToast(messagesFor($.reads.i18n.locale), outcome);
      return toast === null ? $ : $.send(Toast.Owner, toast);
    },
    FailedFileTitleMenuAction: ($, { title, message }) =>
      $.send(
        Toast.Owner,
        Toast.add({ id: "workflow-file-menu", variant: "error", title, description: message }),
      ),
    RequestedOpenRunFeed: ($, { runId }) => {
      const r = resolve($.model, $.props, $.queries);
      // Another run, such as the one this one was started by, opens among all runs.
      const plan = address(
        r,
        { selectedRunId: runId, queue: false, runOpen: false, ...NO_PANE },
        "push",
      );
      return $.evolve(plan.patch).emit(...plan.events);
    },
    // The run's own chips and transcripts open from the run, which takes focus back.
    RequestedOpenThreadFeed: ($, { runId, threadId, environmentId, opener }) => {
      const tab = { thread: threadId, ...(environmentId === null ? {} : { env: environmentId }) };
      const r = resolve($.model, $.props, $.queries);
      const plan = toggleLinkedTab(r, runId, tab, `feed:${opener}`);
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(...plan.commands);
    },
    RequestedOpenReferenceFeed: ($, { runId, kind, key, opener }) => {
      const r = resolve($.model, $.props, $.queries);
      const plan = toggleLinkedTab(r, runId, { kind, key }, `feed:${opener}`);
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(...plan.commands);
    },
    RequestedOpenThreadPane: ($, { thread }) =>
      $.emit(WorkflowsEvents.RequestedOpenThread({ thread, via: null })),
    RequestedSideChatOf: ($, event) => $.emit(WorkflowsEvents.RequestedSideChatOf(event)),
    PressedOpenLinkedPage: ($) => {
      const r = resolve($.model, $.props, $.queries);
      const reference =
        r.inbox === null
          ? null
          : shownReferenceOf(
              r,
              detailOf($.queries.detail, r.inbox.detailRunId),
              detailOf($.queries.rowDetail, r.inbox.selected?.runId ?? null),
            );
      const route =
        reference === null ? null : workflowReferencePage($.props.environmentId, reference);
      return route === null ? $ : $.emit(WorkflowsEvents.RequestedOpenRoute({ route }));
    },
    PressedLayerKey: ($, { layer, key }) => {
      const r = resolve($.model, $.props, $.queries);
      const plan = ((): Plan => {
        switch (key) {
          case "j":
            return move(r, 1);
          case "k":
            return move(r, -1);
          case "l":
            return layer === "viewer" || r.inbox === null
              ? closeLinked(r)
              : toggleLinked(
                  r,
                  linksOf(
                    r.inbox,
                    detailOf($.queries.detail, r.inbox.detailRunId),
                    detailOf($.queries.rowDetail, r.inbox.selected?.runId ?? null),
                  ),
                  true,
                );
          case "Escape":
            // The linked item, then the run over the question, then back to the list.
            return layer === "viewer"
              ? closeLinked(r)
              : r.inbox?.runLayer === true
                ? closeRun(r)
                : withCommands(stay(r, { reading: false }), focusList);
          default:
            return stay(r);
        }
      })();
      return $.evolve(plan.patch)
        .emit(...plan.events)
        .run(...plan.commands);
    },
    FocusedArea: ($, { area, layer }) =>
      $.evolve({ focusArea: area, focusLayer: layer, armedOffList: false, reasonFocused: false }),
    FocusedReason: ($) =>
      $.evolve({ focusArea: "field", focusLayer: null, armedOffList: false, reasonFocused: true }),
    BlurredReason: ($) => $.evolve({ reasonFocused: false }),
    // The feed took focus back for its control, or found it gone: then the run takes it.
    FocusedFeedOpener: ($, { found }) => {
      const step = $.evolve({ focusPending: null });
      return found ? step : step.run(focusOf("run"));
    },
    ReadiedFocus: ($) => {
      const target = $.model.focusPending;
      return target === null || (typeof target !== "string" && "feed" in target)
        ? $
        : $.evolve({ focusPending: null }).run(focusOf(target));
    },
    // A server picked over the definitions shows its own definitions, as apps/web.
    SelectedEnvironment: ($, { environmentId }) =>
      opened($.model, $.props).editing
        ? $.emit(
            WorkflowsEvents.RequestedSearch({
              search: { env: environmentId, definitions: "true" },
              history: "push",
            }),
          )
        : $.emit(WorkflowsEvents.RequestedEnvironment({ environmentId })),
    PressedPoppedOutThread: ($, event) => $.emit(WorkflowsEvents.RequestedPoppedOutThread(event)),
  },
  subscriptions: ({ model: stored, props, queries }) => {
    const r = resolve(stored, props, queries);
    const model = r.model;
    const listShows = !model.editing && r.snapshot !== null;
    return [
      // A layer that opens or closes through the address shows a render later than the message
      // that asked; its focus waits for that render.
      model.focusPending !== null &&
        (typeof model.focusPending === "string" || !("feed" in model.focusPending)) &&
        focusReady(r) &&
        Subscription.make("workflows-focus", JSON.stringify(model.focusPending), () =>
          Stream.make(WorkflowsMessage.ReadiedFocus()),
        ),
      // J, K and L move through the list from anywhere they mean nothing else; the numbers arm a
      // choice from KEY_AREAS, and Enter confirms where no button would take it.
      listShows &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) =>
            press.defaultPrevented ||
            press.composing ||
            press.modal ||
            press.editable ||
            press.meta ||
            press.ctrl ||
            press.alt ||
            !(
              ["j", "k", "l", "o", "/", "Escape"].includes(press.key) ||
              (press.key === "Enter" && enterConfirms(r)) ||
              (KEY_AREAS.has(model.focusArea) && arm(r, press.key, false) !== null)
            )
              ? undefined
              : WorkflowsMessage.PressedShortcut({ key: press.key }),
          { preventDefault: true },
        ),
      HtmlSubscription.onMediaQuery("(max-width: 767px)", (narrow) =>
        WorkflowsMessage.ChangedViewport({ narrow }),
      ),
      Subscription.make(
        "workflows-enabled",
        Stream.unwrap(
          Effect.map(WorkflowsApi.WorkflowsApi, (api) =>
            api.enabled.pipe(
              // A server that cannot say keeps the page usable; the runs stream reports errors.
              Stream.catch(() => Stream.make(true)),
              Stream.map((enabled) => WorkflowsMessage.ChangedWorkflowsEnabled({ enabled })),
            ),
          ),
        ),
      ),
    ];
  },
  view: (h, stored) => {
    const r = resolve(stored, h.props, h.queries);
    const model = r.model;
    const m = messagesFor(h.reads.i18n.locale);
    const away = h.props.away ?? null;
    const definitionsLabel = m(msg({ context: "workflow definition files" })`Definitions`);
    const theme = h.props.theme ?? "dark";
    const nowMs = appClockMs(h.reads.now);
    const since = (iso: string) => formatRelativeTimeLabel(iso, m, nowMs);
    // apps/web's WorkspaceBreadcrumb trail; an ancestor is a muted button back to it.
    const ancestor = (message: WorkflowsMessage, label: string) =>
      PlainButton(h, { onPress: message })
        .class(
          "inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        )
        .children(Breadcrumb.Text(h).children(label));

    // Only servers with workflows on in Labs can be picked; the one shown, away or with them
    // off, stays named.
    const workflowEnvironments = (h.props.environments ?? []).filter((environment) =>
      Option.match(h.queries.configs.get({ environmentId: environment.environmentId }), {
        onNone: () => false,
        onSome: (entry) =>
          Option.match(AsyncResult.value(entry.result), {
            onNone: () => false,
            onSome: (config) => config.settings.workflowsEnabled === true,
          }),
      }),
    );
    const shownElsewhere = (
      away !== null
        ? [away]
        : (h.props.environments ?? []).filter(
            (environment) => environment.environmentId === h.props.environmentId,
          )
    ).filter(
      (environment) =>
        !workflowEnvironments.some((shown) => shown.environmentId === environment.environmentId),
    );
    const allServers = listsAllServers(model);
    const allServersLabel = m(msg({ context: "every T3 Code server" })`All servers`);
    const header = h.header
      .class(
        "workspace-titlebar flex h-[52px] shrink-0 items-center gap-3 border-b border-border px-5",
      )
      .on("focusin", () => focusedIn("page"))
      .children(
        Breadcrumb.Root(h, {
          label: m(msg("Workflows breadcrumb")),
          children: [
            Breadcrumb.Item(h, { current: !model.editing })
              .key("workflows")
              .children(
                model.editing
                  ? ancestor(WorkflowsMessage.PressedBackToRuns(), m(msg("Workflows")))
                  : h.h1.class("truncate").children(m(msg("Workflows"))),
              ),
            model.editing ? Breadcrumb.Separator(h).key("definitions-separator") : null,
            model.editing
              ? Breadcrumb.Item(h, { current: model.file === null })
                  .key("definitions")
                  .children(
                    model.file === null
                      ? h.h1.class("truncate").children(definitionsLabel)
                      : ancestor(
                          WorkflowsMessage.RequestedOpenFileDefinitions({ name: null }),
                          definitionsLabel,
                        ),
                  )
              : null,
            model.file === null ? null : Breadcrumb.Separator(h).key("file-separator"),
            model.file === null
              ? null
              : Breadcrumb.Item(h, { current: true, fill: true })
                  .key("file")
                  .children(
                    h.h1
                      .class("min-w-0")
                      .on(
                        "contextmenu",
                        ({ x, y }) => WorkflowsMessage.OpenedFileTitleMenu({ x, y }),
                        { preventDefault: true },
                      )
                      .children(Breadcrumb.Text(h).class("font-mono").children(model.file)),
                    model.fileMenu === null
                      ? null
                      : RowContextMenu(h, {
                          key: "workflow-file-menu",
                          label: model.file,
                          x: model.fileMenu.x,
                          y: model.fileMenu.y,
                          items: pageFileTitleMenuItems(
                            fileTitleMenuActions(
                              configOf(h.queries, h.props.environmentId),
                              h.reads.canCopyFiles,
                            ),
                            m,
                          ),
                          onPick: (value) => WorkflowsMessage.PickedFileTitleMenuItem({ value }),
                          onClose: () => WorkflowsMessage.DismissedFileTitleMenu(),
                        }),
                  ),
          ],
        }).class("flex-1"),
        (allServers && workflowEnvironments.length > 0) ||
          (workflowEnvironments.length > 1 && away === null && model.enabled !== false) ||
          ((away !== null || model.enabled === false) && workflowEnvironments.length > 0)
          ? h.span
              .class("contents")
              .on("focusin", () => focusedIn("outside"))
              .children(
                NativeSelect(h, {
                  label: m(msg({ context: "a T3 Code server to pick" })`Environment`),
                  size: "sm",
                  width: "w-auto max-w-72",
                  value: allServers ? "" : (away?.environmentId ?? h.props.environmentId),
                  options: [
                    ...(model.editing && (allServers || workflowEnvironments.length > 1)
                      ? [{ value: "", label: allServersLabel }]
                      : []),
                    ...[...shownElsewhere, ...workflowEnvironments].map((environment) => ({
                      value: environment.environmentId,
                      label: environment.label,
                    })),
                  ],
                  onChange: (value) => {
                    if (value === "") return WorkflowsMessage.PickedAllServers();
                    const picked = workflowEnvironments.find(
                      (environment) => environment.environmentId === value,
                    );
                    return picked === undefined
                      ? undefined
                      : WorkflowsMessage.SelectedEnvironment({
                          environmentId: picked.environmentId,
                        });
                  },
                }),
              )
          : null,
        model.editing || model.enabled !== true || away !== null
          ? null
          : SegmentedControl(h, {
              key: "scope",
              label: m(msg("How to show workflows")),
              size: "sm",
              value: model.queue ? "queue" : "all",
              options: [
                {
                  value: "queue",
                  label: m(
                    msg({
                      context: "workflow runs that wait on the user, worked through one by one",
                    })`Needs you`,
                  ),
                },
                { value: "all", label: m(msg({ context: "every workflow run" })`All runs`) },
              ],
              onChange: (scope) => WorkflowsMessage.SelectedScope({ scope }),
            }),
        model.editing || model.enabled !== true
          ? null
          : Button(h, {
              variant: "outline",
              size: "sm",
              onPress: WorkflowsMessage.PressedOpenDefinitions(),
            }).children(LucideIcon(h, FileCode2), definitionsLabel),
      );

    const frame = <R>(body: View.Input<WorkflowsMessage, R>) =>
      h.section
        .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-foreground")
        // Focus that leaves the page, or goes nowhere, leaves the list's keys working.
        .on("focusout", ({ within }) => (within ? undefined : focusedIn("list")))
        .children(header, body);

    if (allServers) {
      return frame(
        h.div.class("scrollbar-gutter-both min-h-0 flex-1 overflow-auto").children(
          workflowEnvironments.map(({ environmentId, label }) =>
            h.section
              .key(environmentId)
              .class("mx-auto w-full max-w-3xl space-y-1 p-4 sm:p-6")
              .children(
                h.h2.attr("dir", "auto").class("truncate text-sm font-medium").children(label),
                WorkflowDefinitionsOn(h, {
                  key: `definitions:${environmentId}`,
                  props: { file: null, environmentId, theme: h.props.theme, grouped: true },
                  onEmit: (event) =>
                    WorkflowsMessage.RequestedOpenFileDefinitions({
                      name: event.name,
                      environmentId,
                    }),
                }),
              ),
          ),
        ),
      );
    }

    if (model.editing) {
      return frame(
        WorkflowDefinitions(h, {
          props: { file: model.file, environmentId: h.props.environmentId, theme: h.props.theme },
          onEmit: (event) => WorkflowsMessage.RequestedOpenFileDefinitions({ name: event.name }),
        }),
      );
    }

    if (h.props.starting === true) {
      return frame(
        h.p
          .attr("role", "status")
          .class("p-6 text-sm text-muted-foreground")
          .children(m(msg("Loading workflow runs…"))),
      );
    }

    if (away !== null) {
      return frame(
        Empty(h, {
          icon: Icons.workflow(h, 16),
          title: m(msg`${{ name: away.label }} is not connected`),
          description: m(
            msg`Its workflows show again when it reconnects. Pick another environment to see its runs.`,
          ),
        }),
      );
    }

    if (model.enabled === false) {
      return frame(
        Empty(h, {
          icon: Icons.workflow(h, 16),
          title: m(msg("Workflows are off")),
          description: interleave(
            m(msg`Turn them on for this server in ${{ link: part("link") }}.`),
            {
              link: h.a
                .attr("href", "/settings/labs")
                .class("underline underline-offset-2")
                .children(m(msg("Settings → Labs"))),
            },
          ),
        }),
      );
    }

    const snapshot = r.snapshot;
    const error = Option.getOrNull(
      Option.map(AsyncResult.error(h.queries.runs), WorkflowsApi.workflowsErrorText),
    );
    if (snapshot === null && error !== null) {
      return frame(
        Empty(h, {
          icon: Icons.workflow(h, 16),
          title: m(msg("Could not load workflow runs")),
          description: error,
        }),
      );
    }

    const shownTab = activeWorkflowPaneTab(paneOf(model));
    // A broken file is said even where nothing has run, or its workflows would just seem missing.
    const problemAlert =
      snapshot?.definition?.problem == null
        ? null
        : Alert(h, { variant: "error", size: "sm" })
            .class("mx-3 mt-3 flex shrink-0 items-center gap-3")
            .children(
              h.span
                .class("min-w-0 flex-1 text-muted-foreground")
                .children(
                  h.span
                    .class("font-medium text-destructive")
                    .children(m(msg("A workflow file has a problem."))),
                  " ",
                  m(msg("The last version that did keeps running.")),
                ),
              Button(h, {
                variant: "outline",
                size: "xs",
                onPress: WorkflowsMessage.PressedOpenDefinitions(),
              }).children(m(msg("Open the file"))),
            );

    // Only the server's answer says there is no such run; a dropped connection says why.
    const lookupFailed = Option.getOrNull(
      Option.map(
        Option.filter(
          AsyncResult.error(h.queries.unlisted),
          (failure) => !isWorkflowRequestError(failure.cause),
        ),
        WorkflowsApi.workflowsErrorText,
      ),
    );
    const notHereBack = (label: string) =>
      Button(h, {
        variant: "link",
        size: "micro",
        padding: "text",
        textSize: "sm",
        onPress: WorkflowsMessage.PressedNotHereBack(),
      })
        .class("text-foreground")
        .children(label);
    const notHere = Empty(h, {
      icon: Icons.workflow(h, 16),
      title: m(msg("This run is not here")),
      description:
        lookupFailed === null
          ? [
              m(msg("This environment has no run with that link.")),
              " ",
              notHereBack(m(msg("Back to the runs"))),
            ]
          : [lookupFailed, " ", notHereBack(m(msg("Back to the list")))],
    });

    const inbox = r.inbox;
    const runsInDetail = inbox?.runShown === true;
    const viewerDetail = inbox === null ? null : detailOf(h.queries.detail, inbox.detailRunId);
    const viewerRowDetail =
      inbox === null ? null : detailOf(h.queries.rowDetail, inbox.selected?.runId ?? null);
    const shownReference =
      inbox === null ? null : shownReferenceOf(r, viewerDetail, viewerRowDetail);
    const runProblem =
      inbox?.namedMissing === true
        ? (lookupFailed ?? m(msg("This run is not here")))
        : model.selectedRunId === null
          ? m(msg("This link does not say which run this is from."))
          : null;
    const referencesError = Option.getOrNull(
      Option.map(
        Option.orElse(AsyncResult.error(h.queries.detail), () =>
          AsyncResult.error(h.queries.rowDetail),
        ),
        WorkflowsApi.workflowsErrorText,
      ),
    );
    const referencesLoaded =
      viewerDetail !== null &&
      (inbox?.selected?.runId === inbox?.detailRunId || viewerRowDetail !== null);
    // Why the linked item cannot show, once that is known; null while it loads or when it shows.
    const viewerProblem =
      shownReference !== null
        ? null
        : (runProblem ??
          referencesError ??
          (referencesLoaded ? m(msg("This run no longer lists it.")) : null));
    const linkedPage =
      shownReference === null ? null : workflowReferencePage(h.props.environmentId, shownReference);
    const iconButton = (icon: Parameters<typeof LucideIcon>[1]) =>
      LucideIcon(h, icon, { size: 14 }).attr("class", "pointer-events-none size-3.5");
    /**
     * apps/web's LinkedViewer: the one linked item in its page's own panel, over the question or
     * run it belongs to, with the way back above it.
     */
    const viewer =
      shownTab === null
        ? null
        : h.div
            .key("viewer")
            .class("absolute inset-0 isolate z-20 flex flex-col bg-background")
            // Only the reading region itself reaches here; its header and content say their own.
            .on("focusin", () => focusedIn("viewer", "viewer"))
            .children(
              h.div
                .class("flex h-9 shrink-0 items-center gap-1 border-b px-2")
                .on("focusin", () => focusedIn("viewer-control", "viewer"))
                .children(
                  Button(h, {
                    size: "compact",
                    variant: "ghost",
                    onPress: WorkflowsMessage.PressedCloseLinked(),
                  }).children(
                    Icons.arrowLeft(h, 14),
                    runsInDetail ? m(msg("Back to run")) : m(msg("Back to question")),
                    Kbd(h).children("Esc"),
                  ),
                  h.span.class("flex-1"),
                  linkedPage === null
                    ? null
                    : Button(h, {
                        size: "icon-xs",
                        variant: "ghost",
                        onPress: WorkflowsMessage.PressedOpenLinkedPage(),
                      })
                        .attr("aria-label", m(msg("Open on its own page")))
                        .children(iconButton(Maximize2)),
                  shownReference?.url == null
                    ? null
                    : LinkButton(h, {
                        href: shownReference.url,
                        variant: "ghost",
                        size: "icon-xs",
                        external: true,
                      })
                        .attr("aria-label", m(msg("Open on the web")))
                        .children(iconButton(ExternalLink)),
                ),
              h.div
                .ref(ViewerRegionRef)
                .attr("role", "region")
                .attr("tabindex", "-1")
                .attr("aria-label", m(msg("Linked item")))
                .class("flex min-h-0 flex-1 flex-col overflow-y-auto outline-none")
                .on("keydown", layerKeys("viewer"), { preventDefault: true })
                .children(
                  h.div
                    .class("contents")
                    .on("focusin", () => focusedIn("viewer-control", "viewer"))
                    .children(
                      WorkflowLinkedItem(h, {
                        props: {
                          environmentId: h.props.environmentId,
                          environmentLabel:
                            (h.props.environments ?? []).find(
                              (environment) => environment.environmentId === h.props.environmentId,
                            )?.label ?? m(msg("this environment")),
                          tab: shownTab,
                          reference: shownReference,
                          problem: viewerProblem,
                          runProblem,
                          theme,
                          ...(h.props.poppedOutThreads === undefined
                            ? {}
                            : { poppedOutThreads: h.props.poppedOutThreads }),
                        },
                        onEmit: (event) => {
                          switch (event._tag) {
                            case "RequestedPoppedOutThread":
                              return WorkflowsMessage.PressedPoppedOutThread(event);
                            case "RequestedSideChatOf":
                              return WorkflowsMessage.RequestedSideChatOf(event);
                            default:
                              return WorkflowsMessage.RequestedOpenThreadPane({
                                thread: event.thread,
                              });
                          }
                        },
                      }),
                    ),
                ),
            );

    if (snapshot !== null && snapshot.runs.length === 0 && snapshot.workflows.length === 0) {
      // A link to an item or a run still shows, saying why it cannot, rather than vanishing.
      if (viewer !== null) {
        return frame(h.div.class("relative flex min-h-0 min-w-0 flex-1 flex-col").children(viewer));
      }
      if (inbox?.namedMissing === true) return frame(notHere);
      return frame(
        h.div.class("flex min-h-0 min-w-0 flex-1 flex-col").children(
          problemAlert,
          Empty(h, {
            icon: Icons.workflow(h, 16),
            title: m(msg("No workflow runs yet")),
            description: interleave(
              m(
                msg`A workflow ties agents, code, schedules and questions to you into one run that survives restarts. Write one under ${{ definitions: part("definitions") }}, or ask an agent to. ${{ guide: part("guide") }}`,
              ),
              {
                definitions: PlainButton(h, {
                  onPress: WorkflowsMessage.PressedOpenDefinitions(),
                })
                  .key("definitions")
                  .class("underline underline-offset-2 hover:text-foreground")
                  .children(definitionsLabel),
                guide: h.a
                  .key("guide")
                  .attr("href", WORKFLOWS_GUIDE_URL)
                  .attr("target", "_blank")
                  .attr("rel", "noreferrer")
                  .class("underline underline-offset-2 hover:text-foreground")
                  .children(m(msg("Read the guide"))),
              },
            ),
          }),
        ),
      );
    }

    const allRuns = !model.queue;
    const kindLabels = new Map(
      (snapshot?.workflows ?? []).flatMap((workflow) =>
        (workflow.asks ?? []).map(({ kind, label }) => [kind, label] as const),
      ),
    );
    const kindLabel = (kind: string) =>
      kindLabels.get(kind) ?? m(msg({ context: "workflow questions that have no kind" })`Other`);
    const detail = inbox === null ? null : detailOf(h.queries.detail, inbox.detailRunId);
    const rowDetail =
      inbox === null ? null : detailOf(h.queries.rowDetail, inbox.selected?.runId ?? null);
    const links = inbox === null ? null : linksOf(inbox, detail, rowDetail);
    const selected = inbox?.selected ?? null;
    const ask = inbox?.ask ?? null;
    const listHidden =
      model.reading && (selected !== null || inbox?.namedMissing === true || shownTab !== null);

    const filterBar = h.div
      .class("flex shrink-0 flex-wrap items-center gap-1.5 border-b px-2 py-1.5")
      .children(
        h.div.class("relative min-w-36 flex-1").children(
          Input(h, {
            value: model.filterText,
            size: "sm",
            onUpdate: (text) => WorkflowsMessage.UpdatedFilter({ text }),
          })
            .ref(FilterRef)
            .on("focusin", () => focusedIn("field"))
            .attr("type", "search")
            .attr("placeholder", m(msg("Filter")))
            .attr("aria-label", allRuns ? m(msg("Filter runs")) : m(msg("Filter questions")))
            .on(
              "keydown",
              ({ key }) =>
                key === "Enter" || key === "ArrowDown" || key === "Escape"
                  ? WorkflowsMessage.PressedFilterKey({ key })
                  : undefined,
              { preventDefault: true },
            ),
          model.filterText === ""
            ? Kbd(h).class("absolute top-1/2 right-1.5 -translate-y-1/2").children("/")
            : null,
        ),
        // The pickers take letters for their own type-ahead.
        h.span
          .class("contents")
          .on("focusin", () => focusedIn("widget"))
          .children(
            allRuns
              ? (inbox?.workflowNames.length ?? 0) > 1
                ? WorkflowFilterSelect(h, {
                    key: "workflow",
                    props: {
                      label: m(msg({ context: "picker that filters runs by workflow" })`Workflow`),
                      value: model.workflow,
                      choices: [
                        { value: EVERY_WORKFLOW, label: m(msg("All workflows")) },
                        ...(inbox?.workflowNames ?? []).map((candidate) => ({
                          value: candidate.name,
                          label: candidate.name,
                          chip: candidate.name,
                        })),
                      ],
                    },
                    onEmit: (event) => WorkflowsMessage.SelectedWorkflow({ workflow: event.value }),
                  })
                : null
              : [
                  WorkflowFilterSelect(h, {
                    key: "kind",
                    props: {
                      label: m(msg("Kind of question")),
                      value: model.filterKind ?? EVERY_KIND,
                      choices: [
                        { value: EVERY_KIND, label: m(msg("All kinds")) },
                        ...[...(inbox?.kindCounts ?? [])].map(([kind, count]) => ({
                          value: kind,
                          label: kindLabel(kind),
                          count,
                        })),
                      ],
                    },
                    onEmit: (event) => WorkflowsMessage.SelectedKind({ kind: event.value }),
                  }),
                  WorkflowFilterSelect(h, {
                    key: "sort",
                    props: {
                      label: m(msg("Order")),
                      value: model.sort,
                      choices: [
                        { value: "oldest", label: m(msg("Oldest first")) },
                        { value: "newest", label: m(msg("Newest first")) },
                      ],
                    },
                    onEmit: (event) =>
                      WorkflowsMessage.SelectedSort({
                        sort: event.value === "newest" ? "newest" : "oldest",
                      }),
                  }),
                ],
          ),
      );

    const RowAge = (value: string | null) =>
      h.span
        .attr("data-row-age", "")
        .class(
          "w-16 shrink-0 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums",
        )
        .children(value === null ? null : since(value));

    /**
     * One row, the same in either scope: what it is, its title, its run's progress, where it
     * stands and since when. A row with a question open says the question's kind.
     */
    const RowItem = (
      row: WorkflowInboxRow,
      index: number,
      virtualList: VirtualList.VirtualListParts,
    ) => {
      const node = inbox?.nodeById.get(row.runId) ?? null;
      const askKey = row.ask?.key ?? "";
      const current = row.key === inbox?.current?.key;
      const asks = inbox?.askOpen(row.ask) === true;
      const answered =
        model.answered[askKey]?.choice ??
        (row.key === inbox?.closedElsewhere?.key ? m(msg("Closed elsewhere")) : null);
      const pending = model.pending[askKey]?.choice ?? null;
      const failed = model.errors[askKey] !== undefined;
      const phase = node === null ? null : workflowRunPhase(node, nowMs, m);
      return VirtualList.Item(h, virtualList, { index, key: row.key })
        .attr("id", rowId(row.key))
        .attr("role", "option")
        .attr("aria-selected", current ? "true" : "false")
        .class(
          "group flex h-8 cursor-pointer items-center gap-2 border-l-2 pr-3 pl-2.5 text-sm",
          current
            ? "border-l-primary bg-accent group-focus-visible/list:ring-1 group-focus-visible/list:ring-ring group-focus-visible/list:ring-inset forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : "border-l-transparent hover:bg-accent/50",
          answered !== null ? "text-muted-foreground" : "",
        )
        .on("click", WorkflowsMessage.PickedRow({ key: row.key }))
        .children(
          answered !== null
            ? h.span.class("shrink-0 text-success").children(Icons.check(h, 14))
            : pending !== null
              ? Spinner(h, { size: 14 })
              : h.span
                  .class("shrink-0 text-muted-foreground")
                  .children(
                    row.item === "pr"
                      ? Icons.gitPullRequest(h, 14)
                      : row.item === "issue"
                        ? Icons.circleDot(h, 14)
                        : Icons.workflow(h, 14),
                  ),
          h.span
            .attr("dir", "auto")
            .class("min-w-0 flex-1 truncate", answered !== null ? "line-through" : "")
            .children(row.run?.title ?? row.ask?.view.title ?? row.runId),
          node === null ? null : WorkflowRunTrack(h, node, m),
          answered !== null || pending !== null || asks || phase === null
            ? [
                h.span
                  .attr("dir", "auto")
                  .class(
                    "w-28 shrink-0 truncate text-xs",
                    failed
                      ? "text-destructive-foreground"
                      : asks && pending === null
                        ? "text-warning-foreground"
                        : "text-muted-foreground",
                  )
                  .children(answered ?? pending ?? kindLabel(row.ask?.kind ?? "")),
                RowAge(row.ask?.question.askedAt ?? row.run?.updatedAt ?? null),
              ]
            : [
                h.span
                  .class("w-28 shrink-0 truncate text-xs", WORKFLOW_TONE_TEXT[phase.tone])
                  .children(phase.text),
                RowAge(phase.since),
              ],
        );
    };

    const currentIndex =
      inbox?.current == null ? -1 : inbox.queue.findIndex((row) => row.key === inbox.current?.key);
    const listBody =
      inbox === null
        ? h.div
            .attr("role", "status")
            .attr("aria-label", m(msg("Loading workflow runs")))
            .class("flex-1 py-1")
            .children(
              SKELETON_ROWS.map((index) =>
                h.div
                  .key(String(index))
                  .class("flex h-8 items-center gap-2 px-3")
                  .children(
                    h.span.class("size-3.5 rounded-full bg-muted"),
                    h.span
                      .class("h-2.5 rounded bg-muted")
                      .style({ width: `${40 + ((index * 17) % 45)}%` }),
                  ),
              ),
            )
        : inbox.queue.length === 0
          ? h.p
              .class("flex-1 px-3 py-8 text-center text-xs text-muted-foreground")
              .children(
                allRuns
                  ? inbox.section?.neverRan
                    ? m(msg("Has not run yet."))
                    : m(msg("No run matches the filter."))
                  : inbox.open.length === 0
                    ? m(msg("Nothing waits on you."))
                    : m(msg("No question matches the filter.")),
              )
          : VirtualList.Root(h, {
              key: "rows",
              props: {
                keys: inbox.queue.map((row) => row.key),
                // Measured, not fixed: the row is 2rem, which the interface font size scales.
                itemSize: 32,
                initialCount: 24,
                overscan: 8,
                scrollContainer: "nearest",
                // Kept mounted while scrolled past, so `aria-activedescendant` names a row.
                ...(currentIndex >= 0 ? { sticky: [currentIndex] } : {}),
                // Only as the pick changes: an update that reorders the list must not pull it back
                // while it is browsed.
                ...(inbox.current === null
                  ? {}
                  : {
                      scrollTo: {
                        target: VirtualList.ScrollTarget.Key({ key: inbox.current.key }),
                        align: "nearest" as const,
                        id: inbox.current.key,
                      },
                    }),
              },
              view: (virtualList) =>
                h.div
                  .ref(ListRef)
                  .on("focusin", () => focusedIn("list"))
                  .attr("role", "listbox")
                  .attr("tabindex", "0")
                  .attr("aria-label", allRuns ? m(msg("Runs")) : m(msg("Questions")))
                  .attr(
                    "aria-activedescendant",
                    inbox.current === null || !virtualList.items.includes(currentIndex)
                      ? undefined
                      : rowId(inbox.current.key),
                  )
                  .class(
                    "group/list min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain py-1 outline-none",
                  )
                  .on(
                    "keydown",
                    ({ key, editable, meta, ctrl, alt }) =>
                      editable || meta || ctrl || alt
                        ? undefined
                        : key === "ArrowDown" ||
                            key === "ArrowUp" ||
                            key === "Enter" ||
                            key === "r" ||
                            /^[1-9]$/.test(key)
                          ? WorkflowsMessage.PressedListKey({ key })
                          : undefined,
                    { preventDefault: true },
                  )
                  .children(
                    VirtualList.List(h, virtualList)
                      .attr("role", "none")
                      .children(
                        virtualList.items.flatMap((index) => {
                          const row = inbox.queue[index];
                          return row === undefined ? [] : [RowItem(row, index, virtualList)];
                        }),
                      ),
                  ),
            });

    const answeredCount = Object.keys(model.answered).length;
    const list = h.section
      .attr("aria-label", allRuns ? m(msg("Workflow runs")) : m(msg("Questions waiting on you")))
      // An attribute, not a class, as apps/web's: focus can't move into the list while it is hidden.
      .attr("hidden", model.narrow && listHidden ? "" : undefined)
      .class("flex min-h-0 w-full flex-col border-r md:w-[42%] md:max-w-[620px] md:min-w-[340px]")
      .children(
        filterBar,
        h.div.class("flex min-h-0 flex-1 flex-col").children(listBody),
        h.footer
          .class(
            "flex shrink-0 items-center gap-3 border-t px-3 py-1.5 text-xs text-muted-foreground",
          )
          .children(
            h.span
              .class("min-w-0 flex-1 truncate tabular-nums")
              .children(
                inbox === null
                  ? null
                  : allRuns
                    ? `${m(msg`${plural({ count: inbox.queue.length }, { one: gtPart`${{ count: inbox.queue.length }} run`, other: gtPart`${{ count: inbox.queue.length }} runs` })}`)} · ${m(msg`${{ count: inbox.waiting }} waiting on you`)}`
                    : m(msg`${{ count: inbox.shownWaiting }} waiting`),
                answeredCount === 0 ? null : ` · ${m(msg`${{ count: answeredCount }} answered`)}`,
              ),
            allRuns && (inbox?.skipped ?? 0) > 0
              ? Button(h, {
                  variant: "ghost",
                  size: "xs",
                  onPress: WorkflowsMessage.ToggledSkipped(),
                }).children(
                  model.showSkipped
                    ? m(msg("Hide skipped"))
                    : m(msg`Show ${{ count: inbox?.skipped ?? 0 }} skipped`),
                )
              : null,
          ),
      );

    const runFeed = (node: WorkflowRunNode, decides: boolean) =>
      WorkflowRunFeed(h, {
        key: node.run.runId,
        props: {
          environmentId: h.props.environmentId,
          runId: node.run.runId,
          theme,
          shownTab,
          embedded: true,
          decides,
          focusOpener:
            model.focusPending !== null &&
            typeof model.focusPending !== "string" &&
            "feed" in model.focusPending &&
            focusReady(r)
              ? model.focusPending.feed
              : null,
        },
        onEmit: (event) => {
          switch (event._tag) {
            case "RequestedSelectRun":
              return event.runId === null
                ? undefined
                : WorkflowsMessage.RequestedOpenRunFeed({ runId: event.runId });
            case "RequestedOpenThread":
              return WorkflowsMessage.RequestedOpenThreadFeed({
                runId: node.run.runId,
                threadId: event.threadId,
                environmentId: event.environmentId,
                opener: event.opener,
              });
            case "RequestedOpenReference":
              return WorkflowsMessage.RequestedOpenReferenceFeed({
                runId: node.run.runId,
                kind: event.kind,
                key: event.key,
                opener: event.opener,
              });
            case "RequestedDecide":
              return WorkflowsMessage.PressedCloseRun();
            case "FocusedOpener":
              return WorkflowsMessage.FocusedFeedOpener({ found: event.found });
          }
        },
      });
    const loadingRun = h.p
      .attr("role", "status")
      .class("p-4 text-xs text-muted-foreground")
      .children(m(msg("Loading the run…")));
    /** The picked row's run, as its detail or in place of its question. */
    const RunLayer = <R>(children: View.Input<WorkflowsMessage, R>) =>
      h.div
        .key("run-layer")
        .attr("inert", shownTab === null ? undefined : "")
        .class("absolute inset-0 isolate z-10 flex flex-col bg-background")
        .on("focusin", () => focusedIn("viewer", "run"))
        .children(
          h.div
            .ref(RunRegionRef)
            .attr("role", "region")
            .attr("tabindex", "-1")
            .attr("aria-label", m(msg("The run")))
            .on("keydown", layerKeys("run"), { preventDefault: true })
            .class("@container/feed min-h-0 flex-1 overflow-y-auto outline-none")
            .children(
              h.div
                .class("contents")
                .on("focusin", () => focusedIn("viewer-control", "run"))
                .children(children),
            ),
        );

    const asked = (iso: string) => m(msg`asked ${{ time: since(iso) }}`);

    /** What a question adds above its run: the way back to the decision, and the question. */
    const RunContext = (current: WorkflowInboxAsk, runTitle: string) => {
      const asks = current.view.title.trim() === runTitle.trim() ? null : current.view.title;
      return h.div.class("space-y-0.5 px-5 pt-4").children(
        h.div.class("-ms-2.5 flex items-center gap-1").children(
          Button(h, {
            size: "compact",
            variant: "ghost",
            onPress: WorkflowsMessage.PressedCloseRun(),
          }).children(Icons.arrowLeft(h, 14), m(msg("Back to decision")), Kbd(h).children("Esc")),
        ),
        h.p
          .class("flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground")
          .children(
            h.span.class("font-medium text-warning-foreground").children(kindLabel(current.kind)),
            asks === null
              ? null
              : h.span
                  .attr("dir", "auto")
                  .class("min-w-0 truncate text-foreground/80")
                  .children(asks),
            h.span.attr("aria-hidden", "true").children("·"),
            h.span.children(asked(current.question.askedAt)),
          ),
      );
    };

    const backToList = Button(h, {
      size: "compact",
      variant: "ghost",
      onPress: WorkflowsMessage.PressedBackToList(),
    })
      .class("-ms-2.5 mb-2 md:hidden")
      .children(Icons.arrowLeft(h, 14), m(msg("Back to the list")));

    /** What the run did before it asked, one line per step: enough to decide without opening it. */
    const Evidence = (all: ReadonlyArray<WorkflowStep>) => {
      const steps = all.filter((step) => step.kind !== "ask");
      return steps.length === 0
        ? null
        : h.section.class("mt-4 border-t pt-3").children(
            h.h4
              .class("text-xs font-medium text-muted-foreground")
              .children(m(msg("What the run did"))),
            h.ul.class("mt-1.5 space-y-1 text-xs").children(
              steps.map((step) =>
                h.li
                  .key(step.name)
                  .class("flex min-w-0 gap-2")
                  .children(
                    h.span
                      .attr("dir", "auto")
                      .class(
                        "w-24 shrink-0 truncate font-medium",
                        step.status === "failed" ? "text-destructive-foreground" : "",
                      )
                      .children(step.name),
                    h.span
                      .attr("dir", "auto")
                      .class("min-w-0 flex-1 truncate text-muted-foreground")
                      .children(
                        (step.said ??
                          workflowResultLines(step.result)
                            .map((line) =>
                              line.label === null ? line.value : `${line.label}: ${line.value}`,
                            )
                            .join(", ")) ||
                          step.status,
                      ),
                  ),
              ),
            ),
          );
    };

    const Preview = (row: WorkflowInboxRow, current: WorkflowInboxAsk) => {
      const { view } = current;
      const answered = model.answered[current.key]?.choice ?? null;
      const closedElsewhere = inbox?.openKeys.has(current.key) !== true && answered === null;
      const pending = model.pending[current.key]?.choice ?? null;
      const error = model.errors[current.key] ?? null;
      const armed = model.armed?.key === current.key ? model.armed.choice : null;
      const reason = model.reasons[current.key] ?? "";
      const armedChoice = view.choices.find((choice) => choice.value === armed) ?? null;
      const needsReason = armedChoice?.requireReason === true && reason.trim() === "";
      const locked = answered !== null || closedElsewhere || pending !== null;
      const runOpen = inbox?.runLayer === true;
      const linked = links ?? { inApp: [], external: [] };
      const runNode = inbox?.runNode;
      return h.div.class("flex min-h-0 flex-1 flex-col").children(
        // The run's own header stands in for this one while the run shows.
        h.header
          .attr("hidden", runOpen ? "" : undefined)
          .class("flex shrink-0 items-start gap-2 border-b px-4 py-2.5")
          .children(
            Button(h, {
              size: "icon-sm",
              variant: "ghost",
              onPress: WorkflowsMessage.PressedBackToList(),
            })
              .attr("aria-label", m(msg("Back to the list")))
              .class("md:hidden")
              .children(Icons.arrowLeft(h, 14)),
            h.div.class("min-w-0 flex-1").children(
              h.h2
                .class("text-sm leading-5 font-semibold break-words")
                .children(row.run?.title ?? view.title),
              h.p
                .class("mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground")
                .children(
                  h.span.class("font-medium text-foreground/80").children(kindLabel(current.kind)),
                  h.span.children(row.run?.workflow ?? ""),
                  h.span.children(asked(current.question.askedAt)),
                ),
              linked.inApp.length === 0 && linked.external.length === 0
                ? null
                : h.div
                    .attr("role", "group")
                    .attr("aria-label", m(msg("Linked items")))
                    .class("mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5")
                    .children(
                      linked.inApp.map((reference, index) =>
                        // The item on screen is not offered again.
                        h.span
                          .key(`${reference.kind}:${reference.key}`)
                          .attr("hidden", showsReference(shownTab, reference) ? "" : undefined)
                          .class("flex items-center gap-1")
                          .children(
                            WorkflowReferenceChip(h, {
                              reference,
                              open: showsReference(shownTab, reference),
                              onOpen: WorkflowsMessage.PressedOpenLink({
                                kind: reference.kind,
                                key: reference.key,
                              }),
                            }).ref(ChipRef.at(`${reference.kind}:${reference.key}`)),
                            index === 0 ? Kbd(h).children("L") : null,
                          ),
                      ),
                      // Kinds the app has no view for open on the web, and say so with their icon.
                      linked.external.map((link) =>
                        h.a
                          .key(link.url)
                          .attr("href", link.url)
                          .attr("target", "_blank")
                          .attr("rel", "noreferrer")
                          .class(
                            "inline-flex items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                          )
                          .children(link.label, Icons.externalLink(h, 12)),
                      ),
                    ),
            ),
            h.div.class("flex shrink-0 items-center gap-1.5").children(
              Button(h, {
                size: "compact",
                variant: "ghost",
                onPress: WorkflowsMessage.PressedOpenRun(),
              })
                .ref(OpenRunRef)
                .attr("aria-pressed", runOpen ? "true" : "false")
                .children(
                  LucideIcon(h, PanelsTopLeft, { size: 14 }),
                  m(msg("Open run")),
                  Kbd(h).children("O"),
                ),
            ),
          ),
        // The linked item covers the question rather than replacing it, so the question keeps
        // its scroll and nothing around it moves when the item opens or closes.
        h.div.class("relative flex min-h-0 flex-1 flex-col").children(
          h.div
            .attr("inert", viewer !== null || runOpen ? "" : undefined)
            .class("min-h-0 flex-1 overflow-y-auto")
            .children(
              h.div.class("max-w-[72ch] px-4 py-3").children(
                h.h3.class("text-sm font-medium").children(view.title),
                view.body
                  ? h.div
                      .key(`body:${current.key}`)
                      .class("t3-words-markdown mt-1.5 text-sm")
                      .onMount(MountWordsMarkdown({ markdown: view.body, theme }))
                      .children(view.body)
                  : null,
                Evidence(detail?.steps ?? []),
              ),
            ),
          runOpen
            ? RunLayer([
                RunContext(current, runNode?.run.title ?? row.run?.title ?? view.title),
                runNode === undefined ? loadingRun : runFeed(runNode, true),
              ])
            : null,
          viewer,
        ),
        h.div.class("shrink-0 border-t bg-card px-4 py-3").children(
          closedElsewhere
            ? h.p
                .class("text-sm text-muted-foreground")
                .children(
                  m(
                    msg(
                      "This question was closed somewhere else, so nothing here can answer it. Press J for the next one.",
                    ),
                  ),
                )
            : answered !== null
              ? h.p
                  .class("flex items-center gap-2 text-sm")
                  .children(
                    h.span.class("text-success").children(Icons.check(h, 16)),
                    m(msg`Answered ${{ choice: answered }}. The run goes on without you.`),
                  )
              : [
                  h.div
                    .class("grid gap-2 sm:grid-cols-[repeat(auto-fit,minmax(11rem,1fr))]")
                    .children(
                      view.choices.map((choice, index) =>
                        PlainButton(h, {
                          onPress: WorkflowsMessage.PressedChoice({ choice: choice.value }),
                          props: { disabled: locked },
                        })
                          .key(choice.value)
                          .attr("aria-pressed", choice.value === armed ? "true" : "false")
                          .class(
                            "flex cursor-pointer flex-col items-start gap-0.5 rounded-lg border px-2.5 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none disabled:cursor-default disabled:opacity-60",
                            choice.value === armed
                              ? "border-primary bg-primary/8 ring-1 ring-primary"
                              : "hover:border-foreground/25 hover:bg-accent/50",
                          )
                          .children(
                            h.span
                              .class("flex w-full items-center gap-2 text-sm font-medium")
                              .children(
                                Kbd(h, { variant: "outline" }).children(String(index + 1)),
                                h.span
                                  .attr("dir", "auto")
                                  .class("min-w-0 flex-1 truncate")
                                  .children(choice.value),
                                choice.value === pending ? Spinner(h, { size: 14 }) : null,
                              ),
                            choice.description === null
                              ? null
                              : h.span
                                  .attr("dir", "auto")
                                  .class("line-clamp-2 text-xs text-muted-foreground")
                                  .children(choice.description),
                          ),
                      ),
                    ),
                  Textarea(h, { size: "sm" })
                    .ref(ReasonRef)
                    .on("focusin", () => WorkflowsMessage.FocusedReason())
                    .on("focusout", () => WorkflowsMessage.BlurredReason())
                    .attr("rows", "2")
                    .class("mt-2")
                    .value(reason)
                    .disabled(locked)
                    .attr("aria-label", m(msg`Reason for ${{ title: view.title }}`))
                    .attr("dir", textDirection(reason) ?? "auto")
                    .attr("placeholder", m(msg("Reason (r). Goes with whichever answer you pick.")))
                    .on("input", ({ value }) =>
                      WorkflowsMessage.UpdatedReason({ key: current.key, value }),
                    )
                    .on(
                      "keydown",
                      (press) =>
                        press.key === "Escape" || isCommentSendKey(press)
                          ? WorkflowsMessage.PressedReasonKey({ key: press.key })
                          : undefined,
                      { preventDefault: true },
                    ),
                  h.div
                    .attr("aria-live", "polite")
                    .class("mt-2 flex min-h-5 items-center gap-2 text-xs")
                    .children(
                      pending !== null
                        ? h.span
                            .class("text-muted-foreground")
                            .children(m(msg`Sending ${{ choice: pending }}…`))
                        : error !== null
                          ? h.span
                              .class("text-destructive-foreground")
                              .children(
                                m(msg`Not answered: ${{ error }}. Nothing changed; try again.`),
                              )
                          : armedChoice !== null
                            ? [
                                h.span.children(
                                  needsReason
                                    ? m(
                                        msg`${{ choice: armedChoice.value }} needs a reason. Write it, then press`,
                                      )
                                    : m(msg`Answer ${{ choice: armedChoice.value }}? Press`),
                                ),
                                Kbd(h).children(
                                  !needsReason && !(model.reasonFocused && !locked)
                                    ? "Enter"
                                    : isMacPlatform(currentPlatform())
                                      ? "⌘ Enter"
                                      : "Ctrl Enter",
                                ),
                                Button(h, {
                                  size: "xs",
                                  variant: "ghost",
                                  onPress: WorkflowsMessage.PressedCancelArmed(),
                                }).children(m(msg("Cancel")), Kbd(h).children("Esc")),
                              ]
                            : h.span
                                .class("text-muted-foreground")
                                .children(
                                  KEY_AREAS.has(model.focusArea)
                                    ? m(
                                        msg(
                                          "Pick with a number, then confirm with Enter, or click a choice.",
                                        ),
                                      )
                                    : m(
                                        msg("Click a choice, or press Esc and pick with a number."),
                                      ),
                                ),
                    ),
                ],
        ),
      );
    };

    const QueueClear = () => {
      const hiddenWaiting = inbox?.hiddenWaiting ?? 0;
      return h.div
        .class("flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center")
        .children(
          h.span.class("text-success").children(Icons.check(h, 24)),
          h.p
            .class("text-sm font-medium")
            .children(
              answeredCount === 0 ? m(msg("Nothing here waits on you.")) : m(msg("Queue clear.")),
            ),
          h.p.class("text-xs text-muted-foreground").children(
            answeredCount === 0
              ? null
              : m(msg`${{ count: answeredCount }} answered in this session. `),
            hiddenWaiting > 0
              ? m(
                  msg`${plural(
                    { count: hiddenWaiting },
                    {
                      one: gtPart`${{ count: hiddenWaiting }} more waits outside this filter.`,
                      other: gtPart`${{ count: hiddenWaiting }} more wait outside this filter.`,
                    },
                  )}`,
                )
              : null,
          ),
          hiddenWaiting > 0
            ? Button(h, {
                size: "sm",
                variant: "outline",
                onPress: WorkflowsMessage.PressedShowAllQuestions(),
              }).children(m(msg("Show all")))
            : null,
        );
    };

    const detailBody =
      inbox === null
        ? h.div.class("flex-1")
        : viewer !== null && (inbox.namedMissing || selected === null)
          ? h.div.class("relative flex min-h-0 flex-1 flex-col").children(viewer)
          : inbox.namedMissing
            ? notHere
            : selected === null
              ? allRuns
                ? h.div.class("flex-1")
                : QueueClear()
              : ask === null
                ? h.div
                    .class("relative flex min-h-0 flex-1 flex-col")
                    .children(
                      RunLayer(
                        inbox.runNode === undefined
                          ? loadingRun
                          : [
                              h.div.class("px-5 pt-4 md:hidden").children(backToList),
                              runFeed(inbox.runNode, false),
                            ],
                      ),
                      viewer,
                    )
                : Preview(selected, ask);

    const detailSection = h.section
      .attr("aria-label", allRuns ? m(msg("The picked run")) : m(msg("The picked question")))
      .class("min-h-0 min-w-0 flex-1 flex-col", listHidden ? "flex" : "flex max-md:hidden")
      .children(detailBody);

    const Hint = (keys: ReadonlyArray<string>, label: string) =>
      h.span
        .key(keys.join(" "))
        .class("flex items-center gap-1")
        .children(
          keys.map((key) => Kbd(h).key(key).children(key)),
          label,
        );
    const deciding = inbox?.deciding === true;
    // apps/web's ShortcutLegend: the keys that work where focus is now, and only those.
    const area = model.focusArea;
    const backHint =
      model.focusLayer === "viewer" && inbox?.runShown === true
        ? m(msg("back to the run"))
        : inbox?.runLayer === true
          ? m(msg("back to the decision"))
          : m(msg("back to the list"));
    const move = Hint(["J", "K"], m(msg("move")));
    const legendHints = () => {
      switch (area) {
        case "viewer":
          return [
            Hint(["↑", "↓"], m(msg("scroll"))),
            Hint(["Tab"], m(msg("its controls"))),
            move,
            Hint(["Esc"], backHint),
          ];
        case "viewer-control":
          return [
            move,
            Hint(["Tab", "⇧ Tab"], m(msg("move between controls"))),
            Hint(["Esc"], backHint),
          ];
        case "field":
        case "widget":
          return [Hint(["Esc"], m(msg("back to the list")))];
        case "outside":
          return [];
        case "page":
          return [move];
        case "control":
          return [
            move,
            Hint(["Enter"], m(msg("press"))),
            Hint(["Esc"], m(msg("back to the list"))),
          ];
        case "list":
          return [
            move,
            deciding ? Hint(["1–9"], m(msg("pick a choice"))) : null,
            deciding ? Hint(["Enter"], m(msg("confirm"))) : null,
            deciding ? Hint(["Esc"], m(msg("cancel"))) : null,
            (links?.inApp.length ?? 0) > 0 ? Hint(["L"], m(msg("open linked item"))) : null,
            deciding ? Hint(["R"], m(msg("reason"))) : null,
            Hint(["O"], deciding ? m(msg("open run")) : m(msg("read the run"))),
            Hint(["/"], m(msg("filter"))),
          ];
      }
    };
    const legend = h.footer
      .attr("aria-label", m(msg("Keyboard shortcuts")))
      .class(
        "hidden shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t px-3 py-1.5 text-xs text-muted-foreground md:flex",
      )
      .children(legendHints());

    return frame(
      h.div.class("flex min-h-0 min-w-0 flex-1 flex-col").children(
        problemAlert,
        error === null
          ? null
          : Alert(h, { variant: "error", size: "sm" }).class("mx-3 mt-3").children(error),
        h.div
          .class("flex min-h-0 min-w-0 flex-1")
          // Whatever beside the list has no region of its own is a control.
          .on("focusin", () => focusedIn("control"))
          .children(list, detailSection),
        legend,
      ),
    );
  },
});

/**
 * The runs, feeds and definitions below all read the chosen environment, as apps/web's page. The
 * queries name their environment in their args, so their Layers sit above the keyed provide and
 * use the root's services.
 */
export const WorkflowsView = Component.provide(
  WorkflowsViewBase.pipe(
    Component.provide(
      Layer.mergeAll(
        DecideWorkflowQuestion.layer,
        LoadFileTitleMenu.layer,
        CopyFile.layer,
        OpenFileInEditor.layer,
        ShowNativeMenu.layer,
      ),
    ),
  ),
  {
    key: (props) => props.environmentId,
    layer: EnvironmentServices.environmentLayer,
  },
).pipe(
  Component.provide(
    Layer.mergeAll(LiveWorkflowRuns.layer, GetWorkflowRun.layer, LiveServerConfig.layer),
  ),
);
