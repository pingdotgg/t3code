import type { SmartCleanupReason } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** Why a row has its outcome, and the one thing to do next. A Ready row has no next step. */
const REASON_COPY: Record<SmartCleanupReason, { readonly why: string; readonly next?: string }> = {
  pull_request_merged: {
    why: msg("The linked pull request merged after your last message."),
  },
  approval: {
    why: msg("The agent waits for your approval."),
    next: msg("Open the thread and approve or deny the request."),
  },
  question: {
    why: msg("The agent asked you a question."),
    next: msg("Open the thread and answer the question."),
  },
  guest_message: {
    why: msg("A guest sent a message that waits for you."),
    next: msg("Open the thread and send or dismiss the guest message."),
  },
  proposed_plan: {
    why: msg("The agent proposed a plan and waits for your decision."),
    next: msg("Open the thread and accept or change the plan."),
  },
  failed: {
    why: msg("The last run failed."),
    next: msg("Open the thread and try again."),
  },
  usage_limit: {
    why: msg("The last run stopped at a usage limit."),
    next: msg("Resume the thread after the limit resets."),
  },
  stopped: {
    why: msg("The last run stopped before it ended."),
    next: msg("Send a message to continue, or settle the thread if the work is not needed."),
  },
  queue_held: {
    why: msg("A queued message waits in this thread and did not start."),
    next: msg("Open the thread and send or remove the queued message."),
  },
  pull_request_closed: {
    why: msg("The linked pull request closed without a merge."),
    next: msg("Check if the change is still needed. Reopen the pull request if it is."),
  },
  checks_failing: {
    why: msg("Checks fail on the linked pull request."),
    next: msg("Ask the agent to fix the failing checks."),
  },
  changes_requested: {
    why: msg("A reviewer requested changes on the linked pull request."),
    next: msg("Ask the agent to address the review."),
  },
  conflicts: {
    why: msg("The linked pull request has conflicts or needs a rebase."),
    next: msg("Ask the agent to rebase the branch."),
  },
  approved: {
    why: msg("The linked pull request is approved."),
    next: msg("Check that the pull request can merge, then merge it."),
  },
  pull_request_draft: {
    why: msg("The linked pull request is a draft."),
    next: msg("Mark it ready for review when the work is ready."),
  },
  protected: {
    why: msg("The linked pull request merged, but you chose to keep this thread active."),
    next: msg("Settle it yourself when you are done with it."),
  },
  running: {
    why: msg("The agent is at work."),
    next: msg("Wait for the run to end."),
  },
  queued: {
    why: msg("A queued message waits to start."),
    next: msg("Wait for it to start. Open the thread if it does not."),
  },
  background_work: {
    why: msg("Background work is still running."),
    next: msg("Wait for the background work to end."),
  },
  pull_request_watch: {
    why: msg("The agent watches the linked pull request."),
    next: msg("Wait for the watch to report, or stop it in the thread."),
  },
  usage_limit_reset: {
    why: msg("The thread resumes when the usage limit resets."),
    next: msg("Wait for the limit to reset."),
  },
  snoozed: {
    why: msg("You snoozed this thread."),
    next: msg("Wait for the snooze to end, or wake the thread."),
  },
  follows_parent: {
    why: msg("This thread is part of other work, so it is not listed as ready."),
    next: msg("Check the work it belongs to."),
  },
  delegated_work: {
    why: msg("A task this thread gave to another machine is not confirmed as done."),
    next: msg("Check that task. Settle it when it is done."),
  },
  pull_request_open: {
    why: msg("The linked pull request is open."),
    next: msg("Wait for review and checks, then merge it."),
  },
  moving: {
    why: msg("A move to another machine is in progress."),
    next: msg("Wait for the move to end."),
  },
  moved: {
    why: msg("This thread moved to another machine."),
    next: msg("Continue the work on that machine."),
  },
  pull_request_unsynced: {
    why: msg("The linked pull request is not synced with its host."),
    next: msg("Check the pull request on its host."),
  },
  pull_request_unverified: {
    why: msg("The linked pull request could not be read."),
    next: msg("Check the pull request again."),
  },
  no_recorded_outcome: {
    why: msg("The run ended. No recorded result proves that the request is done."),
    next: msg("Read the last reply and decide if the request is done."),
  },
  not_started: {
    why: msg("No run started in this thread."),
    next: msg("Send a message to start the work, or settle the thread."),
  },
};

export function smartCleanupReasonCopy(
  reason: SmartCleanupReason,
  resolve: M = mFallback,
): { readonly why: string; readonly next: string | null } {
  const copy = REASON_COPY[reason];
  return { why: resolve(copy.why), next: copy.next === undefined ? null : resolve(copy.next) };
}
