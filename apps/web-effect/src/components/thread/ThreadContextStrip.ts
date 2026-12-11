import { Command, Component, Query, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  EnvironmentId,
  EnvironmentMachineKind,
  IssueState,
  ThreadId,
  ThreadIssueLink,
  ThreadPullRequestLink,
  VcsRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Folder, FolderGit2 } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LiveThreadFacts } from "../../queries/LiveThreadFacts.ts";
import { LiveVcsStatus } from "../../queries/LiveVcsStatus.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as T3Server from "../../services/T3Server.ts";
import { LucideIcon, PlainButton, Separator, Tooltip } from "../../ui/index.ts";
import {
  CollapseContextStripLabels,
  LOCKED_ROW,
  STRIP_CONTROL,
} from "../newThread/contextStripLabels.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";
import { issueLinkKey, linkedIssueState } from "../sidebar/sidebarIssueStates.ts";
import {
  IssueMiniList,
  issueFace,
  issueLabel,
  issueStatePresentation,
  pullRequestFace,
  PullRequestMiniList,
} from "../sidebar/sidebarLinkedItems.ts";
import { pullRequestBadge } from "../sidebar/sidebarPullRequestBadge.ts";
import { BranchMenu } from "./details/BranchMenu.ts";
import { SwitchThreadRefArgs, threadRefSwitcher } from "./details/switchThreadRef.ts";

// apps/web's BranchToolbar on a started thread (Settings → Appearance → Composer context): the
// machine and checkout it runs in, its pull request and linked issues, and its branch.

const ThreadContextStripProps = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** The checkout the thread works in: its worktree, else the project folder. */
  cwd: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  /** The thread's branch, named until git status answers. */
  branch: Schema.NullOr(Schema.String),
  /** apps/web's shouldShowEnvironmentIndicator: set when another machine could run it. */
  machine: Schema.NullOr(
    Schema.Struct({ label: Schema.String, kind: Schema.optional(EnvironmentMachineKind) }),
  ),
  pullRequests: Schema.Array(ThreadPullRequestLink),
  pullRequest: Schema.optional(
    Schema.NullOr(Schema.Struct({ number: Schema.Number, url: Schema.String })),
  ),
  issues: Schema.Array(ThreadIssueLink),
});

const ThreadContextStripMessage = UiSchema.TaggedEnum({
  SwitchedBranch: { ref: VcsRef },
  CreatedBranch: { refName: Schema.String },
  CompletedAction: {},
  FailedAction: { message: Schema.String },
  PressedLinkedItems: {},
  PressedPullRequest: { url: Schema.String },
});

type StripMessage = typeof ThreadContextStripMessage.Type;

export const ThreadContextStripEvents = UiSchema.TaggedEnum({
  /** The Linked items tab, which lists the thread's pull requests and issues. */
  RequestedOpenLinkedItems: {},
  RequestedOpenPullRequest: { url: Schema.String },
  FailedAction: { message: Schema.String },
});

/** Each linked issue's live state by `issueLinkKey`; one that can't be read is left out. */
class LinkedIssueStates extends Query.Service<LinkedIssueStates>()(
  "t3/thread/strip/LinkedIssueStates",
  {
    args: { environmentId: EnvironmentId, issues: Schema.Array(ThreadIssueLink) },
    success: Schema.Record(Schema.String, IssueState),
    staleTime: "60 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ environmentId, issues }) =>
        Effect.forEach(
          issues,
          (link) =>
            api
              .issueDetail({
                environmentId,
                projectId: link.projectId,
                tracker: link.tracker,
                host: link.host,
                scope: link.scope,
                key: link.key,
              })
              .pipe(
                Effect.map((detail): ReadonlyArray<readonly [string, IssueState]> => [
                  [issueLinkKey({ environmentId, link }), detail.state],
                ]),
                Effect.orElseSucceed(() => []),
              ),
          { concurrency: 4 },
        ).pipe(Effect.map((entries) => Object.fromEntries(entries.flat())));
    }),
  );
}

class SwitchStripRef extends Command.Service<SwitchStripRef>()("t3/thread/strip/SwitchRef", {
  args: SwitchThreadRefArgs.fields,
  success: ThreadContextStripMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      threadRefSwitcher,
      (switchRef) => (args: typeof SwitchThreadRefArgs.Type) =>
        switchRef(args).pipe(
          Effect.match({
            onSuccess: () => ThreadContextStripMessage.CompletedAction(),
            onFailure: (message) => ThreadContextStripMessage.FailedAction({ message }),
          }),
        ),
    ),
  );
}

class CreateStripRef extends Command.Service<CreateStripRef>()("t3/thread/strip/CreateRef", {
  args: { cwd: Schema.String, refName: Schema.String },
  success: ThreadContextStripMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ cwd, refName }) =>
        server.createVcsRef({ cwd, refName }).pipe(
          Effect.match({
            onSuccess: () => ThreadContextStripMessage.CompletedAction(),
            onFailure: (error) =>
              ThreadContextStripMessage.FailedAction({
                message: T3Server.t3ServerErrorText(error),
              }),
          }),
        );
    }),
  );
}

const BADGE_TOOLTIP = {
  side: "top",
  align: "end",
  variant: "glass",
  popupClass: "w-80 max-w-[calc(100vw-2rem)] text-left whitespace-normal",
} as const;

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
  Option.getOrNull(AsyncResult.value(result));

export const ThreadContextStrip = Html.component({
  name: "ThreadContextStrip",
  props: ThreadContextStripProps,
  model: Schema.Struct({}),
  message: ThreadContextStripMessage,
  events: ThreadContextStripEvents,
  reads: { i18n: I18n },
  queries: {
    vcs: {
      query: LiveVcsStatus,
      args: ({ props }) => ({ environmentId: props.environmentId, cwd: props.cwd }),
      restore: false,
    },
    facts: {
      query: LiveThreadFacts,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
    issueStates: {
      query: LinkedIssueStates,
      args: ({ props }) =>
        props.issues.length === 0
          ? undefined
          : { environmentId: props.environmentId, issues: props.issues },
      restore: false,
    },
  },
})
  .make({
    init: () => ({}),
    update: {
      SwitchedBranch: ($, { ref }) =>
        $.run(
          SwitchStripRef.make({
            threadId: $.props.threadId,
            cwd: $.props.cwd,
            worktreePath: $.props.worktreePath,
            projectCheckoutRoot:
              $.props.worktreePath === null
                ? (valueOf($.queries.vcs)?.workingTree.rootPath ?? null)
                : null,
            ref,
            stopSession: valueOf($.queries.facts)?.canDetach ?? false,
            turnRunning: valueOf($.queries.facts)?.canInterrupt ?? false,
            locale: $.reads.i18n.locale ?? "en",
          }),
        ),
      CreatedBranch: ($, { refName }) => $.run(CreateStripRef.make({ cwd: $.props.cwd, refName })),
      CompletedAction: ($) => $.model,
      FailedAction: ($, { message }) => $.emit(ThreadContextStripEvents.FailedAction({ message })),
      PressedLinkedItems: ($) => $.emit(ThreadContextStripEvents.RequestedOpenLinkedItems()),
      PressedPullRequest: ($, { url }) =>
        $.emit(ThreadContextStripEvents.RequestedOpenPullRequest({ url })),
    },
    view: (h) => {
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const status = valueOf(h.queries.vcs);
      // apps/web's isGitRepo: a repository until git status says otherwise.
      const isRepo = status?.isRepo ?? true;
      if (!isRepo && props.machine === null) return h.div.class("hidden");
      const locked = (key: string, label: string, icon: View.Content<StripMessage>) =>
        Tooltip.Trigger(h, {
          key,
          label,
          render: (tooltip) =>
            tooltip(h.button.attr("type", "button"))
              .class(LOCKED_ROW)
              .children(
                icon,
                h.span
                  .attr("data-composer-label", "")
                  .class("min-w-0 max-w-[240px] group-data-[compact]/composer-context:max-w-0")
                  .children(
                    h.span
                      .attr("data-composer-label-motion", "")
                      .class(
                        "block w-full min-w-0 max-w-[240px] truncate transition-opacity duration-180 ease-drawer motion-reduce:transition-none group-data-[compact]/composer-context:opacity-0",
                      )
                      .children(label),
                  ),
              ),
        });
      // apps/web's resolveLockedWorkspaceLabel.
      const workspace =
        props.worktreePath === null
          ? m(msg("Local checkout"))
          : (props.worktreePath.split(/[\\/]/).findLast(Boolean) ?? m(msg("Worktree")));
      const prBadge = pullRequestBadge(props, m);
      const prUrl = prBadge === null || prBadge.opensList ? null : prBadge.url;
      const prControl =
        prBadge === null
          ? null
          : prUrl === null
            ? PlainButton(h, { onPress: ThreadContextStripMessage.PressedLinkedItems() })
                .attr("aria-label", prBadge.label)
                .class(STRIP_CONTROL, prBadge.tone)
                .children(...pullRequestFace(h, prBadge))
            : h.a
                .attr("href", prUrl)
                .attr("target", "_blank")
                .attr("rel", "noopener noreferrer")
                .attr("aria-label", prBadge.label)
                // A modified or middle click keeps the link's browser meaning.
                .on(
                  "click",
                  ({ button, meta, ctrl, shift, alt }) =>
                    button !== 0 || meta || ctrl || shift || alt
                      ? undefined
                      : ThreadContextStripMessage.PressedPullRequest({ url: prUrl }),
                  { preventDefault: true },
                )
                .class(STRIP_CONTROL, prBadge.tone)
                .children(...pullRequestFace(h, prBadge));
      const issueState = linkedIssueState(
        props.environmentId,
        props.issues,
        valueOf(h.queries.issueStates) ?? {},
      );
      const issuePresentation = issueState === null ? null : issueStatePresentation(issueState);
      return h.div.class("@container/composer-surface -mt-4 px-3 sm:-mt-5 sm:px-5").children(
        h.div
          .attr("data-slot", "composer-context-strip")
          .class(
            "group/composer-context surface-glass relative flex w-full items-center gap-1 overflow-x-clip px-2 pt-2 text-xs font-normal text-muted-foreground",
          )
          .onMount(CollapseContextStripLabels({}))
          .children(
            h.div
              .key("run-context")
              .class("flex min-h-7 min-w-10 flex-1 items-center gap-1 sm:min-h-6")
              .children(
                props.machine !== null &&
                  locked(
                    "machine",
                    props.machine.label,
                    MachineIcon(h, props.machine.kind ?? "server", 12),
                  ),
                props.machine !== null &&
                  isRepo &&
                  Separator(h, { orientation: "vertical" }).class("mx-0.5 h-3.5!"),
                isRepo &&
                  locked(
                    "workspace",
                    workspace,
                    LucideIcon(h, props.worktreePath === null ? Folder : FolderGit2, { size: 12 }),
                  ),
              ),
            h.div
              .key("branch")
              .class("flex min-w-0 items-center justify-end gap-1 @xl/composer-surface:ml-auto")
              .children(
                prBadge !== null &&
                  prControl !== null &&
                  Tooltip.Trigger(h, {
                    ...BADGE_TOOLTIP,
                    key: "pull-request",
                    label: PullRequestMiniList(h, m, props, prBadge.label) ?? prBadge.label,
                    render: (trigger) => trigger(prControl),
                  }),
                props.issues.length > 0 &&
                  Tooltip.Trigger(h, {
                    ...BADGE_TOOLTIP,
                    key: "issues",
                    label: IssueMiniList(h, m, props.issues),
                    render: (trigger) =>
                      trigger(
                        PlainButton(h, {
                          onPress: ThreadContextStripMessage.PressedLinkedItems(),
                        })
                          .attr(
                            "aria-label",
                            issueLabel(m, props.issues, issuePresentation?.label ?? null),
                          )
                          .class(
                            STRIP_CONTROL,
                            "min-w-0 max-w-28 shrink",
                            issuePresentation?.tone ?? "text-muted-foreground",
                          )
                          .children(...issueFace(h, props.issues, issueState)),
                      ),
                  }),
                isRepo &&
                  BranchMenu(h, {
                    key: "branch-menu",
                    props: {
                      cwd: props.cwd,
                      branch: status === null ? props.branch : status.refName,
                      trigger:
                        status === null
                          ? props.branch === null
                            ? "loading"
                            : "name"
                          : status.refName === null
                            ? "detached"
                            : "name",
                      strip: true,
                    },
                    onEmit: (event) =>
                      event._tag === "Switched"
                        ? ThreadContextStripMessage.SwitchedBranch({ ref: event.ref })
                        : ThreadContextStripMessage.CreatedBranch({ refName: event.refName }),
                  }),
              ),
          ),
      );
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(
        LiveVcsStatus.layer,
        LiveThreadFacts.layer,
        LinkedIssueStates.layer,
        SwitchStripRef.layer,
        CreateStripRef.layer,
      ),
    ),
  );
