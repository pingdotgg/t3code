import { type M, msg } from "gt-i18n";

/**
 * Android renders agent notifications natively while the app may be closed, so JS resolves the
 * labels in the app's language and hands them to both native modules. Count templates keep the
 * `{count}` placeholder for native code to fill.
 */
export interface AndroidAgentNotificationLabels {
  readonly "channel.alerts": string;
  readonly "channel.activity": string;
  readonly "channel.updates": string;
  readonly "channel.updatesDescription": string;
  readonly "status.Connecting": string;
  readonly "status.Working": string;
  readonly "status.Approval": string;
  readonly "status.Input": string;
  readonly "status.Waiting": string;
  readonly "status.Done": string;
  readonly "status.Failed": string;
  readonly "action.open": string;
  readonly "action.approve": string;
  readonly "action.answer": string;
  readonly "action.dismiss": string;
  readonly "chip.active": string;
  readonly "chip.review": string;
  readonly "chip.failed": string;
  readonly "chip.done": string;
  readonly "chip.working": string;
  readonly "chip.approval": string;
  readonly "chip.input": string;
  readonly "chip.waiting": string;
  readonly "summary.agentActivity": string;
  readonly "summary.needsYou": string;
  readonly "summary.needYou": string;
  readonly "summary.failed": string;
  readonly "summary.working": string;
  readonly "summary.finishedFailed": string;
  readonly "summary.allFinished": string;
  readonly "summary.active": string;
  readonly "summary.threads": string;
  readonly "summary.live": string;
  readonly "summary.activeAgent": string;
  readonly "summary.activeAgents": string;
  readonly "summary.needsAttention": string;
  readonly "summary.needAttention": string;
  readonly "summary.agentsFinished": string;
  readonly "summary.agentsNeedAttention": string;
  readonly "summary.workFailed": string;
  readonly "summary.workCompleted": string;
}

const COUNT = "{count}";

export function androidAgentNotificationLabels(m: M): AndroidAgentNotificationLabels {
  const status = {
    Connecting: m(msg({ context: "agent notification status" })`Connecting`),
    Working: m(msg({ context: "agent notification status" })`Working`),
    Approval: m(msg({ context: "agent notification status" })`Approval`),
    Input: m(msg({ context: "agent notification status" })`Input`),
    Waiting: m(msg({ context: "agent notification status" })`Waiting`),
    Done: m(msg({ context: "agent notification status" })`Done`),
    Failed: m(msg({ context: "agent notification status" })`Failed`),
  };
  return {
    "channel.alerts": m(msg("Agent alerts")),
    "channel.activity": m(msg("Ongoing agent activity")),
    "channel.updates": m(msg("Agent updates")),
    "channel.updatesDescription": m(
      msg("Notifications when coding agents need input, approval, or finish a task."),
    ),
    "status.Connecting": status.Connecting,
    "status.Working": status.Working,
    "status.Approval": status.Approval,
    "status.Input": status.Input,
    "status.Waiting": status.Waiting,
    "status.Done": status.Done,
    "status.Failed": status.Failed,
    "action.open": m(msg({ context: "notification action, opens the thread" })`Open`),
    "action.approve": m(
      msg({ context: "notification action, opens the approval in the thread" })`Approve`,
    ),
    "action.answer": m(
      msg({ context: "notification action, opens the question in the thread" })`Answer`,
    ),
    "action.dismiss": m(msg("Dismiss")),
    "chip.active": m(msg("Active")),
    "chip.review": m(msg("Review")),
    "chip.failed": status.Failed,
    "chip.done": status.Done,
    "chip.working": status.Working,
    "chip.approval": m(msg({ context: "agent notification status chip" })`Approve`),
    "chip.input": m(msg({ context: "agent notification status chip" })`Answer`),
    "chip.waiting": status.Waiting,
    "summary.agentActivity": m(msg("Agent activity")),
    "summary.needsYou": m(msg({ context: "agent notification summary" })`1 needs you`),
    "summary.needYou": m(
      msg({ context: "agent notification summary" })`${{ count: COUNT }} need you`,
    ),
    "summary.failed": m(msg({ context: "agent notification summary" })`${{ count: COUNT }} failed`),
    "summary.working": m(
      msg({ context: "agent notification summary" })`${{ count: COUNT }} working`,
    ),
    "summary.finishedFailed": m(
      msg({ context: "agent notification summary" })`Finished, ${{ count: COUNT }} failed`,
    ),
    "summary.allFinished": m(msg({ context: "agent notification summary" })`All finished`),
    "summary.active": m(msg({ context: "agent notification summary" })`${{ count: COUNT }} active`),
    "summary.threads": m(
      msg({ context: "agent notification summary" })`${{ count: COUNT }} threads`,
    ),
    "summary.live": m(msg({ context: "agent notification summary" })`${{ count: COUNT }} live`),
    "summary.activeAgent": m(msg({ context: "agent notification summary" })`1 active agent`),
    "summary.activeAgents": m(
      msg({ context: "agent notification summary" })`${{ count: COUNT }} active agents`,
    ),
    "summary.needsAttention": m(msg({ context: "agent notification summary" })`1 needs attention`),
    "summary.needAttention": m(
      msg({ context: "agent notification summary" })`${{ count: COUNT }} need attention`,
    ),
    "summary.agentsFinished": m(
      msg({ context: "agent notification summary" })`${{ count: COUNT }} agents finished`,
    ),
    "summary.agentsNeedAttention": m(
      msg({ context: "agent notification summary" })`${{ count: COUNT }} agents need attention`,
    ),
    "summary.workFailed": m(msg("Agent work failed")),
    "summary.workCompleted": m(msg("Agent work completed")),
  };
}
