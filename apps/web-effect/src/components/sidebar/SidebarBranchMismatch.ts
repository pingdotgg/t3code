import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { CircleAlert } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LiveVcsStatus } from "../../queries/LiveVcsStatus.ts";
import { LucideIcon } from "../../ui/index.ts";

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

// apps/web's SidebarThreadTooltip warning row. Only the open hover card mounts it, so one
// folder's status is read at a time, shared with every other reader of that checkout.
export const SidebarBranchMismatch = Html.component({
  name: "SidebarBranchMismatch",
  props: Schema.Struct({ environmentId: EnvironmentId, cwd: Schema.String, branch: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { i18n: I18n },
  queries: {
    status: {
      query: LiveVcsStatus,
      args: ({ props }) => ({ environmentId: props.environmentId, cwd: props.cwd }),
      restore: false,
    },
  },
  restore: false,
})
  .make({
    init: () => null,
    update: () => null,
    view: (h) => {
      const current = Option.getOrNull(AsyncResult.value(h.queries.status))?.refName ?? null;
      // Hidden, so the card's grid leaves no gap for it.
      if (!checkedOutElsewhere(h.props.branch, current)) return h.div.class("hidden");
      const m = messagesFor(h.reads.i18n.locale);
      return h.div
        .class("flex min-w-0 items-start gap-2 text-warning")
        .children(
          LucideIcon(h, CircleAlert, { size: 12 })
            .attr("aria-hidden", "true")
            .attr("class", "mt-0.5 size-3 shrink-0 stroke-current"),
          h.div
            .class("min-w-0 flex-1 wrap-break-word")
            .children(m(msg("You're currently checked out on another branch."))),
        );
    },
  })
  .pipe(Component.provide(LiveVcsStatus.layer));
