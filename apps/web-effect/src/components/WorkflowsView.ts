import { Component, Subscription, UiSchema, type View } from "@effect/ui";
import { formatRelativeTimeLabel } from "../lib/time.ts";
import { Html } from "@effect/ui/html";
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
import { FileCode2 } from "lucide";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { AppRoute } from "../routes.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as WorkflowsApi from "../services/WorkflowsApi.ts";
import { Icons } from "./Icons.ts";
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
} from "../ui/index.ts";
import { SegmentedControl } from "../ui/ToggleGroup.ts";

const WORKFLOWS_GUIDE_URL = "https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md";
const EVERY_WORKFLOW = "";
// Never a kind: the questions of no kind are filtered by the empty kind.
const EVERY_KIND = "*";

const ListTab = Schema.Literals(["needs-you", "running", "all"]);
const TABS: ReadonlyArray<{ readonly value: WorkflowListTab; readonly label: string }> = [
  {
    value: "needs-you",
    label: msg("Needs you", { $context: "tab: workflow runs that wait on the user" }),
  },
  { value: "running", label: msg("Running", { $context: "tab: workflow runs under way" }) },
  { value: "all", label: msg("All", { $context: "tab: every workflow run" }) },
];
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
});
export type WorkflowsProps = typeof WorkflowsProps.Type;

export const WorkflowsModel = Schema.Struct({
  snapshot: Schema.NullOr(WorkflowRunsSnapshot),
  error: Schema.NullOr(Schema.String),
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
  /** Whether the server has workflows on in Labs; null until it says. */
  enabled: Schema.NullOr(Schema.Boolean),
});
export type WorkflowsModel = typeof WorkflowsModel.Type;

export const WorkflowsMessage = UiSchema.TaggedEnum({
  ReceivedRuns: { snapshot: WorkflowRunsSnapshot },
  ChangedWorkflowsEnabled: { enabled: Schema.Boolean },
  FailedStream: { message: Schema.String },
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
    patch: { selectedRunId: next.selectedRunId, pane: next.pane, tab: next.tab },
    event: WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "replace" }),
  };
};

/** The run the feed shows, which a control in it opens things beside. */
const shownRunId = (model: WorkflowsModel): string | null =>
  model.snapshot === null ? null : (listState(model, model.snapshot).shown?.run.runId ?? null);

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
  const shown =
    model.selectedRunId !== null
      ? selected
      : kind === EVERY_KIND
        ? (all.find((node) => node.run.runId === defaultWorkflowRunId(groups)) ?? null)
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

const kindLabel = (candidate: WorkflowQuestionKind, m: MFunctionType) =>
  candidate.label ?? m(msg("Other", { $context: "workflow questions that have no kind" }));

const WorkflowsViewBase = Html.component({
  name: "WorkflowsView",
  props: WorkflowsProps,
  model: WorkflowsModel,
  message: WorkflowsMessage,
  events: WorkflowsEvents,
  reads: { i18n: { owner: I18n, optional: true } },
}).make({
  init: () => ({
    snapshot: null,
    error: null,
    pickedTab: null,
    workflow: EVERY_WORKFLOW,
    kind: EVERY_KIND,
    showSkipped: false,
    selectedRunId: null,
    editing: false,
    file: null,
    pane: null,
    tab: null,
    enabled: null,
  }),
  update: {
    ReceivedRuns: ($, { snapshot }) => $.evolve({ snapshot, error: null }),
    ChangedWorkflowsEnabled: ($, { enabled }) => $.evolve({ enabled }),
    FailedStream: ($, { message }) => $.evolve({ error: message }),
    SelectedTab: ($, { tab }) => $.evolve({ pickedTab: tab }),
    SelectedWorkflow: ($, { workflow }) => $.evolve({ workflow }),
    SelectedKind: ($, { kind }) => {
      // Held here, so answering the kind's last question does not move the list on.
      const step = $.evolve({ kind, pickedTab: "needs-you" });
      const current = opened($.model, $.props);
      const snapshot = current.snapshot;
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
      const snapshot = current.snapshot;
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
      return $.evolve({ selectedRunId: runId, ...NO_PANE }).emit(
        WorkflowsEvents.RequestedSearch({ search: searchOf(next), history: "replace" }),
      );
    },
    SelectedEnvironment: ($, { environmentId }) =>
      $.emit(WorkflowsEvents.RequestedEnvironment({ environmentId })),
    RequestedOpenThreadFeed: ($, { threadId, environmentId }) => {
      const runId = shownRunId(opened($.model, $.props));
      if (runId === null) return $;
      const step = paneStep(opened($.model, $.props), runId, {
        thread: threadId,
        ...(environmentId === null ? {} : { env: environmentId }),
      });
      return $.evolve(step.patch).emit(step.event);
    },
    RequestedOpenReferenceFeed: ($, { kind, key }) => {
      const runId = shownRunId(opened($.model, $.props));
      if (runId === null) return $;
      const step = paneStep(opened($.model, $.props), runId, { kind, key });
      return $.evolve(step.patch).emit(step.event);
    },
    PressedSubject: ($, { runId, kind, key }) => {
      const current = opened($.model, $.props);
      const subject = current.snapshot?.runs.find((run) => run.runId === runId)?.subject;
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
  },
  subscriptions: ({ model }) => [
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
    model.enabled === true &&
      Subscription.make(
        "workflow-runs",
        Stream.unwrap(
          Effect.map(WorkflowsApi.WorkflowsApi, (api) =>
            api.runs.pipe(
              Stream.map((snapshot) => WorkflowsMessage.ReceivedRuns({ snapshot })),
              Stream.catch((error) =>
                Stream.make(
                  WorkflowsMessage.FailedStream({
                    message: WorkflowsApi.workflowsErrorText(error),
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
  ],
  view: (h, stored) => {
    const model = opened(stored, h.props);
    const m = messagesFor(h.reads.i18n?.locale);
    const definitionsLabel = m(msg("Definitions", { $context: "workflow definition files" }));
    const theme = h.props.theme ?? "dark";
    const nowMs = Date.now();
    // apps/web's WorkspaceBreadcrumb trail; an ancestor is a muted button back to it.
    const ancestor = (message: WorkflowsMessage, label: string) =>
      PlainButton(h, { onPress: message })
        .class(
          "inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        )
        .children(Breadcrumb.Text(h).children(label));

    const header = h.header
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
              : Breadcrumb.Item(h, { current: true })
                  .key("file")
                  .class("min-w-10 flex-1")
                  .children(
                    h.h1
                      .class("min-w-0")
                      .children(Breadcrumb.Text(h).class("font-mono").children(model.file)),
                  ),
          ],
        }).class("flex-1"),
        (h.props.environments ?? []).length > 1
          ? NativeSelect(h, {
              label: m(msg("Environment", { $context: "a T3 Code server to pick" })),
              size: "sm",
              value: h.props.environmentId,
              options: (h.props.environments ?? []).map((environment) => ({
                value: environment.environmentId,
                label: environment.label,
              })),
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
      );

    const frame = <C extends View.Input<WorkflowsMessage, any>>(body: C, besidePane = false) =>
      h.section
        .class(
          "min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-foreground",
          besidePane ? "hidden md:flex" : "flex",
        )
        .children(header, body);

    if (model.editing) {
      return frame(
        WorkflowDefinitions(h, {
          props: { file: model.file },
          onEmit: (event) => WorkflowsMessage.RequestedOpenFileDefinitions({ name: event.name }),
        }),
      );
    }

    if (model.enabled === false) {
      return frame(
        Empty(h, {
          icon: Icons.workflow(h, 16),
          title: m(msg("Workflows are off")),
          description: interleave(
            m(msg("Turn them on for this server in {link}.", { link: part("link") })),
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

    const snapshot = model.snapshot;
    if (snapshot === null) {
      return frame(
        model.error !== null
          ? Empty(h, {
              icon: Icons.workflow(h, 16),
              title: m(msg("Could not load workflow runs")),
              description: model.error,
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
          onPress: WorkflowsMessage.SelectedRun({ runId: null }),
        })
          .class("h-auto px-0 text-sm text-foreground")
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
                    msg(
                      "A workflow ties agents, code, schedules and questions to you into one run that survives restarts. Write one under {definitions}, or ask an agent to. {guide}",
                      { definitions: part("definitions"), guide: part("guide") },
                    ),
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
        "min-h-0 w-full shrink-0 flex-col md:w-72 md:border-e md:border-border",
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
                label: m(msg("Workflow", { $context: "picker that filters runs by workflow" })),
                size: "sm",
                value: model.workflow,
                options: [
                  {
                    value: EVERY_WORKFLOW,
                    label: m(
                      msg("All {count} workflows", { count: state.groups.workflows.length }),
                    ),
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
                  msg("Kind of question", {
                    $context: "picker that filters workflow runs by the kind of question they ask",
                  }),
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
                      : m(msg("Show {count} skipped", { count: state.visible.skipped })),
                  ),
                )
              : null,
          ),
      );

    const feed = h.div
      .class(
        "min-h-0 min-w-0 flex-1 overflow-y-auto",
        model.selectedRunId === null ? "hidden md:block" : "block",
      )
      .children(
        state.shown === null
          ? model.selectedRunId === null
            ? null
            : notHere
          : WorkflowRunFeed(h, {
              key: state.shown.run.runId,
              props: { runId: state.shown.run.runId, snapshot, theme, shownTab },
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
      );

    const runs = frame(
      h.div
        .class("flex min-h-0 min-w-0 flex-1 flex-col")
        .children(
          problemAlert,
          model.error === null
            ? null
            : Alert(h, { variant: "error", size: "sm" }).class("mx-3 mt-3").children(model.error),
          h.div.class("flex min-h-0 min-w-0 flex-1").children(list, feed),
        ),
      paneOpen,
    );
    if (!paneOpen) return runs;
    const shownRun = snapshot.runs.find((run) => run.runId === model.selectedRunId);
    // Below md there is room for one thing, and an open pane is that thing.
    return h.div.class("flex min-h-0 min-w-0 flex-1").children(
      runs,
      h.aside
        .attr("aria-label", m(msg("Beside the run")))
        .class(
          "min-h-0 w-full shrink-0 bg-background text-foreground md:w-1/2 md:max-w-2xl md:border-s md:border-border",
        )
        .children(
          WorkflowPane(h, {
            props: {
              environmentId: h.props.environmentId,
              environmentLabel:
                (h.props.environments ?? []).find(
                  (environment) => environment.environmentId === h.props.environmentId,
                )?.label ?? m(msg("this environment")),
              runId: model.selectedRunId,
              refresh: shownRun?.updatedAt ?? "",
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
        ),
    );
  },
});

/** The runs, feeds and definitions below all read the chosen environment, as apps/web's page. */
export const WorkflowsView = Component.provide(WorkflowsViewBase, {
  key: (props) => props.environmentId,
  layer: EnvironmentServices.environmentLayer,
});
