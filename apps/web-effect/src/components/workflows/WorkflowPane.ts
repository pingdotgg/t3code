import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  workflowReferenceIssue,
  workflowReferenceLabel,
  workflowReferencePullRequest,
} from "@t3tools/client-runtime/workflows";
import {
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
  WorkflowRunDetail,
  type WorkflowRunReference,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Bot, ExternalLink, Maximize2, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { GetWorkflowRun } from "../../queries/GetWorkflowRun.ts";
import { LiveWorkflowRuns } from "../../queries/LiveWorkflowRuns.ts";
import { AppRoute } from "../../routes.ts";
import * as WorkflowsApi from "../../services/WorkflowsApi.ts";
import { Button, LinkButton, LucideIcon, PlainButton } from "../../ui/index.ts";
import { SideChatPane } from "../sideChat/SideChatPane.ts";
import {
  activeWorkflowPaneIndex,
  closeWorkflowPaneTab,
  openWorkflowPaneTab,
  WorkflowPaneTabSchema,
  type WorkflowPaneState,
  type WorkflowPaneTab,
} from "./paneTabs.ts";
import { WorkflowReferenceMark } from "./workflowUi.ts";

// The detail panels pull in the Issues and Pull requests pages' renderers; they load when a
// reference first opens.
const IssueDetailPanel = Component.lazy("IssueDetailPanel", () =>
  import("../issue/IssueDetailPanel.ts").then((module) => module.IssueDetailPanel),
);
const PullRequestDetailPanel = Component.lazy("PullRequestDetailPanel", () =>
  import("../pullRequest/PullRequestDetailPanel.ts").then(
    (module) => module.PullRequestDetailPanel,
  ),
);
const LinkedThreadView = Component.lazy("LinkedThreadView", () =>
  import("../LinkedThreadView.ts").then((module) => module.LinkedThreadView),
);

export const WorkflowPaneProps = Schema.Struct({
  /** The environment running the workflow. */
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  runId: Schema.NullOr(Schema.String),
  pane: Schema.Array(WorkflowPaneTabSchema),
  tab: Schema.optional(Schema.Number),
  theme: Schema.Literals(["dark", "light"]),
});
export type WorkflowPaneProps = typeof WorkflowPaneProps.Type;

const WorkflowPaneModel = Schema.Struct({
  /** A transcript's thread title, by tab key, once its pane has read it. */
  titles: Schema.Record(Schema.String, Schema.String),
});

const WorkflowPaneMessage = UiSchema.TaggedEnum({
  PressedTab: { index: Schema.Number },
  PressedCloseTab: { index: Schema.Number },
  PressedClosePane: {},
  PressedOpenFull: {},
  ChangedThreadTitle: { key: Schema.String, title: Schema.String },
  RequestedOpenThreadFromPanel: { thread: ScopedThreadRef },
});
type WorkflowPaneMessage = typeof WorkflowPaneMessage.Type;

export const WorkflowPaneEvents = UiSchema.TaggedEnum({
  Changed: {
    pane: Schema.Array(WorkflowPaneTabSchema),
    tab: Schema.optional(Schema.Number),
  },
  /** `via` reads the thread through the run's environment, which links to the thread's. */
  RequestedOpenThread: {
    thread: ScopedThreadRef,
    via: Schema.NullOr(EnvironmentId),
  },
  RequestedOpenRoute: { route: AppRoute },
});
export type WorkflowPaneEvents = typeof WorkflowPaneEvents.Type;

const tabKey = (tab: WorkflowPaneTab) =>
  "thread" in tab ? `thread:${tab.env ?? ""}:${tab.thread}` : `${tab.kind}:${tab.key}`;

const stateOf = (props: WorkflowPaneProps): WorkflowPaneState => ({
  pane: props.pane,
  ...(props.tab === undefined ? {} : { tab: props.tab }),
});

const changed = (next: WorkflowPaneState) =>
  WorkflowPaneEvents.Changed({
    pane: next.pane ?? [],
    ...(next.tab === undefined ? {} : { tab: next.tab }),
  });

const referenceOf = (
  detail: WorkflowRunDetail | null,
  tab: Extract<WorkflowPaneTab, { kind: string }>,
): WorkflowRunReference | null =>
  detail?.references.find(
    (reference) => reference.kind === tab.kind && reference.key === tab.key,
  ) ?? null;

/** The run's detail, never another run's that the pane kept while this one loads. */
const detailOf = (
  result: AsyncResult.AsyncResult<WorkflowRunDetail, WorkflowsApi.WorkflowsRequestError>,
  runId: string | null,
): WorkflowRunDetail | null =>
  Option.getOrNull(
    Option.filter(AsyncResult.value(result), (detail) => detail.run.runId === runId),
  );

/** apps/web's useOpenReferencePage: the reference's own page, or null for a kind with none. */
const referencePage = (
  environmentId: EnvironmentId,
  reference: WorkflowRunReference,
): AppRoute | null => {
  const issue = workflowReferenceIssue(reference);
  if (issue !== null) {
    return AppRoute.Issues({
      search: {
        selectedEnvironmentId: environmentId,
        selectedProjectId: issue.projectId,
        ...(issue.host === undefined ? {} : { selectedHost: issue.host }),
        tracker: issue.tracker,
        scope: issue.scope,
        key: issue.key,
      },
    });
  }
  const pullRequest = workflowReferencePullRequest(reference);
  if (pullRequest !== null) {
    return AppRoute.PullRequests({
      search: {
        involvement: "all",
        state: "all",
        repository: pullRequest.repository,
        number: pullRequest.number,
        ...(pullRequest.host === undefined ? {} : { selectedHost: pullRequest.host }),
        selectedProjectId: pullRequest.projectId,
        selectedEnvironmentId: environmentId,
      },
    });
  }
  return null;
};

/**
 * apps/web's WorkflowPane: the pane beside a run, a tab per transcript or reference opened from
 * it. Only the tab that shows is mounted, so a pane with a chat and two pull requests renders one.
 */
export const WorkflowPane = Html.component({
  name: "WorkflowPane",
  props: WorkflowPaneProps,
  model: WorkflowPaneModel,
  message: WorkflowPaneMessage,
  events: WorkflowPaneEvents,
  reads: { i18n: I18n },
  queries: {
    runs: {
      query: LiveWorkflowRuns,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    // The run's revision is its `updatedAt`, so its references are read again when it changes.
    detail: {
      query: GetWorkflowRun,
      args: ({ props, queries }) => {
        const runId = props.runId;
        if (runId === null) return undefined;
        return Option.match(AsyncResult.value(queries.runs), {
          onNone: () => undefined,
          onSome: (snapshot) => ({
            environmentId: props.environmentId,
            runId,
            revision: snapshot.runs.find((run) => run.runId === runId)?.updatedAt ?? "",
          }),
        });
      },
    },
  },
}).make({
  init: () => ({ titles: {} }),
  update: {
    PressedTab: ($, { index }) => {
      const state = stateOf($.props);
      const tab = state.pane?.[index];
      return tab === undefined ? $ : $.emit(changed(openWorkflowPaneTab(state, tab)));
    },
    PressedCloseTab: ($, { index }) =>
      $.emit(changed(closeWorkflowPaneTab(stateOf($.props), index))),
    PressedClosePane: ($) => $.emit(changed({})),
    PressedOpenFull: ($) => {
      const active = $.props.pane[activeWorkflowPaneIndex(stateOf($.props))];
      if (active === undefined) return $;
      if ("thread" in active) {
        const linked = active.env !== undefined && active.env !== $.props.environmentId;
        return $.emit(
          WorkflowPaneEvents.RequestedOpenThread({
            thread: {
              environmentId: linked ? EnvironmentId.make(active.env ?? "") : $.props.environmentId,
              threadId: ThreadId.make(active.thread),
            },
            via: linked ? $.props.environmentId : null,
          }),
        );
      }
      const reference = referenceOf(detailOf($.queries.detail, $.props.runId), active);
      const route = reference === null ? null : referencePage($.props.environmentId, reference);
      return route === null ? $ : $.emit(WorkflowPaneEvents.RequestedOpenRoute({ route }));
    },
    ChangedThreadTitle: ($, { key, title }) =>
      $.evolve({ titles: (titles) => ({ ...titles, [key]: title }) }),
    RequestedOpenThreadFromPanel: ($, { thread }) =>
      $.emit(WorkflowPaneEvents.RequestedOpenThread({ thread, via: null })),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const props = h.props;
    const detail = detailOf(h.queries.detail, props.runId);
    const detailError = Option.getOrNull(
      Option.map(AsyncResult.error(h.queries.detail), WorkflowsApi.workflowsErrorText),
    );
    const tabs = props.pane;
    const activeIndex = activeWorkflowPaneIndex(stateOf(props));
    const active = tabs[activeIndex];
    const activeReference =
      active === undefined || "thread" in active ? null : referenceOf(detail, active);
    const canOpenFull =
      active !== undefined &&
      ("thread" in active ||
        (activeReference !== null && referencePage(props.environmentId, activeReference) !== null));
    const icon = (node: Parameters<typeof LucideIcon>[1]) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");

    /** What a transcript's tab is called: the step its agent did, or the thread's own title. */
    const threadLabel = (tab: Extract<WorkflowPaneTab, { thread: string }>) => {
      const step = detail?.steps.find(
        (candidate) =>
          candidate.threadId === tab.thread &&
          (candidate.environmentId ?? undefined) === (tab.env ?? undefined),
      );
      return step === undefined
        ? (model.titles[tabKey(tab)] ??
            m(msg({ context: "fallback title of a coding agent's thread" })`Agent`))
        : m(
            msg({
              context: "tab: the agent thread of a workflow step",
            })`${{ step: step.name }} · transcript`,
          );
    };

    const TabLabel = (tab: WorkflowPaneTab) => {
      if ("thread" in tab) {
        return [
          h.span.attr("aria-hidden", "true").class("inline-flex shrink-0").children(icon(Bot)),
          h.span.class("truncate").children(threadLabel(tab)),
        ];
      }
      const reference = referenceOf(detail, tab);
      return reference === null
        ? [h.span.class("truncate").children(tab.kind)]
        : [
            WorkflowReferenceMark(h, reference),
            h.span.class("truncate").children(workflowReferenceLabel(reference)),
          ];
    };

    const header = h.div
      .class(
        "workspace-titlebar flex h-[52px] shrink-0 items-center gap-1 border-b border-border ps-2 pe-2",
      )
      .children(
        h.div
          .attr("role", "tablist")
          .attr("aria-label", m(msg("Open beside the run")))
          .class("me-auto flex min-w-0 gap-0.5 overflow-x-auto")
          .children(
            tabs.map((tab, index) =>
              h.div
                .key(tabKey(tab))
                .class(
                  "flex max-w-56 min-w-0 shrink-0 items-center rounded-md text-xs",
                  index === activeIndex
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )
                .children(
                  PlainButton(h, { onPress: WorkflowPaneMessage.PressedTab({ index }) })
                    .attr("role", "tab")
                    .attr("aria-selected", index === activeIndex ? "true" : "false")
                    .class("flex min-w-0 cursor-pointer items-center gap-1.5 py-1 ps-2 pe-1")
                    .children(...TabLabel(tab)),
                  Button(h, {
                    variant: "ghost",
                    size: "icon-xs",
                    onPress: WorkflowPaneMessage.PressedCloseTab({ index }),
                  })
                    .attr("aria-label", m(msg("Close tab")))
                    .children(icon(X)),
                ),
            ),
          ),
        canOpenFull
          ? Button(h, {
              variant: "ghost",
              size: "icon-xs",
              onPress: WorkflowPaneMessage.PressedOpenFull(),
            })
              .attr(
                "aria-label",
                active !== undefined && "thread" in active
                  ? m(msg("Open as a full thread"))
                  : m(msg("Open on its own page")),
              )
              .children(icon(Maximize2))
          : null,
        Button(h, {
          variant: "ghost",
          size: "icon-xs",
          onPress: WorkflowPaneMessage.PressedClosePane(),
        })
          .attr("aria-label", m(msg("Close the pane")))
          .children(icon(X)),
      );

    const status = (text: string) =>
      h.p.attr("role", "status").class("p-3 text-xs text-muted-foreground").children(text);

    const body = () => {
      if (active === undefined) return null;
      if ("thread" in active) {
        const threadId = ThreadId.make(active.thread);
        if (active.env !== undefined && active.env !== props.environmentId) {
          return LinkedThreadView(h, {
            key: tabKey(active),
            props: {
              viaEnvironmentId: props.environmentId,
              viaLabel: props.environmentLabel,
              linkedEnvironmentId: EnvironmentId.make(active.env),
              threadId,
              theme: props.theme,
            },
          });
        }
        return SideChatPane(h, {
          key: tabKey(active),
          props: {
            threadId,
            environmentId: props.environmentId,
            cwd: "",
            theme: props.theme,
            embedded: true,
          },
          onEmit: (event) =>
            event._tag === "ChangedTab"
              ? WorkflowPaneMessage.ChangedThreadTitle({ key: tabKey(active), title: event.title })
              : undefined,
        });
      }
      if (activeReference === null) {
        return status(
          props.runId === null
            ? m(msg("This link does not say which run this is from."))
            : (detailError ??
                (detail === null ? m(msg("Loading…")) : m(msg("This run no longer lists it.")))),
        );
      }
      const issue = workflowReferenceIssue(activeReference);
      if (issue !== null) {
        return IssueDetailPanel(h, {
          key: tabKey(active),
          props: {
            reference: {
              environmentId: props.environmentId,
              projectId: issue.projectId,
              tracker: issue.tracker,
              host: issue.host ?? "",
              scope: issue.scope,
              key: issue.key,
            },
            theme: props.theme,
          },
          onEmit: (event) =>
            event._tag === "RequestedOpenThread"
              ? WorkflowPaneMessage.RequestedOpenThreadFromPanel({ thread: event.thread })
              : undefined,
        });
      }
      const pullRequest = workflowReferencePullRequest(activeReference);
      if (pullRequest !== null) {
        return PullRequestDetailPanel(h, {
          key: tabKey(active),
          props: {
            reference: {
              environmentId: props.environmentId,
              projectId: pullRequest.projectId,
              host: pullRequest.host ?? "",
              repository: pullRequest.repository,
              number: pullRequest.number,
            },
            theme: props.theme,
          },
          onEmit: (event) =>
            event._tag === "RequestedOpenThread"
              ? WorkflowPaneMessage.RequestedOpenThreadFromPanel({ thread: event.thread })
              : undefined,
        });
      }
      // A kind this client does not know yet: what the run knows of it, and where it lives.
      return h.div.class("space-y-2 p-4").children(
        h.h3
          .class("text-base font-semibold break-words")
          .children(
            activeReference.title === ""
              ? workflowReferenceLabel(activeReference)
              : activeReference.title,
          ),
        h.p
          .class("flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground")
          .children(
            WorkflowReferenceMark(h, activeReference),
            h.span.children(activeReference.kind),
            activeReference.state === null
              ? null
              : [
                  h.span.attr("aria-hidden", "true").children("·"),
                  h.span.children(activeReference.state),
                ],
          ),
        activeReference.url === null
          ? null
          : LinkButton(h, {
              href: activeReference.url,
              variant: "outline",
              size: "sm",
              external: true,
            }).children(m(msg("Open")), LucideIcon(h, ExternalLink, { size: 14 })),
      );
    };

    return h.div
      .class("flex h-full min-h-0 flex-col")
      .children(
        header,
        h.div
          .attr("role", "tabpanel")
          .class("flex min-h-0 flex-1 flex-col overflow-y-auto")
          .children(body()),
      );
  },
});
