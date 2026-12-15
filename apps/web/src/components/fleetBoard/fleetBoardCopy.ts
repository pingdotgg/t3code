import type { ThreadStatusState } from "@t3tools/shared/threadStatus";
import { mSource, msg, part, plural, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { formatRelativeElapsed } from "../../timestampFormat";
import type {
  FleetAttentionReason,
  FleetBoardMode,
  FleetCard,
  FleetColumn,
  FleetDeliveryStage,
  FleetPullRequestStatus,
} from "./fleetBoard.logic";

export const MODE_LABELS: Record<FleetBoardMode, string | Msg> = {
  hybrid: msg({
    context: "fleet board layout: Needs you list, inspector and flow columns",
  })`Hybrid`,
  kanban: msg({ context: "fleet board layout: one card column per stage" })`Kanban`,
  table: msg({ context: "fleet board layout: dense rows" })`Table`,
};

export const COLUMN_LABELS: Record<FleetColumn, string | Msg> = {
  working: msg({ context: "fleet board column of threads still coding" })`Working`,
  review: msg("Waiting & CI"),
  shipping: msg("Ready & merged"),
  done: msg("Completed / idle"),
};

export const STAGE_LABELS: Record<FleetDeliveryStage, string | Msg> = {
  1: msg({ context: "delivery stage: the agent is writing code" })`Coding`,
  2: msg({ context: "delivery stage: checks, review or subagents running" })`Verifying`,
  3: msg("Ready to land"),
  4: msg({ context: "delivery stage: pull requests merged, thread still active" })`Merged`,
  5: msg({ context: "delivery stage: work finished" })`Complete`,
};

export const STATE_LABELS: Record<ThreadStatusState | "hanging", string | Msg> = {
  needs_you: msg({ context: "thread state" })`Needs you`,
  working: msg({ context: "thread state" })`Working`,
  waiting: msg({ context: "thread state" })`Waiting`,
  failed: msg({ context: "thread state" })`Failed`,
  stopped: msg({ context: "thread state" })`Stopped`,
  idle: msg({ context: "thread state" })`Idle`,
  hanging: msg({ context: "thread state: working but silent for a long time" })`Hanging`,
};

export const ATTENTION_LABELS: Record<FleetAttentionReason, string | Msg> = {
  approval: msg({ context: "a thread waits for the user's approval" })`Approval`,
  question: msg({ context: "a thread asked the user a question" })`Question`,
  sign_in: msg({ context: "a thread needs the user to sign in" })`Sign-in`,
  guest_request: msg({ context: "guest messages wait for the owner" })`Guests`,
  hanging: msg({ context: "thread state: working but silent for a long time" })`Hanging`,
  hanging_child: msg("Hanging subagent"),
  failed: msg({ context: "a thread's run failed" })`Failed`,
  pr_failing: msg("Checks failing"),
  pr_conflicting: msg({ context: "a pull request has merge conflicts" })`Conflicts`,
};

export const PULL_REQUEST_STATUS_LABELS: Record<FleetPullRequestStatus, string | Msg> = {
  draft: msg({ context: "pull request state" })`Draft`,
  merged: msg({ context: "pull request state" })`Merged`,
  closed: msg({ context: "pull request state" })`Closed`,
  conflicting: msg({ context: "a pull request has merge conflicts" })`Conflicts`,
  failing: msg("Checks failing"),
  pending: msg("Checks pending"),
  changes_requested: msg("Changes requested"),
  ready: msg({ context: "pull request is green and can be merged" })`Ready`,
  open: msg({ context: "pull request state" })`Open`,
};

/** "40m", "1h 42m": how long a thread has been silent, to the minute. */
export function silentForLabel(silentMs: number, resolve: MessageResolver = mSource): string {
  const minutes = Math.floor(silentMs / 60_000);
  if (minutes < 60) return formatRelativeElapsed(silentMs, resolve).value;
  return resolve(
    msg({ context: "a length of time in hours and minutes, abbreviated" })`${{
      hours: Math.floor(minutes / 60),
    }}h ${{ minutes: minutes % 60 }}m`,
  );
}

/** One line saying what the user is needed for, with the facts that make it concrete. */
export function attentionDetail(
  card: FleetCard,
  reason: FleetAttentionReason,
  resolve: MessageResolver = mSource,
): string {
  switch (reason) {
    case "approval":
      return resolve(msg("Waiting for your approval"));
    case "question":
      return resolve(msg("Asked you a question"));
    case "sign_in":
      return resolve(msg("Needs you to sign in again"));
    case "guest_request": {
      const count = card.thread.pendingGuestMessageCount ?? 0;
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} guest message waits for you`,
            other: part`${{ count }} guest messages wait for you`,
          },
        )}`,
      );
    }
    case "hanging":
      return resolve(
        msg`Working, but silent for ${{ duration: silentForLabel(card.digest.silentMs ?? 0, resolve) }}`,
      );
    case "hanging_child": {
      const child = card.children.find((candidate) => candidate.stalled);
      return resolve(
        msg`Subagent ${{ title: child?.thread.title ?? "" }} silent for ${{ duration: silentForLabel(child?.silentMs ?? 0, resolve) }}`,
      );
    }
    case "failed":
      return card.thread.runtime?.lastError
        ? resolve(msg`The run failed: ${{ error: card.thread.runtime.lastError }}`)
        : resolve(msg("The run failed"));
    case "pr_failing":
      return resolve(
        msg`${{ pullRequest: card.openPullRequests.find((pullRequest) => pullRequest.checks === "failing")?.label ?? "" }} checks failing`,
      );
    case "pr_conflicting":
      return resolve(
        msg`${{ pullRequest: card.openPullRequests.find((pullRequest) => pullRequest.conflicting)?.label ?? "" }} has merge conflicts`,
      );
  }
}
