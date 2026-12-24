import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Command from "effect/ui/Command";
import * as UiSchema from "effect/ui/UiSchema";
import { EDITORS, EditorId } from "@t3tools/contracts/editor";
import {
  GitStackedAction,
  type GitActionProgressEvent,
  type VcsStatusResult,
} from "@t3tools/contracts/git";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { joinPath } from "@t3tools/shared/fileLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { nextId } from "../../lib/clientIds.ts";
import { gitCommandErrorDetail } from "@t3tools/client-runtime/errors";
import { failureReason } from "../../lib/failureReason.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { Toast } from "../../ui/index.ts";
import { canCreateFeatureBranch, type GitAccess } from "./gitAccess.ts";
import { GIT_ACTION_SUCCESS_VISIBLE_MS, GitProgress, GitSuccess } from "./gitActionViews.ts";
import { featureBranchUnavailableReason, isDefaultBranchAction } from "./vcs.ts";

// apps/web GitActionsControl's runs, shared by the details card's own folder and each repository
// section, so both start, confirm, report and expire a git action alike.

/** One git run: a stacked action (commit, push, change request) or a pull. */
export const GitRun = Schema.Struct({
  action: Schema.Union([GitStackedAction, Schema.Literal("pull")]),
  /** Empty lets the server write the message. */
  commitMessage: Schema.String,
  featureBranch: Schema.Boolean,
  /** The branch the user confirmed; the server refuses if the checkout moved off it. */
  expectedBranch: Schema.NullOr(Schema.String),
  filePaths: Schema.NullOr(Schema.Array(Schema.String)),
});
export type GitRun = typeof GitRun.Type;

/** apps/web PendingDefaultBranchAction: a push or change request on the default branch, held for a yes. */
export const PendingDefaultBranch = Schema.Struct({
  run: GitRun,
  branch: Schema.String,
  includesCommit: Schema.Boolean,
});
export type PendingDefaultBranch = typeof PendingDefaultBranch.Type;

/** What a git run reports back; each control's own messages include these. */
export const gitRunMessages = {
  /** A git run reported progress; its first report comes as it starts. */
  ProgressedGitAction: { progress: GitProgress },
  SucceededGitAction: { success: GitSuccess },
  FailedGitAction: { pull: Schema.Boolean, message: Schema.String },
  ExpiredGitSuccess: { id: Schema.Number },
  PressedCancelGitAction: {},
};
const GitRunMessage = UiSchema.TaggedEnum(gitRunMessages);
type GitRunMessage = typeof GitRunMessage.Type;

/** The Model fields of one git actions control. */
export const gitControlFields = {
  /** Commit opens the panel's commit dialog, as apps/web's git actions do. */
  commitOpen: Schema.Boolean,
  /** Counts the commit dialog's file reads; Retry reads them again after a failure. */
  commitFilesAttempt: Schema.Number,
  /** The message the commit dialog opens with: a failed commit's, offered again. */
  commitDraft: Schema.String,
  /** The message of the commit in flight, kept until it settles. */
  commitInFlight: Schema.NullOr(Schema.String),
  publishOpen: Schema.Boolean,
  pendingDefaultBranch: Schema.NullOr(PendingDefaultBranch),
  /** The git run in flight, as its last progress report left it. */
  gitProgress: Schema.NullOr(GitProgress),
  gitSuccess: Schema.NullOr(GitSuccess),
  /** Counts successes, so an older one's timer can't end a newer one. */
  gitSuccessId: Schema.Number,
};

export const initialGitControl = {
  commitOpen: false,
  commitFilesAttempt: 0,
  commitDraft: "",
  commitInFlight: null,
  publishOpen: false,
  pendingDefaultBranch: null,
  gitProgress: null,
  gitSuccess: null,
  gitSuccessId: 0,
} as const;

/**
 * apps/web runGitActionWithToast: nothing while one runs or without write access; a push or
 * change request on the default branch waits for the user's yes; anything else starts at once.
 */
export function planGitRun(options: {
  readonly status: VcsStatusResult | null;
  readonly access: GitAccess;
  readonly running: boolean;
  readonly run: GitRun;
  readonly skipPrompt: boolean;
}):
  | { readonly _tag: "Skip" }
  | { readonly _tag: "Confirm"; readonly pending: PendingDefaultBranch }
  | { readonly _tag: "Start"; readonly progress: GitProgress } {
  const { status, run } = options;
  if (!options.access.sourceControlWrite || options.running) return { _tag: "Skip" };
  const branch = status?.refName ?? null;
  const action = run.action;
  if (
    !options.skipPrompt &&
    action !== "pull" &&
    isDefaultBranchAction(action) &&
    !run.featureBranch &&
    status?.isDefaultRef === true &&
    branch !== null
  ) {
    return {
      _tag: "Confirm",
      pending: {
        run,
        branch,
        includesCommit:
          (action === "commit_push" || action === "commit_push_pr") && status.hasWorkingTreeChanges,
      },
    };
  }
  return {
    _tag: "Start",
    progress: {
      label: null,
      hookName: null,
      output: null,
      startedAt: null,
      pull: action === "pull",
      cancellable: isCancellableGitAction(action),
      createdBranch: null,
    },
  };
}

/** apps/web's vcsAction manager: only a push can be stopped part way. */
const isCancellableGitAction = (action: GitRun["action"]) =>
  action === "push" || action === "commit_push";

/** The held action may not continue on a new feature branch. */
export function featureBranchRefused(
  pending: PendingDefaultBranch,
  status: VcsStatusResult | null,
  access: GitAccess,
  threadId: ThreadId | null,
  m: M,
) {
  const action = pending.run.action;
  return (
    !canCreateFeatureBranch(access, threadId) ||
    (action !== "pull" &&
      isDefaultBranchAction(action) &&
      featureBranchUnavailableReason(
        {
          action,
          branch: pending.branch,
          hasWorkingTreeChanges: status?.hasWorkingTreeChanges ?? true,
        },
        m,
      ) !== null)
  );
}

type ProgressFold = {
  readonly label: string | null;
  readonly phaseLabel: string | null;
  readonly hookName: string | null;
  readonly output: string | null;
  readonly phaseStartedAt: number;
  readonly hookStartedAt: number | null;
  readonly cancellable: boolean;
  readonly createdBranch: string | null;
};

const progressOf = (fold: ProgressFold) =>
  GitRunMessage.ProgressedGitAction({
    progress: {
      label: fold.label,
      hookName: fold.hookName,
      output: fold.output,
      startedAt: fold.hookStartedAt ?? fold.phaseStartedAt,
      pull: false,
      cancellable: fold.cancellable,
      createdBranch: fold.createdBranch,
    },
  });

/** client-runtime applyVcsActionProgressEvent, read into the row's progress and outcome. */
function foldProgress(
  fold: ProgressFold,
  event: GitActionProgressEvent,
  now: number,
): readonly [ProgressFold, ReadonlyArray<GitRunMessage>] {
  const next = (state: ProgressFold) => [state, [progressOf(state)]] as const;
  switch (event.kind) {
    case "action_started":
      return next({
        ...fold,
        phaseStartedAt: now,
        hookName: null,
        hookStartedAt: null,
        output: null,
      });
    case "phase_started":
      return next({
        ...fold,
        label: event.label,
        phaseLabel: event.label,
        createdBranch: event.createdBranch ?? fold.createdBranch,
        phaseStartedAt: now,
        hookName: null,
        hookStartedAt: null,
        output: null,
      });
    case "hook_started":
      return next({ ...fold, hookName: event.hookName, hookStartedAt: now, output: null });
    case "hook_output":
      return next({ ...fold, output: event.text });
    case "hook_finished":
      return next({
        ...fold,
        label: fold.phaseLabel,
        hookName: null,
        hookStartedAt: null,
        output: null,
      });
    case "action_finished":
      return [
        fold,
        [
          GitRunMessage.SucceededGitAction({
            success: {
              _tag: "Action",
              title: event.result.toast.title,
              description: event.result.toast.description ?? null,
              createdChangeRequest: event.result.pr.status === "created",
              createdBranch:
                event.result.branch.status === "created" && event.result.branch.name
                  ? event.result.branch.name
                  : null,
            },
          }),
        ],
      ];
    case "action_failed":
      return [fold, [GitRunMessage.FailedGitAction({ pull: false, message: event.message })]];
  }
}

/** apps/web useGitStackedAction and useVcsPullAction: runs one git action, reporting as it goes. */
export class RunGitAction extends Command.Service<RunGitAction>()("t3/thread/RunGitAction", {
  args: { cwd: Schema.String, threadId: Schema.NullOr(ThreadId), run: GitRun },
  success: GitRunMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* T3Rpc.T3Rpc;
      return ({ cwd, threadId, run }) => {
        const pull = run.action === "pull";
        return Stream.unwrap(
          Effect.gen(function* () {
            const startedAt = yield* Clock.currentTimeMillis;
            const started = Stream.succeed(
              GitRunMessage.ProgressedGitAction({
                progress: {
                  label: null,
                  hookName: null,
                  output: null,
                  startedAt,
                  pull,
                  cancellable: isCancellableGitAction(run.action),
                  createdBranch: null,
                },
              }),
            );
            const client = yield* rpc.client;
            const action = run.action;
            if (action === "pull") {
              return Stream.concat(
                started,
                Stream.fromEffect(
                  client[WS_METHODS.vcsPull]({ cwd }).pipe(
                    Effect.map((result) =>
                      GitRunMessage.SucceededGitAction({
                        success: {
                          _tag: "Pull",
                          pulled: result.status === "pulled",
                          refName: result.refName,
                          upstreamRef: result.upstreamRef,
                        },
                      }),
                    ),
                  ),
                ),
              );
            }
            const actionId = yield* nextId("git-action");
            let ended = false;
            const events = client[WS_METHODS.gitRunStackedAction]({
              actionId,
              cwd,
              action,
              ...(run.commitMessage.length > 0 ? { commitMessage: run.commitMessage } : {}),
              ...(run.featureBranch ? { featureBranch: true } : {}),
              ...(run.expectedBranch === null ? {} : { expectedBranch: run.expectedBranch }),
              ...(run.filePaths === null || run.filePaths.length === 0
                ? {}
                : { filePaths: run.filePaths }),
              ...(threadId === null ? {} : { threadId }),
            }).pipe(
              Stream.filter((event) => event.actionId === actionId),
              Stream.takeUntil(
                (event) => event.kind === "action_finished" || event.kind === "action_failed",
              ),
              Stream.tap((event) =>
                Effect.sync(() => {
                  if (event.kind === "action_finished" || event.kind === "action_failed") {
                    ended = true;
                  }
                }),
              ),
              Stream.mapEffect((event) =>
                Effect.map(Clock.currentTimeMillis, (now) => [event, now] as const),
              ),
              Stream.mapAccum(
                (): ProgressFold => ({
                  label: null,
                  phaseLabel: null,
                  hookName: null,
                  output: null,
                  phaseStartedAt: startedAt,
                  hookStartedAt: null,
                  cancellable: isCancellableGitAction(action),
                  createdBranch: null,
                }),
                (fold, [event, now]) => foldProgress(fold, event, now),
              ),
            );
            const missingEnd = Stream.suspend(() =>
              ended
                ? Stream.empty
                : Stream.succeed(
                    // An empty message shows apps/web's "An error occurred." fallback.
                    GitRunMessage.FailedGitAction({ pull: false, message: "" }),
                  ),
            );
            return Stream.concat(Stream.concat(started, events), missingEnd);
          }),
        ).pipe(
          Stream.catch((cause) =>
            Stream.succeed(
              GitRunMessage.FailedGitAction({
                pull,
                message: gitFailureMessage(cause),
              }),
            ),
          ),
        );
      };
    }),
  );
}

/** Ends the inline success after apps/web's GIT_ACTION_SUCCESS_VISIBLE_MS. */
export class ExpireGitSuccess extends Command.Service<ExpireGitSuccess>()(
  "t3/thread/ExpireGitSuccess",
  {
    args: { id: Schema.Number },
    success: GitRunMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ id }) =>
      Effect.sleep(GIT_ACTION_SUCCESS_VISIBLE_MS).pipe(
        Effect.as(GitRunMessage.ExpiredGitSuccess({ id })),
      ),
    ),
  );
}

export const quickRun = (action: GitRun["action"]): GitRun => ({
  action,
  commitMessage: "",
  featureBranch: false,
  expectedBranch: null,
  filePaths: null,
});

/** A toast clamps to a few lines: a Git failure shows its detail and reason, not its folder. */
export const gitFailureMessage = (cause: unknown) =>
  gitCommandErrorDetail(cause) ?? failureReason(cause);

export const gitFailureToast = (
  m: M,
  cwd: string,
  pull: boolean,
  message: string,
): Toast.ToastInput => ({
  id: `git-action-failed:${cwd}`,
  variant: "error",
  title: pull ? m(msg("Pull failed")) : m(msg("Action failed")),
  description: message.length > 0 ? message : m(msg("An error occurred.")),
  timeout: 0,
});

/** apps/web tags git toasts with the thread (`data.threadRef`): they show only while it's open. */
export const threadToastScope = (environmentId: EnvironmentId, threadId: ThreadId | null) =>
  threadId === null ? null : scopedThreadKey({ environmentId, threadId });

/** apps/web preferred editor: the last one picked while the server still offers it, else the first in EDITORS order. */
export const preferredEditor = (editors: ReadonlyArray<EditorId>, picked: EditorId | null) =>
  picked !== null && editors.includes(picked)
    ? picked
    : (EDITORS.find((entry) => editors.includes(entry.id))?.id ?? null);

/** Where a commit dialog's changed file opens, or null when no editor or working tree is known. */
export function changedFileTarget(options: {
  readonly root: string | null;
  readonly path: string;
  readonly editors: ReadonlyArray<EditorId>;
  readonly picked: EditorId | null;
}) {
  const editor = preferredEditor(options.editors, options.picked);
  const root = options.root;
  return root === null || editor === null
    ? null
    : { editor, path: joinPath(root, options.path, isWindowsAbsolutePath(root) ? "\\" : "/") };
}

export const editorUnavailableToast = (m: M) =>
  Toast.add({
    id: "git-open-file",
    variant: "error",
    title: m(msg("Editor opening is unavailable.")),
  });

export const openFileMessages = {
  OpenedChangedFile: {},
  FailedOpenChangedFile: { message: Schema.String },
};
const OpenFileMessage = UiSchema.TaggedEnum(openFileMessages);

/** Opens a commit dialog's changed file in the editor. */
export class OpenChangedFile extends Command.Service<OpenChangedFile>()(
  "t3/thread/OpenChangedFile",
  { args: { editor: EditorId, path: Schema.String }, success: OpenFileMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ editor, path }) =>
        api.openInEditor({ cwd: path, editor, exactPath: true }).pipe(
          Effect.match({
            onSuccess: () => OpenFileMessage.OpenedChangedFile(),
            onFailure: (error) =>
              OpenFileMessage.FailedOpenChangedFile({
                message: `${error.message}: ${String(error.cause)}`,
              }),
          }),
        );
    }),
  );
}
