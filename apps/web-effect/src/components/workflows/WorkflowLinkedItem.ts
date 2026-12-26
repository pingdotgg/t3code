import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  workflowReferenceIssue,
  workflowReferenceLabel,
  workflowReferencePullRequest,
} from "@t3tools/client-runtime/workflows";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WorkflowRunReference } from "@t3tools/contracts/workflow";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { ExternalLink } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppRoute } from "../../routes.ts";
import { LinkButton, LucideIcon } from "../../ui/index.ts";
import { SideChatPane } from "../sideChat/SideChatPane.ts";
import { PoppedOutThreadAction } from "../thread/PoppedOutThreadState.ts";
import { WorkflowPaneTabSchema } from "./paneTabs.ts";
import { WorkflowReferenceMark } from "./workflowUi.ts";

// The detail panels pull in the Issues and Pull requests pages' renderers; they load when an item
// first opens.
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

/** apps/web's useOpenReferencePage: the item's own page, or null for a kind with none. */
export const workflowReferencePage = (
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

export const WorkflowLinkedItemProps = Schema.Struct({
  /** The environment running the workflow. */
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  tab: WorkflowPaneTabSchema,
  /** Null until the run's items load, or when the run lists no such item. */
  reference: Schema.NullOr(WorkflowRunReference),
  /** Why the item cannot show, once known. */
  problem: Schema.NullOr(Schema.String),
  /** The link names no run, or one that is not here: nothing it opens belongs to anything. */
  runProblem: Schema.NullOr(Schema.String),
  theme: Schema.Literals(["dark", "light"]),
  /** This environment's threads open in their own windows. */
  poppedOutThreads: Schema.optional(Schema.Array(ThreadId)),
});
export type WorkflowLinkedItemProps = typeof WorkflowLinkedItemProps.Type;

const WorkflowLinkedItemMessage = UiSchema.TaggedEnum({
  RequestedOpenThreadFromPanel: { thread: ScopedThreadRef },
  RequestedSideChatOf: { thread: ScopedThreadRef, parentThreadId: ThreadId },
  PressedPoppedOutThread: { thread: ScopedThreadRef, action: PoppedOutThreadAction },
});

export const WorkflowLinkedItemEvents = UiSchema.TaggedEnum({
  RequestedOpenThread: { thread: ScopedThreadRef },
  /** A subagent or side chat of the shown thread, in that thread's panel on its own page. */
  RequestedSideChatOf: { thread: ScopedThreadRef, parentThreadId: ThreadId },
  /** The agent's thread is in its own window: bring it back here, or raise that window. */
  RequestedPoppedOutThread: { thread: ScopedThreadRef, action: PoppedOutThreadAction },
});
export type WorkflowLinkedItemEvents = typeof WorkflowLinkedItemEvents.Type;

/**
 * apps/web's LinkedViewer body: the one linked item in the Issues, Pull requests or chat view's
 * own panel. The page around it draws the way back and owns its focus.
 */
export const WorkflowLinkedItem = Html.component({
  name: "WorkflowLinkedItem",
  props: WorkflowLinkedItemProps,
  model: Schema.Struct({}),
  message: WorkflowLinkedItemMessage,
  events: WorkflowLinkedItemEvents,
  reads: { i18n: I18n },
}).make({
  init: () => ({}),
  update: {
    RequestedOpenThreadFromPanel: ($, { thread }) =>
      $.emit(WorkflowLinkedItemEvents.RequestedOpenThread({ thread })),
    RequestedSideChatOf: ($, event) => $.emit(WorkflowLinkedItemEvents.RequestedSideChatOf(event)),
    PressedPoppedOutThread: ($, event) =>
      $.emit(WorkflowLinkedItemEvents.RequestedPoppedOutThread(event)),
  },
  view: (h) => {
    const m = messagesFor(h.reads.i18n.locale);
    const props = h.props;
    const tab = props.tab;
    if ("thread" in tab && props.runProblem === null) {
      const threadId = ThreadId.make(tab.thread);
      const key = `thread:${tab.env ?? ""}:${tab.thread}`;
      if (tab.env !== undefined && tab.env !== props.environmentId) {
        return LinkedThreadView(h, {
          key,
          props: {
            viaEnvironmentId: props.environmentId,
            viaLabel: props.environmentLabel,
            linkedEnvironmentId: EnvironmentId.make(tab.env),
            threadId,
            theme: props.theme,
          },
        });
      }
      return SideChatPane(h, {
        key,
        props: {
          threadId,
          environmentId: props.environmentId,
          cwd: "",
          theme: props.theme,
          embedded: true,
          poppedOut: props.poppedOutThreads?.includes(threadId) === true,
        },
        onEmit: (event) => {
          switch (event._tag) {
            case "RequestedPoppedOutThread":
              return WorkflowLinkedItemMessage.PressedPoppedOutThread({
                thread: { environmentId: props.environmentId, threadId },
                action: event.action,
              });
            // The run shows the thread without its panel, so a subagent opens on its page.
            case "RequestedRelatedThread": {
              const related = { environmentId: props.environmentId, threadId: event.threadId };
              return event.inPanel
                ? WorkflowLinkedItemMessage.RequestedSideChatOf({
                    thread: related,
                    parentThreadId: threadId,
                  })
                : WorkflowLinkedItemMessage.RequestedOpenThreadFromPanel({ thread: related });
            }
            default:
              return undefined;
          }
        },
      });
    }
    const reference = props.reference;
    if (reference === null) {
      return h.p
        .attr("role", "status")
        .class("p-4 text-xs text-muted-foreground")
        .children(props.problem ?? m(msg("Loading…")));
    }
    const key = `${reference.kind}:${reference.key}`;
    const openThread = (event: { readonly _tag: string; readonly thread?: ScopedThreadRef }) =>
      event._tag === "RequestedOpenThread" && event.thread !== undefined
        ? WorkflowLinkedItemMessage.RequestedOpenThreadFromPanel({ thread: event.thread })
        : undefined;
    const issue = workflowReferenceIssue(reference);
    if (issue !== null) {
      return IssueDetailPanel(h, {
        key,
        props: {
          reference: {
            environmentId: props.environmentId,
            projectId: issue.projectId,
            tracker: issue.tracker,
            host: issue.host ?? "",
            scope: issue.scope,
            key: issue.key,
          },
          // A failed load links to the issue on its host.
          ...(reference.url ? { url: reference.url } : {}),
          theme: props.theme,
        },
        onEmit: openThread,
      });
    }
    const pullRequest = workflowReferencePullRequest(reference);
    if (pullRequest !== null) {
      return PullRequestDetailPanel(h, {
        key,
        props: {
          // apps/web gives the panel no shortcuts here: the Workflows page keeps its keys.
          onScreen: false,
          reference: {
            environmentId: props.environmentId,
            projectId: pullRequest.projectId,
            host: pullRequest.host ?? "",
            repository: pullRequest.repository,
            number: pullRequest.number,
          },
          theme: props.theme,
        },
        onEmit: openThread,
      });
    }
    // A kind this client does not know yet: what the run knows of it, and where it lives.
    return h.div.class("space-y-2 p-4").children(
      h.h3
        .class("text-base font-semibold break-words")
        .children(reference.title === "" ? workflowReferenceLabel(reference) : reference.title),
      h.p
        .class("flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground")
        .children(
          WorkflowReferenceMark(h, reference),
          h.span.children(reference.kind),
          reference.state === null
            ? null
            : [h.span.attr("aria-hidden", "true").children("·"), h.span.children(reference.state)],
        ),
      reference.url === null
        ? null
        : LinkButton(h, {
            href: reference.url,
            variant: "outline",
            size: "sm",
            external: true,
          }).children(m(msg("Open")), LucideIcon(h, ExternalLink, { size: 14 })),
    );
  },
});
