import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { branchChangesStatusRevision } from "@t3tools/client-runtime/state/revisionedQuery";
import { repositorySectionSummary } from "@t3tools/client-runtime/state/thread-repositories";
import { EditorId } from "@t3tools/contracts/editor";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitStackedAction, type VcsStatusResult } from "@t3tools/contracts/git";
import { type ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { ChevronDown, ChevronRight, PinOff } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { LiveServerConfig } from "../../../queries/LiveServerConfig.ts";
import { commitDialogStatus, LiveVcsStatus } from "../../../queries/LiveVcsStatus.ts";
import * as ThreadApi from "../../../services/ThreadApi.ts";
import { PlainButton, Toast, Tooltip } from "../../../ui/index.ts";
import { icon, LABEL, ROW, TONE_MUTED } from "../detailsStyles.ts";
import * as DiffQueries from "../../panel/diffQueries.ts";
import { resolveChanges, VcsChanges } from "../vcs.ts";
import { type BranchChangesContext, changesRow, loadBranchChanges } from "./changesRow.ts";
import { accessOf, canCreateFeatureBranch, GetGitAccess, type GitAccess } from "../gitAccess.ts";
import { gitActionsControl, pendingDefaultBranchDialog } from "../gitActionViews.ts";
import {
  FailedCommits,
  failedCommitKey,
  forgetLandedCommit,
  reopenedCommit,
} from "../failedCommits.ts";
import {
  changedFileTarget,
  editorUnavailableToast,
  ExpireGitSuccess,
  featureBranchRefused,
  gitControlFields,
  gitFailureToast,
  threadToastScope,
  gitRunMessages,
  initialGitControl,
  OpenChangedFile,
  openFileMessages,
  planGitRun,
  quickRun,
  RunGitAction,
  type GitRun,
} from "../gitRun.ts";

// apps/web ThreadRepositorySections' RepositorySection: one repository's branch, and, expanded, its
// git actions, its Changes row and the way to take a pinned one off the thread.

const CommitDialog = Component.lazy("CommitDialog", () =>
  import("../../panel/CommitDialog.ts").then((module) => module.CommitDialog),
);
const PublishRepositoryDialog = Component.lazy("PublishRepositoryDialog", () =>
  import("../PublishRepositoryDialog.ts").then((module) => module.PublishRepositoryDialog),
);

const QuickAction = Schema.Union([GitStackedAction, Schema.Literals(["pull", "publish"])]);
const MenuAction = Schema.Literals(["commit", "push", "create_pr"]);

export const RepositoryRowProps = Schema.Struct({
  environmentId: EnvironmentId,
  /** Null for a new-thread draft, whose git actions belong to no thread yet. */
  threadId: Schema.NullOr(ThreadId),
  /** The repository's path, which names the section. */
  sectionKey: Schema.String,
  name: Schema.String,
  cwd: Schema.String,
  expanded: Schema.Boolean,
  /** A repository the user added; one the thread changed stays while the thread has it. */
  removable: Schema.Boolean,
  /** Past the first few, shown only after "Show N more". */
  overflow: Schema.Boolean,
  showActions: Schema.Boolean,
  /** A Changes row that opens this repository's diff. */
  showChanges: Schema.Boolean,
  /** apps/web's workspace mutation id: a move reads the Changes totals again. */
  workspaceRevision: Schema.NullOr(Schema.String),
  /** The editor picked last in the card. */
  editor: Schema.NullOr(EditorId),
});

export const RepositoryRowMessage = UiSchema.TaggedEnum({
  PressedHeader: {},
  PressedRemove: {},
  RequestedGitMenu: { open: Schema.Boolean },
  PressedQuickAction: { action: QuickAction },
  PickedGitAction: { action: MenuAction },
  ClosedCommitDialog: {},
  PressedRetryCommitFiles: {},
  RequestedCommit: {
    message: Schema.String,
    featureBranch: Schema.Boolean,
    filePaths: Schema.NullOr(Schema.Array(Schema.String)),
    excluded: Schema.Array(Schema.String),
  },
  RequestedOpenChangedFile: { path: Schema.String },
  PressedPublishRepository: {},
  ClosedPublishDialog: {},
  ReceivedStatus: {},
  ChangedWorkspaceRevision: { revision: Schema.NullOr(Schema.String) },
  LoadedBranchChanges: { changes: Schema.NullOr(VcsChanges) },
  PressedChanges: {},
  PressedAbortDefaultBranch: {},
  PressedContinueDefaultBranch: { featureBranch: Schema.Boolean },
  ...gitRunMessages,
  ...openFileMessages,
});
type RepositoryRowMessage = typeof RepositoryRowMessage.Type;

export const RepositoryRowEvents = UiSchema.TaggedEnum({
  Toggled: { key: Schema.String },
  Removed: { key: Schema.String },
  FailedAction: { message: Schema.String },
  /** apps/web: this repository's uncommitted changes, or its branch against a base. */
  RequestedOpenChanges: {
    repositoryPath: Schema.String,
    scope: Schema.Literals(["branch", "unstaged"]),
  },
});

class RefreshRepositoryStatus extends Command.Service<RefreshRepositoryStatus>()(
  "t3/thread/details/RefreshRepositoryStatus",
  { args: { cwd: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ cwd }) => api.refreshVcsStatus(cwd).pipe(Effect.as(Component.noop));
    }),
  );
}

/** The branch diff is slow on a big branch, so it fills the Changes totals in after status. */
export class LoadRepositoryChanges extends Command.Service<LoadRepositoryChanges>()(
  "t3/thread/details/LoadRepositoryChanges",
  {
    args: {
      environmentId: EnvironmentId,
      cwd: Schema.String,
      threadId: Schema.NullOr(ThreadId),
      repositoryPath: Schema.String,
      fresh: Schema.optional(Schema.Boolean),
    },
    success: RepositoryRowMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<BranchChangesContext>();
      return (input) =>
        loadBranchChanges(input).pipe(
          Effect.provideContext(context),
          Effect.map((changes) => RepositoryRowMessage.LoadedBranchChanges({ changes })),
        );
    }),
  );
}

type H = Html.H<RepositoryRowMessage>;

const RowModel = Schema.Struct({
  menuOpen: Schema.Boolean,
  branchChanges: Schema.NullOr(VcsChanges),
  /** The status revision the Changes totals were read at. */
  branchChangesRevision: Schema.NullOr(Schema.String),
  branchChangesWorkspace: Schema.NullOr(Schema.String),
  ...gitControlFields,
});
type RowModel = typeof RowModel.Type;
type RowStep = Component.Update<
  RowModel,
  RepositoryRowMessage,
  typeof RepositoryRowEvents.Type,
  typeof RepositoryRowProps.Type
> & {
  readonly queries: {
    readonly status: AsyncResult.AsyncResult<VcsStatusResult, unknown>;
    readonly remoteStatus: AsyncResult.AsyncResult<VcsStatusResult, unknown>;
    readonly access: AsyncResult.AsyncResult<GitAccess, unknown>;
    readonly config: AsyncResult.AsyncResult<ServerConfig, never>;
  };
};

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
  Option.getOrNull(AsyncResult.value(result));

/** The expanded row's full status once it arrives, else the local one every row reads. */
const statusResultOf = <A, E>(queries: {
  readonly status: AsyncResult.AsyncResult<A, E>;
  readonly remoteStatus: AsyncResult.AsyncResult<A, E>;
}): AsyncResult.AsyncResult<A, E> =>
  AsyncResult.isSuccess(queries.remoteStatus) ? queries.remoteStatus : queries.status;

/** apps/web runGitActionWithToast, as the details card runs its own folder's. */
function requestGit($: RowStep, patch: Partial<RowModel>, run: GitRun, skipPrompt: boolean) {
  const plan = planGitRun({
    status: valueOf(statusResultOf($.queries)),
    access: accessOf($.queries.access),
    running: $.model.gitProgress !== null,
    run,
    skipPrompt,
  });
  switch (plan._tag) {
    case "Skip":
      return $.evolve({ ...patch, commitInFlight: null });
    case "Confirm":
      return $.evolve({ ...patch, pendingDefaultBranch: plan.pending });
    case "Start":
      return $.evolve({ ...patch, gitProgress: plan.progress, gitSuccess: null }).run(
        RunGitAction.make({ cwd: $.props.cwd, threadId: $.props.threadId, run }),
      );
  }
}

export const RepositoryRow = Html.component({
  name: "ThreadDetailsRepository",
  props: RepositoryRowProps,
  model: RowModel,
  message: RepositoryRowMessage,
  events: RepositoryRowEvents,
  reads: {
    i18n: I18n,
    failedCommit: {
      provider: FailedCommits,
      select: (_model, props) => failedCommitKey(props.environmentId, props.cwd),
    },
  },
  queries: {
    // apps/web: local status only, since a remote read for every listed repository would fetch
    // on a timer; an expanded row's actions read the remote too, and that status is shown then.
    status: {
      query: LiveVcsStatus,
      args: ({ props }) => ({
        environmentId: props.environmentId,
        cwd: props.cwd,
        includeRemote: false,
      }),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? RepositoryRowMessage.ReceivedStatus() : undefined,
    },
    remoteStatus: {
      query: LiveVcsStatus,
      args: ({ props }) =>
        props.expanded && props.showActions
          ? { environmentId: props.environmentId, cwd: props.cwd }
          : undefined,
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? RepositoryRowMessage.ReceivedStatus() : undefined,
    },
    // As apps/web: only the open commit dialog reads the file list.
    commitFiles: {
      queryMany: LiveVcsStatus,
      args: ({ props, model }) =>
        model.commitOpen
          ? [
              {
                environmentId: props.environmentId,
                cwd: props.cwd,
                withFiles: true,
                attempt: model.commitFilesAttempt,
              },
            ]
          : [],
      restore: false,
    },
    access: {
      query: GetGitAccess,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
  },
  restore: () => initialRow(null),
})
  .make({
    init: ($) => initialRow($.props.workspaceRevision),
    subscriptions: ({ props }) => [
      // As apps/web, whose Changes row mounts with the expanded body: reads start on expand.
      props.expanded &&
        props.showChanges &&
        Subscription.make("changes-shown", Stream.succeed(RepositoryRowMessage.ReceivedStatus())),
      Subscription.make("workspace-revision", [props.workspaceRevision], ([revision]) =>
        Stream.succeed(RepositoryRowMessage.ChangedWorkspaceRevision({ revision })),
      ),
    ],
    update: {
      // Only a shown Changes row reads the branch diff, once per status revision.
      ReceivedStatus: ($) => {
        const status = valueOf(statusResultOf($.queries));
        if (status === null || !status.isRepo || !$.props.showChanges || !$.props.expanded) {
          return $;
        }
        const revision = branchChangesStatusRevision(status) ?? null;
        return revision === $.model.branchChangesRevision
          ? $
          : $.evolve({ branchChangesRevision: revision }).run(loadChanges($.props, false));
      },
      ChangedWorkspaceRevision: ($, { revision }) => {
        if (revision === $.model.branchChangesWorkspace) return $;
        const next = $.evolve({ branchChangesWorkspace: revision });
        return $.model.branchChangesRevision === null ? next : next.run(loadChanges($.props, true));
      },
      LoadedBranchChanges: ($, { changes }) =>
        changes === null ? $ : $.evolve({ branchChanges: changes }),
      PressedChanges: ($) => {
        const status = valueOf(statusResultOf($.queries));
        const changes = status === null ? null : resolveChanges(status, $.model.branchChanges);
        return $.emit(
          RepositoryRowEvents.RequestedOpenChanges({
            repositoryPath: $.props.sectionKey,
            scope: changes?.baseRef === null ? "unstaged" : "branch",
          }),
        );
      },
      PressedHeader: ($) =>
        $.evolve({ menuOpen: false }).emit(
          RepositoryRowEvents.Toggled({ key: $.props.sectionKey }),
        ),
      PressedRemove: ($) => $.emit(RepositoryRowEvents.Removed({ key: $.props.sectionKey })),
      RequestedGitMenu: ($, { open }) => $.evolve({ menuOpen: open }),
      PressedQuickAction: ($, { action }) =>
        action === "publish"
          ? $.evolve({ publishOpen: true })
          : requestGit($, {}, quickRun(action), false),
      PickedGitAction: ($, { action }) =>
        action === "commit"
          ? $.evolve({ menuOpen: false, commitOpen: true })
          : requestGit($, { menuOpen: false }, quickRun(action), false),
      // apps/web's closeCommitDialog: a cancelled dialog forgets the failed commit.
      ClosedCommitDialog: ($) => {
        const step = $.evolve({ commitOpen: false });
        return $.reads.failedCommit === null
          ? step
          : step.run(FailedCommits.set(failedCommitKey($.props.environmentId, $.props.cwd), null));
      },
      PressedRetryCommitFiles: ($) =>
        $.evolve({ commitFilesAttempt: $.model.commitFilesAttempt + 1 }),
      RequestedCommit: ($, { message, featureBranch, filePaths, excluded }) => {
        const step = requestGit(
          $,
          { commitOpen: false, commitInFlight: message },
          {
            action: "commit",
            commitMessage: message,
            featureBranch,
            expectedBranch: null,
            filePaths,
          },
          featureBranch,
        );
        const kept = message.length > 0 || excluded.length > 0 ? { message, excluded } : null;
        return kept === null && $.reads.failedCommit === null
          ? step
          : step.run(FailedCommits.set(failedCommitKey($.props.environmentId, $.props.cwd), kept));
      },
      RequestedOpenChangedFile: ($, { path }) => {
        const target = changedFileTarget({
          root: valueOf(statusResultOf($.queries))?.workingTree.rootPath ?? null,
          path,
          editors: valueOf($.queries.config)?.availableEditors ?? [],
          picked: $.props.editor,
        });
        return target === null
          ? $.send(Toast.Owner, editorUnavailableToast(messagesFor($.reads.i18n.locale)))
          : $.run(OpenChangedFile.make(target));
      },
      OpenedChangedFile: ($) => $,
      FailedOpenChangedFile: ($, { message }) =>
        $.emit(RepositoryRowEvents.FailedAction({ message })),
      PressedPublishRepository: ($) => $.evolve({ menuOpen: false, publishOpen: true }),
      ClosedPublishDialog: ($) => $.evolve({ publishOpen: false }),
      PressedAbortDefaultBranch: ($) => $.evolve({ pendingDefaultBranch: null }),
      PressedContinueDefaultBranch: ($, { featureBranch }) => {
        const pending = $.model.pendingDefaultBranch;
        if (pending === null) return $;
        if (
          featureBranch &&
          featureBranchRefused(
            pending,
            valueOf(statusResultOf($.queries)),
            accessOf($.queries.access),
            $.props.threadId,
            messagesFor($.reads.i18n.locale),
          )
        ) {
          return $;
        }
        return requestGit(
          $,
          { pendingDefaultBranch: null },
          { ...pending.run, featureBranch, expectedBranch: pending.branch },
          true,
        );
      },
      ProgressedGitAction: ($, { progress }) => $.evolve({ gitProgress: progress }),
      SucceededGitAction: ($, { success }) => {
        const id = $.model.gitSuccessId + 1;
        return $.evolve({
          gitProgress: null,
          gitSuccess: success,
          gitSuccessId: id,
          commitInFlight: null,
        }).run(
          ExpireGitSuccess.make({ id }),
          RefreshRepositoryStatus.make({ cwd: $.props.cwd }),
          ...forgetLandedCommit(
            $.model.commitInFlight,
            $.reads.failedCommit,
            failedCommitKey($.props.environmentId, $.props.cwd),
          ),
        );
      },
      // As apps/web: a failed commit's message and left-out files wait in the dialog.
      FailedGitAction: ($, { pull, message }) => {
        const step = $.evolve({
          gitProgress: null,
          commitInFlight: null,
        });
        const toast = gitFailureToast(messagesFor($.reads.i18n.locale), $.props.cwd, pull, message);
        const scope = threadToastScope($.props.environmentId, $.props.threadId);
        return scope === null
          ? step.send(Toast.Owner, Toast.add(toast))
          : step.send(Toast.ScopedOwner, Toast.addScoped(scope, toast));
      },
      ExpiredGitSuccess: ($, { id }) =>
        id === $.model.gitSuccessId ? $.evolve({ gitSuccess: null }) : $,
      PressedCancelGitAction: ($) =>
        $.model.gitProgress?.cancellable === true
          ? $.evolve({ gitProgress: null, commitInFlight: null }).run(
              Command.interrupt(RunGitAction),
              RefreshRepositoryStatus.make({ cwd: $.props.cwd }),
            )
          : $,
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const result = statusResultOf(h.queries);
      const status = valueOf(result);
      const commitStatus = commitDialogStatus(h.queries.commitFiles, status);
      const access = accessOf(h.queries.access);
      const summary = repositorySectionSummary(status);
      const bodyId = `thread-repository-${props.sectionKey}`;
      const showChanges = props.showChanges && summary?.isRepository === true;
      // With no git actions, no Changes row and nothing to remove, the row has no body to open.
      const expandable = props.showActions || props.removable || showChanges;
      const expanded = props.expanded && expandable;
      const detail =
        summary === null
          ? Option.match(AsyncResult.error(result), {
              onNone: () => "",
              onSome: (error) => error.message,
            })
          : !summary.isRepository
            ? m(msg("Not a Git repository"))
            : (summary.branch ?? m(msg("Detached HEAD")));
      const detailDir = summary?.isRepository === true && summary.branch !== null ? "ltr" : "auto";
      return h.div
        .attr("role", "group")
        .attr("aria-label", m(msg`Repository ${{ name: props.name }}`))
        .attr("data-thread-details-repository-overflow", props.overflow ? "true" : undefined)
        .class("flex flex-col")
        .children(
          // apps/web: hovering the row shows its name and the whole branch the row truncates.
          Tooltip.Trigger(h, {
            key: "row",
            side: "left",
            // Rows sit 8px inside the card; clear its edge instead of overlapping it.
            sideOffset: 16,
            describesTrigger: expandable,
            label: h.span
              .class("flex flex-col gap-0.5")
              .children(
                h.span
                  .attr("dir", textDirection(props.name))
                  .class("font-medium")
                  .children(props.name),
                detail !== "" &&
                  h.span.attr("dir", detailDir).class("text-muted-foreground").children(detail),
              ),
            render: (trigger) =>
              (expandable
                ? PlainButton(h, {
                    element: trigger(h.button),
                    onPress: RepositoryRowMessage.PressedHeader(),
                  })
                    .attr("aria-expanded", expanded ? "true" : "false")
                    .attr("aria-controls", expanded ? bodyId : undefined)
                    .class(ROW)
                : // A focusable group as apps/web's, so keyboard users reach the full branch too.
                  trigger(h.button)
                    .attr("type", "button")
                    .attr("role", "group")
                    .attr(
                      "aria-label",
                      detail === ""
                        ? props.name
                        : m(msg`${{ label: props.name }}: ${{ value: detail }}`),
                    )
                    .class(ROW, "cursor-default active:scale-100")
              ).children(
                icon(h, expanded ? ChevronDown : ChevronRight, expandable ? "" : "invisible"),
                h.span
                  .class("flex min-w-0 flex-1 items-baseline gap-1.5")
                  .children(
                    h.span
                      .class("min-w-0 max-w-2/3 truncate", LABEL)
                      .attr("dir", textDirection(props.name))
                      .children(props.name),
                    h.span
                      .attr("dir", detailDir)
                      .class("min-w-0 flex-1 truncate font-normal text-muted-foreground")
                      .children(detail),
                    summary?.isRepository === true &&
                      summary.pullRequest !== null &&
                      h.span
                        .class("ms-auto shrink-0 font-normal text-muted-foreground")
                        .children(`#${summary.pullRequest.number}`),
                  ),
              ),
          }),
          expanded &&
            h.div
              .attr("id", bodyId)
              .class("flex flex-col ps-4")
              .children(
                props.showActions &&
                  status !== null &&
                  status.isRepo &&
                  gitActionsControl(h, m, {
                    key: "git",
                    status,
                    access,
                    progress: model.gitProgress,
                    success: model.gitSuccess,
                    statusFailed: AsyncResult.isFailure(result),
                    open: model.menuOpen,
                    onOpen: () => RepositoryRowMessage.RequestedGitMenu({ open: true }),
                    onClose: () => RepositoryRowMessage.RequestedGitMenu({ open: false }),
                    onQuick: (action) => RepositoryRowMessage.PressedQuickAction({ action }),
                    onPick: (action) => RepositoryRowMessage.PickedGitAction({ action }),
                    onPublish: () => RepositoryRowMessage.PressedPublishRepository(),
                    onCancel: () => RepositoryRowMessage.PressedCancelGitAction(),
                  }),
                showChanges &&
                  status !== null &&
                  changesRow(
                    h,
                    m,
                    resolveChanges(status, model.branchChanges),
                    status,
                    RepositoryRowMessage.PressedChanges(),
                    false,
                  ),
                props.removable && removeRow(h, m(msg("Remove from this thread"))),
              ),
          model.commitOpen &&
            CommitDialog(h, {
              key: "commit",
              props: {
                folderName: props.name,
                branch: commitStatus.status?.refName ?? null,
                isDefaultBranch: commitStatus.status?.isDefaultRef ?? false,
                files: commitStatus.files,
                filesError: commitStatus.error,
                ...reopenedCommit(model.commitInFlight, h.reads.failedCommit),
                canCommit: access.sourceControlWrite,
                canCreateBranch: canCreateFeatureBranch(access, props.threadId),
                canOpenFiles:
                  access.orchestrationOperate &&
                  commitStatus.status?.workingTree.rootPath !== undefined,
              },
              onEmit: (event) =>
                event._tag === "RequestedCommit"
                  ? RepositoryRowMessage.RequestedCommit({
                      message: event.message,
                      featureBranch: event.featureBranch,
                      filePaths: event.filePaths,
                      excluded: event.excluded,
                    })
                  : event._tag === "RequestedOpenFile"
                    ? RepositoryRowMessage.RequestedOpenChangedFile({ path: event.path })
                    : event._tag === "RequestedRetryFiles"
                      ? RepositoryRowMessage.PressedRetryCommitFiles()
                      : RepositoryRowMessage.ClosedCommitDialog(),
            }),
          model.publishOpen &&
            PublishRepositoryDialog(h, {
              key: "publish",
              props: {
                environmentId: props.environmentId,
                cwd: props.cwd,
                offered: valueOf(h.queries.config)?.settings.offeredSourceControlProviders ?? null,
                canPublish: access.sourceControlWrite,
              },
              onEmit: () => RepositoryRowMessage.ClosedPublishDialog(),
            }),
          model.pendingDefaultBranch !== null &&
            pendingDefaultBranchDialog(
              h,
              m,
              model.pendingDefaultBranch,
              status,
              access,
              props.threadId,
              {
                abort: RepositoryRowMessage.PressedAbortDefaultBranch(),
                continue: RepositoryRowMessage.PressedContinueDefaultBranch({
                  featureBranch: false,
                }),
                branch: RepositoryRowMessage.PressedContinueDefaultBranch({ featureBranch: true }),
              },
            ),
        );
    },
  })
  .pipe(
    Component.provide(RunGitAction.layer),
    Component.provide(OpenChangedFile.layer),
    Component.provide(ExpireGitSuccess.layer),
    Component.provide(RefreshRepositoryStatus.layer),
    Component.provide(
      LoadRepositoryChanges.layer.pipe(Layer.provide(DiffQueries.GitDiffQuery.layer)),
    ),
  );

const initialRow = (workspaceRevision: string | null): RowModel => ({
  menuOpen: false,
  branchChanges: null,
  branchChangesRevision: null,
  branchChangesWorkspace: workspaceRevision,
  ...initialGitControl,
});

const loadChanges = (props: typeof RepositoryRowProps.Type, fresh: boolean) =>
  LoadRepositoryChanges.make({
    environmentId: props.environmentId,
    cwd: props.cwd,
    threadId: props.threadId,
    repositoryPath: props.sectionKey,
    ...(fresh ? { fresh: true } : {}),
  });

const removeRow = (h: H, label: string) =>
  PlainButton(h, { onPress: RepositoryRowMessage.PressedRemove() })
    .class(ROW, TONE_MUTED)
    .children(icon(h, PinOff), h.span.class(LABEL).children(label));
