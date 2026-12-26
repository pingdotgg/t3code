import * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { CircleAlert, FolderGit2, GitBranch, TriangleAlert } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LiveVcsStatus } from "../../queries/LiveVcsStatus.ts";
import { LucideIcon, type LucideIconNode } from "../../ui/index.ts";
import { MiddleTruncate } from "../../ui/MiddleTruncate.ts";
import { formatWorktreePathForDisplay } from "../../lib/worktreeCleanup.ts";

/** apps/web's resolveLocalCheckoutBranchMismatch for a thread that works in the project's folder. */
export const checkedOutElsewhere = (threadBranch: string, currentBranch: string | null) =>
  currentBranch !== null && currentBranch !== "" && currentBranch !== threadBranch;

/**
 * The folder whose live checkout a thread's hover card compares against: only a local thread
 * with a branch can be checked out on another one.
 */
export function branchCheckOf(
  thread: { readonly branch: string | null; readonly worktreePath?: string | null | undefined },
  workspaceRoot: string | undefined,
) {
  return thread.branch && (thread.worktreePath ?? null) === null && workspaceRoot
    ? { cwd: workspaceRoot, branch: thread.branch }
    : null;
}

/**
 * apps/web's withoutRemovedCheckout: live status that says the cwd is not a repository means the
 * checkout was removed. A worktree thread of a project with tracked folders may sit in a plain
 * task folder, which never is one.
 */
export const checkoutRemoved = (
  isRepo: boolean | undefined,
  worktreePath: string | null,
  tracksFolders: boolean,
) => isRepo === false && !(worktreePath !== null && tracksFolders);

const PREVIEW_ROW = "flex min-w-0 items-center gap-2";
const PREVIEW_ICON = "size-3 shrink-0 stroke-muted-foreground";

/**
 * The hover card's checkout rows, as apps/web's SidebarThreadTooltip draws them: branch,
 * worktree, the machine-load note, then the branch warning. Only the open hover card mounts it,
 * so one folder's live status is read at a time, shared with every other reader of it.
 */
export const SidebarPreviewCheckout = Html.component({
  name: "SidebarPreviewCheckout",
  props: Schema.Struct({
    environmentId: EnvironmentId,
    /** The folder the thread works in: its worktree, else its project's. */
    cwd: Schema.NullOr(Schema.String),
    branch: Schema.NullOr(Schema.String),
    worktreePath: Schema.NullOr(Schema.String),
    tracksFolders: Schema.Boolean,
    /** A local thread's branch, which the project's checkout is compared with. */
    comparedBranch: Schema.NullOr(Schema.String),
    hostPressureNote: Schema.NullOr(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { i18n: I18n },
  queries: {
    status: {
      query: LiveVcsStatus,
      args: ({ props }) =>
        props.cwd === null ? undefined : { environmentId: props.environmentId, cwd: props.cwd },
      restore: false,
    },
  },
  restore: false,
})
  .make({
    init: () => null,
    update: () => null,
    view: (h) => {
      const status = Option.getOrNull(AsyncResult.value(h.queries.status));
      const removed = checkoutRemoved(status?.isRepo, h.props.worktreePath, h.props.tracksFolders);
      const branch = removed ? null : h.props.branch;
      const worktreePath = removed ? null : h.props.worktreePath?.trim() || null;
      const m = messagesFor(h.reads.i18n.locale);
      const icon = (node: LucideIconNode) =>
        LucideIcon(h, node, { size: 12 }).attr("class", PREVIEW_ICON);
      const warning = (text: string, node: LucideIconNode) =>
        h.div
          .class("flex min-w-0 items-start gap-2 text-warning")
          .children(
            LucideIcon(h, node, { size: 12 })
              .attr("aria-hidden", "true")
              .attr("class", "mt-0.5 size-3 shrink-0 stroke-current"),
            h.div.class("min-w-0 flex-1 wrap-break-word").children(text),
          );
      const compared = h.props.comparedBranch;
      return h.div.class("contents").children(
        branch &&
          h.div
            .class(PREVIEW_ROW)
            .children(icon(GitBranch), MiddleTruncate(h, branch, { className: "flex" })),
        worktreePath &&
          h.div.class(PREVIEW_ROW).children(
            icon(FolderGit2),
            MiddleTruncate(h, formatWorktreePathForDisplay(worktreePath), {
              className: "flex",
            }),
          ),
        h.props.hostPressureNote !== null && warning(h.props.hostPressureNote, TriangleAlert),
        compared !== null &&
          checkedOutElsewhere(compared, status?.refName ?? null) &&
          warning(m(msg("You're currently checked out on another branch.")), CircleAlert),
      );
    },
  })
  .pipe(Component.provide(LiveVcsStatus.layer));
