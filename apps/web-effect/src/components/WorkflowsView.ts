import { Component, Subscription, UiSchema, type View } from "effect/ui";
import { formatRelativeTimeLabel } from "../lib/time.ts";
import { Html, HtmlSubscription } from "effect/ui/html";
import {
  allWorkflowRunNodes,
  defaultWorkflowListTab,
  defaultWorkflowRunId,
  groupWorkflowRuns,
  listedWorkflowRuns,
  workflowQuestionKinds,
  workflowRunAskingKind,
  workflowRunAsksKind,
  workflowReferenceThreadId,
  workflowRunInvolves,
  workflowRunLists,
  workflowRunNow,
  workflowTriggerLine,
  type WorkflowListTab,
  type WorkflowQuestionKind,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import {
  EnvironmentId,
  ScopedThreadRef,
  WorkflowRunsSnapshot,
  type WorkflowRunSubject,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { FileCode2 } from "lucide";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M as Messages } from "gt-i18n";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { keybindingsOf, resolveHandledCommand } from "../lib/keybindings.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { storedJson } from "../lib/storage.ts";
import { GetWorkflowRun } from "../queries/GetWorkflowRun.ts";
import { LiveWorkflowRuns } from "../queries/LiveWorkflowRuns.ts";
import { AppRoute } from "../routes.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as WorkflowsApi from "../services/WorkflowsApi.ts";
import { Icons } from "./Icons.ts";
import { ResizeHandle } from "./panel/resize.ts";
import { PanelToggle } from "./pullRequest/listShared.ts";
import { WorkflowDefinitions } from "./workflows/WorkflowDefinitions.ts";
import { WorkflowPane } from "./workflows/WorkflowPane.ts";
import {
  activeWorkflowPaneTab,
  toggleWorkflowPaneTab,
  workflowPaneFromSearch,
  workflowPaneSearch,
  WorkflowPaneTabSchema,
  type WorkflowPaneState,
  type WorkflowPaneTab,
} from "./workflows/paneTabs.ts";
import { WorkflowRunFeed } from "./workflows/WorkflowRunFeed.ts";
import {
  interleave,
  part,
  WorkflowChip,
  WorkflowReferenceChip,
  WorkflowStateWord,
} from "./workflows/workflowUi.ts";
import {
  Alert,
  Breadcrumb,
  Button,
  Empty,
  LucideIcon,
  NativeSelect,
  PlainButton,
  TabStrip,
} from "../ui/index.ts";
import { SegmentedControl } from "../ui/ToggleGroup.ts";

const WORKFLOWS_GUIDE_URL = "https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md";
const EVERY_WORKFLOW = "";
// Never a kind: the questions of no kind are filtered by the empty kind.
const EVERY_KIND = "*";

const ListTab = Schema.Literals(["needs-you", "running", "all"]);
const TABS: ReadonlyArray<{ readonly value: WorkflowListTab; readonly label: Marked }> = [
  {
    value: "needs-you",
    label: msg({ context: "tab: workflow runs that wait on the user" })`Needs you`,
  },
  { value: "running", label: msg({ context: "tab: workflow runs under way" })`Running` },
  { value: "all", label: msg({ context: "tab: every workflow run" })`All` },
];
const runPanelWidthStore = storedJson(
  "t3code:workflow-run-panel-width",
  Schema.NullOr(Schema.Number),
);
const paneWidthStore = storedJson("t3code:workflow-pane-width", Schema.NullOr(Schema.Number));
const PANEL_MIN_WIDTH = 360;
const PANEL_MAX_WIDTH = 2400;

const NOTHING: Record<WorkflowListTab, string> = {
  "needs-you": msg("Nothing waits on you."),
  running: msg("Nothing is running."),
  all: msg("No runs yet."),
};

/**
 * What the address keeps of the page: the open run and what is open beside it (apps/web's `pane`
 * and `tab`, kept as written), or the definitions and the open file.
 */
export const WorkflowsSearch = Schema.Struct({
  run: Schema.optional(Schema.String),
  pane: Schema.optional(Schema.String),
  tab: Schema.optional(Schema.String),
  definitions: Schema.optional(Schema.Literal("true")),
  file: Schema.optional(Schema.String),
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
});
export type WorkflowsProps = typeof WorkflowsProps.Type;

export const WorkflowsModel = Schema.Struct({
  pickedTab: Schema.NullOr(ListTab),
  workflow: Schema.String,
  kind: Schema.String,
  showSkipped: Schema.Boolean,
  selectedRunId: Schema.NullOr(Schema.String),
  /** Showing the definition files instead of the runs; `file` is the one open in the editor. */
  editing: Schema.Boolean,
  file: Schema.NullOr(Schema.String),
  /** What is open beside the run, as the address writes it. */
  pane: Schema.NullOr(Schema.String),
  tab: Schema.NullOr(Schema.String),
  /** apps/web's right panel holding the run: closing it closes the run, and a run named opens it. */
  runPanelOpen: Schema.Boolean,
  /** The dragged widths of the run's panel and of the pane beside it; null is the default. */
  runPanelWidth: Schema.NullOr(Schema.Number),
  paneWidth: Schema.NullOr(Schema.Number),
  /** Whether the server has workflows on in Labs; null until it says. */
  enabled: Schema.NullOr(Schema.Boolean),
});
export type WorkflowsModel = typeof WorkflowsModel.Type;

export const WorkflowsMessage = UiSchema.TaggedEnum({
  ChangedWorkflowsEnabled: { enabled: Schema.Boolean },
  SelectedTab: { tab: ListTab },
  SelectedWorkflow: { workflow: Schema.String },
  SelectedKind: { kind: Schema.String },
  ToggledSkipped: {},
  SelectedRun: { runId: Schema.NullOr(Schema.String) },
  PressedOpenDefinitions: {},
  PressedBackToRuns: {},
  RequestedOpenFileDefinitions: { name: Schema.NullOr(Schema.String) },
  RequestedSelectRunFeed: { runId: Schema.NullOr(Schema.String) },
  RequestedOpenThreadFeed: { threadId: Schema.String, environmentId: Schema.NullOr(Schema.String) },
  RequestedOpenReferenceFeed: { kind: Schema.String, key: Schema.String },
  PressedSubject: { runId: Schema.String, kind: Schema.String, key: Schema.String },
  ChangedPane: { pane: Schema.Array(WorkflowPaneTabSchema), tab: Schema.optional(Schema.Number) },
  RequestedOpenThreadPane: { thread: ScopedThreadRef, via: Schema.NullOr(EnvironmentId) },
  RequestedOpenRoutePane: { route: AppRoute },
  SelectedEnvironment: { environmentId: EnvironmentId },
  ClosedRunPanel: {},
  ToggledRunPanel: {},
  PressedShortcut: { command: Schema.String },
  ResizedRunPanel: { width: Schema.Number },
  ResizedPane: { width: Schema.Number },
});
export type WorkflowsMessage = typeof WorkflowsMessage.Type;

export const WorkflowsEvents = UiSchema.TaggedEnum({
  /** `via` reads the thread through the run's environment, which links to the thread's. */
  RequestedOpenThread: { thread: ScopedThreadRef, via: Schema.NullOr(EnvironmentId) },
  /** An issue or pull request on its own page. */
  RequestedOpenRoute: { route: AppRoute },
  RequestedEnvironment: { environmentId: EnvironmentId },
  /** Asks for the address to name what is open now; "push" for a level Back should step out of. */
  RequestedSearch: { search: WorkflowsSearch, history: Schema.Literals(["push", "replace"]) },
});

interface Opened {
  readonly selectedRunId: string | null;
  readonly editing: boolean;
  readonly file: string | null;
  readonly pane: string | null;
  readonly tab: string | null;
}

/** What is open: from the address when the page has one, else from the Model. */
const opened = (model: WorkflowsModel, props: WorkflowsProps): WorkflowsModel => {
  const search = props.search;
  if (search === undefined) return model;
  return {
    ...model,
    selectedRunId: search.run ?? null,
    editing: search.definitions === "true" || search.file !== undefined,
    file: search.file ?? null,
    pane: search.pane ?? null,
    tab: search.tab ?? null,
  };
};

/** What is open beside the run, which belongs to the run: picking another one closes it. */
const paneOf = (model: Opened): WorkflowPaneState =>
  model.editing
    ? {}
    : workflowPaneFromSearch({ pane: model.pane ?? undefined, tab: model.tab ?? undefined });

const withPane = (state: WorkflowPaneState) => {
  const written = workflowPaneSearch(state);
  return { pane: written.pane ?? null, tab: written.tab ?? null };
};
const NO_PANE = { pane: null, tab: null } as const;

const searchOf = (next: Opened): WorkflowsSearch => ({
  ...(next.selectedRunId === null ? {} : { run: next.selectedRunId }),
  ...(next.pane === null ? {} : { pane: next.pane }),
  ...(next.tab === null ? {} : { tab: next.tab }),
  ...(next.editing ? { definitions: "true" as const } : {}),
  ...(next.file === null ? {} : { file: next.file }),
});
export type WorkflowsEvents = typeof WorkflowsEvents.Type;

/**
 * Opening something pins the run it is from, so the address keeps naming the run it belongs to.
 * A tab of another run's starts a pane of that run's own.
 */
const paneStep = (current: WorkflowsModel, runId: string, tab: WorkflowPaneTab) => {
  const next = {
    ...current,
    selectedRunId: runId,
    ...withPane(toggleWorkflowPaneTab(runId === current.selectedRunId ? paneOf(current) : {}, tab)),
  };
  return {
    patch: {
      selectedRunId: next.selectedRunId,
      pane: next.pane,
      tab: next.tab,
      runPanelOpen: true,
    },
    event: WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "replace" }),
  };
};

type Runs = AsyncResult.AsyncResult<WorkflowRunsSnapshot, WorkflowsApi.WorkflowsRequestError>;

/** The last runs the server pushed, kept through a failure that follows them. */
const snapshotOf = (runs: Runs): WorkflowRunsSnapshot | null =>
  Option.getOrNull(AsyncResult.value(runs));

/** The run the feed shows, which a control in it opens things beside. */
const shownRunId = (model: WorkflowsModel, snapshot: WorkflowRunsSnapshot | null): string | null =>
  snapshot === null ? null : (listState(model, snapshot).shown?.run.runId ?? null);

const runPanelShows = (model: WorkflowsModel) => model.selectedRunId !== null || model.runPanelOpen;

/** Opening the run's panel names the run it shows, so the address keeps it; closing closes the run. */
const runPanelStep = (
  current: WorkflowsModel,
  snapshot: WorkflowRunsSnapshot | null,
  open: boolean,
) => {
  const selectedRunId = open ? shownRunId(current, snapshot) : null;
  const next = { ...current, selectedRunId, ...NO_PANE };
  return {
    patch: { runPanelOpen: open, selectedRunId, ...NO_PANE },
    event: WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "replace" }),
  };
};

/** The step `rightPanel.toggle` and the header's toggle take, or null where the run has no panel. */
const runPanelToggle = (current: WorkflowsModel, snapshot: WorkflowRunsSnapshot | null) => {
  if (current.editing) return null;
  if (runPanelShows(current)) return runPanelStep(current, snapshot, false);
  return shownRunId(current, snapshot) === null ? null : runPanelStep(current, snapshot, true);
};

interface ListState {
  readonly groups: ReturnType<typeof groupWorkflowRuns>;
  readonly all: ReadonlyArray<WorkflowRunNode>;
  readonly visible: ReturnType<typeof listedWorkflowRuns>;
  readonly openedSkipped: boolean;
  readonly section: ReturnType<typeof groupWorkflowRuns>["workflows"][number] | null;
  readonly selected: WorkflowRunNode | null;
  readonly tab: WorkflowListTab;
  readonly kind: string;
  readonly kinds: ReadonlyArray<WorkflowQuestionKind>;
  readonly listed: ReadonlyArray<WorkflowRunNode>;
  readonly ofWorkflow: ReadonlyArray<WorkflowRunNode>;
  readonly shown: WorkflowRunNode | null;
  readonly listedFor: (node: WorkflowRunNode | null) => string | null;
}

/** The list a person reads and the run beside it, from the live snapshot and their picks. */
function listState(model: WorkflowsModel, snapshot: WorkflowRunsSnapshot): ListState {
  const openedSkipped = snapshot.runs.some(
    (run) => run.runId === model.selectedRunId && run.status === "skipped",
  );
  const visible = listedWorkflowRuns(snapshot.runs, model.showSkipped || openedSkipped);
  const groups = groupWorkflowRuns(snapshot.workflows, visible.runs, snapshot.questions);
  const lists = workflowRunLists(groups);
  const all = allWorkflowRunNodes(groups);
  const section = groups.workflows.find((candidate) => candidate.name === model.workflow) ?? null;
  const listedFor = (node: WorkflowRunNode | null): string | null => {
    if (node === null) return null;
    const parent = all.find((candidate) => candidate.run.runId === node.run.parentRunId);
    return parent === undefined ? node.run.runId : listedFor(parent);
  };
  const selected =
    model.selectedRunId === null
      ? null
      : (all.find((node) => node.run.runId === model.selectedRunId) ?? null);
  const opening = defaultWorkflowListTab(groups);
  const holds = (candidate: WorkflowListTab) =>
    lists[candidate].some((node) => node.run.runId === listedFor(selected));
  const tab =
    model.pickedTab ??
    (model.selectedRunId === null || holds(opening)
      ? opening
      : holds("running")
        ? "running"
        : "all");
  const ofWorkflow = lists[tab].filter(
    (node) => section === null || workflowRunInvolves(node, section.name),
  );
  const kind = tab === "needs-you" ? model.kind : EVERY_KIND;
  const kinds =
    tab === "needs-you"
      ? workflowQuestionKinds(
          [{ workflows: snapshot.workflows, nodes: ofWorkflow }],
          kind === EVERY_KIND ? null : kind,
        )
      : [];
  const openRunId = listedFor(selected);
  const listed =
    kind === EVERY_KIND
      ? ofWorkflow
      : ofWorkflow.filter(
          (node) =>
            workflowRunAsksKind(snapshot.workflows, node, kind) || node.run.runId === openRunId,
        );
  // As apps/web: with no run named, the one shown is one the list has, so a workflow filter
  // never shows a run of another workflow.
  const fallback = all.find((node) => node.run.runId === defaultWorkflowRunId(groups)) ?? null;
  const shown =
    model.selectedRunId !== null
      ? selected
      : kind === EVERY_KIND
        ? fallback !== null && listed.some((node) => node.run.runId === listedFor(fallback))
          ? fallback
          : (listed[0] ?? null)
        : workflowRunAskingKind(snapshot.workflows, listed, kind);
  return {
    groups,
    all,
    visible,
    openedSkipped,
    section,
    selected,
    tab,
    kind,
    kinds,
    listed,
    ofWorkflow,
    shown,
    listedFor,
  };
}

const kindLabel = (candidate: WorkflowQuestionKind, m: Messages) =>
  candidate.label ?? m(msg({ context: "workflow questions that have no kind" })`Other`);

const WorkflowsViewBase = Html.component({
  name: "WorkflowsView",
  props: WorkflowsProps,
  model: WorkflowsModel,
  message: WorkflowsMessage,
  events: WorkflowsEvents,
  reads: { i18n: I18n },
  queries: {
    runs: {
      query: LiveWorkflowRuns,
      args: ({ props, model }) =>
        model.enabled === true ? { environmentId: props.environmentId } : undefined,
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
  },
}).make({
  init: () => ({
    pickedTab: null,
    workflow: EVERY_WORKFLOW,
    kind: EVERY_KIND,
    showSkipped: false,
    selectedRunId: null,
    editing: false,
    file: null,
    pane: null,
    tab: null,
    runPanelOpen: true,
    runPanelWidth: runPanelWidthStore.readOr(null),
    paneWidth: paneWidthStore.readOr(null),
    enabled: null,
  }),
  update: {
    ChangedWorkflowsEnabled: ($, { enabled }) => $.evolve({ enabled }),
    SelectedTab: ($, { tab }) => $.evolve({ pickedTab: tab }),
    SelectedWorkflow: ($, { workflow }) => $.evolve({ workflow }),
    SelectedKind: ($, { kind }) => {
      // Held here, so answering the kind's last question does not move the list on.
      const step = $.evolve({ kind, pickedTab: "needs-you" });
      const current = opened($.model, $.props);
      const snapshot = snapshotOf($.queries.runs);
      if (snapshot === null || kind === EVERY_KIND) return step;
      const state = listState({ ...current, kind, pickedTab: "needs-you" }, snapshot);
      if (state.selected === null) return step;
      // The open run would keep another kind's question beside the narrowed list, so the
      // selection moves to a run that asks this kind, or to none.
      if (
        workflowRunAskingKind(snapshot.workflows, [state.selected], kind)?.run.runId ===
        state.selected.run.runId
      ) {
        return step;
      }
      const next = {
        ...current,
        ...NO_PANE,
        selectedRunId:
          workflowRunAskingKind(snapshot.workflows, state.ofWorkflow, kind)?.run.runId ?? null,
      };
      return step
        .evolve({ selectedRunId: next.selectedRunId, ...NO_PANE })
        .emit(WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "replace" }));
    },
    ToggledSkipped: ($) => $.evolve({ showSkipped: (shown) => !shown }),
    SelectedRun: ($, { runId }) => {
      const current = opened($.model, $.props);
      const snapshot = snapshotOf($.queries.runs);
      const state = snapshot === null || runId === null ? null : listState(current, snapshot);
      // A run listed for a question a run it invoked asks opens on that run.
      const row = state?.listed.find((node) => node.run.runId === runId);
      const asking =
        state === null || state.kind === EVERY_KIND || row === undefined || snapshot === null
          ? null
          : (workflowRunAskingKind(snapshot.workflows, [row], state.kind)?.run.runId ?? null);
      const selectedRunId = asking ?? runId;
      const next = { ...current, selectedRunId, ...NO_PANE };
      return $.evolve({
        selectedRunId,
        ...NO_PANE,
        runPanelOpen: true,
        ...(state !== null && state.kind !== EVERY_KIND ? { pickedTab: "needs-you" as const } : {}),
      }).emit(WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "replace" }));
    },
    PressedOpenDefinitions: ($) => {
      const next = { ...opened($.model, $.props), editing: true, file: null, ...NO_PANE };
      return $.evolve({ editing: true, file: null, ...NO_PANE }).emit(
        WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "push" }),
      );
    },
    PressedBackToRuns: ($) => {
      const next = { ...opened($.model, $.props), editing: false, file: null, ...NO_PANE };
      return $.evolve({ editing: false, file: null, ...NO_PANE }).emit(
        WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "push" }),
      );
    },
    RequestedOpenFileDefinitions: ($, { name }) => {
      const next = { ...opened($.model, $.props), editing: true, file: name, ...NO_PANE };
      return $.evolve({ editing: true, file: name, ...NO_PANE }).emit(
        WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "push" }),
      );
    },
    RequestedSelectRunFeed: ($, { runId }) => {
      const next = { ...opened($.model, $.props), selectedRunId: runId, ...NO_PANE };
      return $.evolve({ selectedRunId: runId, ...NO_PANE, runPanelOpen: true }).emit(
        WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "replace" }),
      );
    },
    SelectedEnvironment: ($, { environmentId }) =>
      $.emit(WorkflowsEvents.RequestedEnvironment({ environmentId })),
    RequestedOpenThreadFeed: ($, { threadId, environmentId }) => {
      const runId = shownRunId(opened($.model, $.props), snapshotOf($.queries.runs));
      if (runId === null) return $;
      const step = paneStep(opened($.model, $.props), runId, {
        thread: threadId,
        ...(environmentId === null ? {} : { env: environmentId }),
      });
      return $.evolve(step.patch).emit(step.event);
    },
    RequestedOpenReferenceFeed: ($, { kind, key }) => {
      const runId = shownRunId(opened($.model, $.props), snapshotOf($.queries.runs));
      if (runId === null) return $;
      const step = paneStep(opened($.model, $.props), runId, { kind, key });
      return $.evolve(step.patch).emit(step.event);
    },
    PressedSubject: ($, { runId, kind, key }) => {
      const current = opened($.model, $.props);
      const subject = snapshotOf($.queries.runs)?.runs.find((run) => run.runId === runId)?.subject;
      // A thread opens as an agent's does, as its transcript.
      const threadId = subject === undefined ? null : workflowReferenceThreadId(subject);
      const step = paneStep(
        current,
        runId,
        threadId === null ? { kind, key } : { thread: threadId },
      );
      return $.evolve(step.patch).emit(step.event);
    },
    ChangedPane: ($, { pane, tab }) => {
      const next = {
        ...opened($.model, $.props),
        ...withPane({ pane, ...(tab === undefined ? {} : { tab }) }),
      };
      return $.evolve({ pane: next.pane, tab: next.tab }).emit(
        WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "replace" }),
      );
    },
    RequestedOpenThreadPane: ($, { thread, via }) =>
      $.emit(WorkflowsEvents.RequestedOpenThread({ thread, via })),
    RequestedOpenRoutePane: ($, { route }) => $.emit(WorkflowsEvents.RequestedOpenRoute({ route })),
    ClosedRunPanel: ($) => {
      const step = runPanelStep(opened($.model, $.props), snapshotOf($.queries.runs), false);
      return $.evolve(step.patch).emit(step.event);
    },
    ToggledRunPanel: ($) => {
      const step = runPanelToggle(opened($.model, $.props), snapshotOf($.queries.runs));
      return step === null ? $ : $.evolve(step.patch).emit(step.event);
    },
    PressedShortcut: ($, { command }) => {
      const current = opened($.model, $.props);
      const snapshot = snapshotOf($.queries.runs);
      const step =
        command !== "rightPanel.close"
          ? runPanelToggle(current, snapshot)
          : current.editing || !runPanelShows(current)
            ? null
            : runPanelStep(current, snapshot, false);
      return step === null ? $ : $.evolve(step.patch).emit(step.event);
    },
    ResizedRunPanel: ($, { width }) =>
      $.evolve({ runPanelWidth: width }).run(runPanelWidthStore.save(width)),
    ResizedPane: ($, { width }) => $.evolve({ paneWidth: width }).run(paneWidthStore.save(width)),
  },
  subscriptions: ({ model: stored, props, queries }) => {
    const model = opened(stored, props);
    // App leaves `rightPanel.toggle` to this page, whose right panel holds the run.
    const shortcuts: ReadonlySet<string> = new Set(
      model.editing
        ? []
        : runPanelShows(model)
          ? ["rightPanel.toggle", "rightPanel.close"]
          : ["rightPanel.toggle"],
    );
    return [
      HtmlSubscription.onDocument(
        "keydown",
        (press) => {
          if (press.defaultPrevented || press.composing || press.repeat) return undefined;
          const command = resolveHandledCommand(press, shortcuts, {
            keybindings: keybindingsOf(queries.config),
            context: { rightPanelOpen: runPanelShows(model) },
          });
          return command === null ? undefined : WorkflowsMessage.PressedShortcut({ command });
        },
        { preventDefault: true },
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
    const model = opened(stored, h.props);
    const m = messagesFor(h.reads.i18n.locale);
    const away = h.props.away ?? null;
    const definitionsLabel = m(msg({ context: "workflow definition files" })`Definitions`);
    const theme = h.props.theme ?? "dark";
    const nowMs = Date.now();
    // apps/web's WorkspaceBreadcrumb trail; an ancestor is a muted button back to it.
    const ancestor = (message: WorkflowsMessage, label: string) =>
      PlainButton(h, { onPress: message })
        .class(
          "inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        )
        .children(Breadcrumb.Text(h).children(label));

    /** The header's right-panel toggle, off until there is a run to show in the panel. */
    const header = (runPanel: { readonly available: boolean; readonly open: boolean }) =>
      h.header
        .class(
          "workspace-titlebar flex h-[52px] shrink-0 items-center gap-3 border-b border-border px-5",
        )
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
                        .children(Breadcrumb.Text(h).class("font-mono").children(model.file)),
                    ),
            ],
          }).class("flex-1"),
          (h.props.environments ?? []).length > 1 ||
            (away !== null && (h.props.environments ?? []).length > 0)
            ? NativeSelect(h, {
                label: m(msg({ context: "a T3 Code server to pick" })`Environment`),
                size: "sm",
                width: "w-auto max-w-72",
                value: away?.environmentId ?? h.props.environmentId,
                options: [...(away === null ? [] : [away]), ...(h.props.environments ?? [])].map(
                  (environment) => ({
                    value: environment.environmentId,
                    label: environment.label,
                  }),
                ),
                onChange: (value) => {
                  const picked = (h.props.environments ?? []).find(
                    (environment) => environment.environmentId === value,
                  );
                  return picked === undefined
                    ? undefined
                    : WorkflowsMessage.SelectedEnvironment({ environmentId: picked.environmentId });
                },
              })
            : null,
          model.editing || model.enabled !== true
            ? null
            : Button(h, {
                variant: "outline",
                size: "sm",
                onPress: WorkflowsMessage.PressedOpenDefinitions(),
              }).children(LucideIcon(h, FileCode2), definitionsLabel),
          model.editing
            ? null
            : PanelToggle(h, {
                pressed: runPanel.open,
                disabled: !runPanel.available,
                unavailableLabel: m(msg("Select a run first")),
                onToggle: WorkflowsMessage.ToggledRunPanel(),
                m,
              }),
        );

    const frame = <C extends View.Input<WorkflowsMessage, any>>(
      body: C,
      besidePane = false,
      runPanel = { available: false, open: false },
    ) =>
      h.section
        .class(
          "min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-foreground",
          besidePane ? "hidden md:flex" : "flex",
        )
        .children(header(runPanel), body);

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

    const snapshot = snapshotOf(h.queries.runs);
    const error = Option.getOrNull(
      Option.map(AsyncResult.error(h.queries.runs), WorkflowsApi.workflowsErrorText),
    );
    if (snapshot === null) {
      return frame(
        error !== null
          ? Empty(h, {
              icon: Icons.workflow(h, 16),
              title: m(msg("Could not load workflow runs")),
              description: error,
            })
          : h.p
              .attr("role", "status")
              .class("p-6 text-sm text-muted-foreground")
              .children(m(msg("Loading workflow runs…"))),
      );
    }

    const problemAlert =
      snapshot.definition?.problem == null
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

    const notHere = Empty(h, {
      icon: Icons.workflow(h, 16),
      title: m(msg("This run is not here")),
      description: [
        m(msg("This environment has no run with that link.")),
        " ",
        Button(h, {
          variant: "link",
          size: "micro",
          padding: "text",
          textSize: "sm",
          onPress: WorkflowsMessage.SelectedRun({ runId: null }),
        })
          .class("text-foreground")
          .children(m(msg("Back to the runs"))),
      ],
    });

    if (snapshot.runs.length === 0 && snapshot.workflows.length === 0) {
      return frame(
        h.div.class("flex min-h-0 min-w-0 flex-1 flex-col").children(
          problemAlert,
          model.selectedRunId !== null
            ? notHere
            : Empty(h, {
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

    const state = listState(model, snapshot);
    const currentRunId = state.listedFor(state.shown);
    const pane = paneOf(model);
    const paneOpen = pane.pane !== undefined;
    const shownTab = activeWorkflowPaneTab(pane);
    /** Whether `shownTab` is the subject's tab: a thread's is its transcript. */
    const subjectShows = (subject: WorkflowRunSubject) =>
      shownTab !== null &&
      ("thread" in shownTab
        ? shownTab.thread === workflowReferenceThreadId(subject)
        : shownTab.kind === subject.kind && shownTab.key === subject.key);

    const RunListItem = (node: WorkflowRunNode) => {
      const { run } = node;
      const current = run.runId === currentRunId;
      return h.li
        .key(run.runId)
        .class("rounded-lg", current ? "bg-surface-raised" : "")
        .children(
          PlainButton(h, { onPress: WorkflowsMessage.SelectedRun({ runId: run.runId }) })
            .attr("aria-current", current ? "true" : "false")
            .class(
              "flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left",
              current ? "" : "hover:bg-surface-raised/50",
            )
            .children(
              h.span
                .class("flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground")
                .children(
                  WorkflowChip(h, run.workflow),
                  h.span.class("min-w-0 flex-1 truncate").children(run.workflow),
                  WorkflowStateWord(h, node, m),
                ),
              h.span.class("truncate text-sm text-foreground").children(run.title),
              h.span
                .class("flex min-w-0 gap-1.5 text-xs text-muted-foreground")
                .children(
                  h.span.class("min-w-0 flex-1 truncate").children(workflowRunNow(node, m)),
                  h.span
                    .class("shrink-0")
                    .children(formatRelativeTimeLabel(run.updatedAt, nowMs, m)),
                ),
            ),
          run.subject === undefined
            ? null
            : h.div.class("flex min-w-0 px-2 pb-1.5").children(
                WorkflowReferenceChip(h, {
                  reference: run.subject,
                  small: true,
                  open: run.runId === model.selectedRunId && subjectShows(run.subject),
                  onOpen: WorkflowsMessage.PressedSubject({
                    runId: run.runId,
                    kind: run.subject.kind,
                    key: run.subject.key,
                  }),
                }),
              ),
        );
    };

    const list = h.div
      .class(
        "min-h-0 min-w-0 flex-1 flex-col",
        model.selectedRunId === null ? "flex" : "hidden",
        paneOpen ? "xl:flex" : "md:flex",
      )
      .children(
        h.div.class("space-y-2 p-2 pb-1").children(
          h.div.class("[&>[data-slot=toggle-group]]:w-full [&_[data-slot=toggle]]:flex-1").children(
            SegmentedControl(h, {
              key: "tabs",
              label: m(msg("Which runs")),
              value: state.tab,
              options: TABS.map((tab) => ({ value: tab.value, label: m(tab.label) })),
              onChange: (tab) => WorkflowsMessage.SelectedTab({ tab }),
            }),
          ),
          state.groups.workflows.length > 1
            ? NativeSelect(h, {
                label: m(msg({ context: "picker that filters runs by workflow" })`Workflow`),
                size: "sm",
                value: model.workflow,
                options: [
                  {
                    value: EVERY_WORKFLOW,
                    label: m(msg`All ${{ count: state.groups.workflows.length }} workflows`),
                  },
                  ...state.groups.workflows.map((candidate) => ({
                    value: candidate.name,
                    label: candidate.name,
                  })),
                ],
                onChange: (workflow) => WorkflowsMessage.SelectedWorkflow({ workflow }),
              })
            : null,
          state.kinds.length === 0
            ? null
            : NativeSelect(h, {
                label: m(
                  msg({
                    context: "picker that filters workflow runs by the kind of question they ask",
                  })`Kind of question`,
                ),
                size: "sm",
                value: state.kind,
                options: [
                  { value: EVERY_KIND, label: m(msg("All kinds")) },
                  ...state.kinds.map((candidate) => ({
                    value: candidate.kind,
                    label: `${kindLabel(candidate, m)} ${candidate.count}`,
                  })),
                ],
                onChange: (kind) => WorkflowsMessage.SelectedKind({ kind }),
              }),
          state.kinds.length === 0 || state.kind !== EVERY_KIND
            ? null
            : h.p
                .class("px-1 text-xs text-muted-foreground")
                .children(
                  state.kinds
                    .map((candidate) => `${kindLabel(candidate, m)} ${candidate.count}`)
                    .join(" · "),
                ),
          state.section === null
            ? null
            : h.p
                .class("px-1 text-xs text-muted-foreground")
                .children(workflowTriggerLine(state.section, m)),
        ),
        h.nav
          .attr("aria-label", m(msg("Workflow runs")))
          .class("min-h-0 flex-1 overflow-y-auto p-2 pt-1")
          .children(
            state.listed.length === 0
              ? h.p
                  .class("px-2 py-6 text-center text-xs text-muted-foreground")
                  .children(
                    state.section?.neverRan
                      ? m(msg("Has not run yet."))
                      : state.kind === EVERY_KIND
                        ? m(NOTHING[state.tab])
                        : m(msg("No questions of this kind wait on you.")),
                  )
              : h.ul.class("space-y-0.5").children(state.listed.map(RunListItem)),
            state.tab === "all" && state.visible.skipped > 0 && !state.openedSkipped
              ? h.div.class("flex justify-center pt-2").children(
                  Button(h, {
                    variant: "ghost-muted",
                    size: "xs",
                    onPress: WorkflowsMessage.ToggledSkipped(),
                  }).children(
                    model.showSkipped
                      ? m(msg("Hide skipped"))
                      : m(msg`Show ${{ count: state.visible.skipped }} skipped`),
                  ),
                )
              : null,
          ),
      );

    const panelRunId = state.shown?.run.runId ?? model.selectedRunId;
    const runPanelOpen = panelRunId !== null && runPanelShows(model);
    const runTitle = state.shown?.run.title ?? m(msg("Workflow run"));
    const runTabId = `workflow-run:${h.props.environmentId}:${panelRunId ?? ""}`;
    // Below md (xl beside an open pane) the run takes the row, in place of the list.
    const runPanel = !runPanelOpen
      ? null
      : SidePanel(h, {
          label: runTitle,
          width: model.runPanelWidth,
          fallback: "50vw",
          inlineFrom: paneOpen ? "xl" : "md",
          onResize: (width) => WorkflowsMessage.ResizedRunPanel({ width }),
          m,
          children: [
            h.div.class("flex h-[52px] min-h-[52px] shrink-0 items-center pr-3 pl-2").children(
              h.div.class("min-w-0 flex-1").children(
                TabStrip(h, {
                  label: m(msg("Panel tabs")),
                  tabs: [
                    {
                      id: runTabId,
                      title: runTitle,
                      icon: Icons.workflow(h, 12),
                      closable: true,
                    },
                  ],
                  activeId: runTabId,
                  onSelect: () => undefined,
                  onClose: () => WorkflowsMessage.ClosedRunPanel(),
                  variant: "panel",
                  resolve: m,
                }),
              ),
            ),
            h.div.class("min-h-0 min-w-0 flex-1 overflow-y-auto").children(
              state.shown === null
                ? notHere
                : WorkflowRunFeed(h, {
                    key: state.shown.run.runId,
                    props: {
                      environmentId: h.props.environmentId,
                      runId: state.shown.run.runId,
                      theme,
                      shownTab,
                    },
                    onEmit: (event) => {
                      switch (event._tag) {
                        case "RequestedSelectRun":
                          return WorkflowsMessage.RequestedSelectRunFeed({ runId: event.runId });
                        case "RequestedOpenThread":
                          return WorkflowsMessage.RequestedOpenThreadFeed({
                            threadId: event.threadId,
                            environmentId: event.environmentId,
                          });
                        case "RequestedOpenReference":
                          return WorkflowsMessage.RequestedOpenReferenceFeed({
                            kind: event.kind,
                            key: event.key,
                          });
                      }
                    },
                  }),
            ),
          ],
        }).class(model.selectedRunId === null ? "max-md:hidden" : "");

    const runs = frame(
      h.div
        .class("flex min-h-0 min-w-0 flex-1 flex-col")
        .children(
          problemAlert,
          error === null
            ? null
            : Alert(h, { variant: "error", size: "sm" }).class("mx-3 mt-3").children(error),
          h.div.class("flex min-h-0 min-w-0 flex-1").children(list, runPanel),
        ),
      paneOpen,
      { available: panelRunId !== null, open: runPanelOpen },
    );
    if (!paneOpen) return runs;
    // Below md there is room for one thing, and an open pane is that thing.
    return h.div.class("flex min-h-0 min-w-0 flex-1").children(
      runs,
      SidePanel(h, {
        label: m(msg("Beside the run")),
        width: model.paneWidth,
        fallback: "min(672px, 50vw)",
        inlineFrom: "md",
        onResize: (width) => WorkflowsMessage.ResizedPane({ width }),
        m,
        children: [
          WorkflowPane(h, {
            props: {
              environmentId: h.props.environmentId,
              environmentLabel:
                (h.props.environments ?? []).find(
                  (environment) => environment.environmentId === h.props.environmentId,
                )?.label ?? m(msg("this environment")),
              runId: model.selectedRunId,
              pane: pane.pane ?? [],
              ...(pane.tab === undefined ? {} : { tab: pane.tab }),
              theme,
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "Changed":
                  return WorkflowsMessage.ChangedPane({
                    pane: event.pane,
                    ...(event.tab === undefined ? {} : { tab: event.tab }),
                  });
                case "RequestedOpenThread":
                  return WorkflowsMessage.RequestedOpenThreadPane({
                    thread: event.thread,
                    via: event.via,
                  });
                case "RequestedOpenRoute":
                  return WorkflowsMessage.RequestedOpenRoutePane({ route: event.route });
              }
            },
          }),
        ],
      }),
    );
  },
});

/**
 * apps/web's resizable right panel: the dragged width from `inlineFrom` up, at most 70% of the
 * window and leaving the column beside it 360px, and the whole row below that.
 */
function SidePanel<M, C extends View.Children<M>>(
  h: Html.H<M>,
  input: {
    readonly label: string;
    readonly width: number | null;
    /** The width until the user drags the panel's edge. */
    readonly fallback: string;
    readonly inlineFrom: "md" | "xl";
    readonly onResize: (width: number) => M;
    readonly m: Messages;
    readonly children: C;
  },
) {
  const md = input.inlineFrom === "md";
  return h.aside
    .attr("aria-label", input.label)
    .class(
      "relative flex min-h-0 shrink-0 flex-col overflow-hidden bg-background text-foreground",
      md
        ? "max-md:w-full! md:min-w-[360px] md:max-w-[70vw] md:border-s md:border-border"
        : "max-xl:w-full! xl:min-w-[360px] xl:max-w-[70vw] xl:border-s xl:border-border",
    )
    .style({ width: input.width === null ? input.fallback : `${input.width}px` })
    .children(
      ResizeHandle(h, {
        edge: "left",
        label: input.m(msg("Resize workspace panel")),
        value: input.width ?? PANEL_MIN_WIDTH,
        min: PANEL_MIN_WIDTH,
        max: PANEL_MAX_WIDTH,
        siblingMin: PANEL_MIN_WIDTH,
        maxFraction: 0.7,
        onResize: input.onResize,
      }).class(md ? "max-md:hidden" : "max-xl:hidden"),
      input.children,
    );
}

/**
 * The runs, feeds and definitions below all read the chosen environment, as apps/web's page. The
 * queries name their environment in their args, so their Layers sit above the keyed provide and
 * use the root's services.
 */
export const WorkflowsView = Component.provide(WorkflowsViewBase, {
  key: (props) => props.environmentId,
  layer: EnvironmentServices.environmentLayer,
}).pipe(
  Component.provide(
    Layer.mergeAll(LiveWorkflowRuns.layer, GetWorkflowRun.layer, LiveServerConfig.layer),
  ),
);
