import { type M, msg } from "gt-i18n";

const COUNT = "{count}";
const STATUS = "{status}";
const DETAIL = "{detail}";

/**
 * Copy for Android agent notifications, which native code draws while the app may be closed. Both
 * mobile clients store it in the app's language, and native code fills the `{…}` placeholders.
 * `status.`, `chip.` and `action.` keys end in the English text the relay or native code uses.
 */
export function androidAgentNotificationLabels(m: M) {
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
    "status.line": m(
      msg({
        context: "agent notification line, status then thread or project",
      })`${{ status: STATUS }}: ${{ detail: DETAIL }}`,
    ),
    "action.Open": m(msg({ context: "notification action, opens the thread" })`Open`),
    "action.Approve": m(
      msg({ context: "notification action, opens the approval in the thread" })`Approve`,
    ),
    "action.Answer": m(
      msg({ context: "notification action, opens the question in the thread" })`Answer`,
    ),
    "action.Dismiss": m(msg("Dismiss")),
    "chip.Active": m(msg({ context: "agent notification status chip" })`Active`),
    "chip.Review": m(msg({ context: "agent notification status chip" })`Review`),
    "chip.Failed": status.Failed,
    "chip.Done": status.Done,
    "chip.Working": status.Working,
    "chip.Approve": m(msg({ context: "agent notification status chip" })`Approve`),
    "chip.Answer": m(msg({ context: "agent notification status chip" })`Answer`),
    "chip.Waiting": status.Waiting,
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
