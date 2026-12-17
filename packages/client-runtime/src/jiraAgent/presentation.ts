import {
  type JiraAgentAccount,
  type JiraAgentOverallState,
  type JiraAgentProjectRoute,
  type JiraAgentSessionLink,
  type JiraAgentSessionState,
  type JiraAgentStatus,
  type JiraAgentTestProgress,
  type JiraAgentWizardStep,
  type ServerPublicAccess,
} from "@t3tools/contracts";
import { mFallback, msg, part, plural, type M } from "gt-i18n";

import { publicAccessTunnelStatusText } from "../state/publicAccess.ts";

export const JIRA_AGENT_WIZARD_STEPS: ReadonlyArray<JiraAgentWizardStep> = [
  "account",
  "webhook",
  "routes",
  "test",
];

export function jiraAgentStateLabel(
  status: Pick<JiraAgentStatus, "state" | "blockedBy">,
  resolve: M = mFallback,
): string {
  switch (status.state) {
    case "off":
      return resolve(msg("Off"));
    case "setup-needed":
      return resolve(msg("Set up needed"));
    case "ready":
      return resolve(msg("Ready"));
    case "needs-reconnect":
      return resolve(msg("Needs reconnect"));
    case "blocked":
      return status.blockedBy === null
        ? resolve(msg("Blocked by policy"))
        : resolve(msg`Blocked by ${{ organization: status.blockedBy }} policy`);
  }
}

/** Why the agent is blocked, worded from the policy limit. */
export function jiraAgentBlockedText(
  status: Pick<JiraAgentStatus, "blockedBy" | "blockedReasonCode">,
  resolve: M = mFallback,
): string {
  const organization = status.blockedBy;
  switch (status.blockedReasonCode) {
    case "jira-agent":
      return organization === null
        ? resolve(msg("An administrator's policy turns off the Jira agent."))
        : resolve(msg`${{ organization }}'s policy turns off the Jira agent.`);
    case "public-access":
      return organization === null
        ? resolve(
            msg("An administrator's policy turns off public access, which the Jira agent needs."),
          )
        : resolve(
            msg`${{ organization }}'s policy turns off public access, which the Jira agent needs.`,
          );
    case "webhook-tasks":
      return organization === null
        ? resolve(
            msg("An administrator's policy turns off webhook tasks, which the Jira agent needs."),
          )
        : resolve(
            msg`${{ organization }}'s policy turns off webhook tasks, which the Jira agent needs.`,
          );
    case null:
      return organization === null
        ? resolve(msg("An administrator's policy does not allow the Jira agent."))
        : resolve(msg`${{ organization }}'s policy does not allow the Jira agent.`);
  }
}

/** Where a chip in this state takes the user: a reconnect starts at the account step. */
export function jiraAgentChipStep(state: JiraAgentOverallState): JiraAgentWizardStep | undefined {
  return state === "needs-reconnect" ? "account" : undefined;
}

export type JiraAgentChipTone = "neutral" | "success" | "warning" | "danger";

export function jiraAgentStateTone(state: JiraAgentOverallState): JiraAgentChipTone {
  switch (state) {
    case "ready":
      return "success";
    case "setup-needed":
    case "needs-reconnect":
      return "warning";
    case "blocked":
      return "danger";
    case "off":
      return "neutral";
  }
}

/** A chip in this state asks the user to do something, so it opens the wizard. */
export function jiraAgentNeedsAction(state: JiraAgentOverallState): boolean {
  return state === "setup-needed" || state === "needs-reconnect";
}

/** Accounts whose token Jira rejected; polling for them is paused until a reconnect. */
export function jiraAgentAccountsNeedingReconnect(
  status: Pick<JiraAgentStatus, "accounts">,
): ReadonlyArray<JiraAgentAccount> {
  return status.accounts.filter((account) => account.status === "needs-reconnect");
}

export function jiraAgentAccountNeedsReconnect(account: Pick<JiraAgentAccount, "status">): boolean {
  return account.status === "needs-reconnect";
}

export type JiraAgentIndicatorState = "working" | "awaiting-input" | "done" | "error" | "stopped";
export type JiraAgentDotTone = "info" | "warning" | "success" | "danger" | "neutral";

/** What a thread or run badge shows; a session that ended reads as stopped. */
export function jiraAgentIndicatorState(state: JiraAgentSessionState): JiraAgentIndicatorState {
  return state === "ended" ? "stopped" : state;
}

export function jiraAgentIndicatorTone(state: JiraAgentSessionState): JiraAgentDotTone {
  switch (jiraAgentIndicatorState(state)) {
    case "working":
      return "info";
    case "awaiting-input":
      return "warning";
    case "done":
      return "success";
    case "error":
      return "danger";
    case "stopped":
      return "neutral";
  }
}

export function jiraAgentIndicatorLabel(
  state: JiraAgentSessionState,
  resolve: M = mFallback,
): string {
  switch (jiraAgentIndicatorState(state)) {
    case "working":
      return resolve(msg("Working in Jira"));
    case "awaiting-input":
      return resolve(msg("Waiting for input in Jira"));
    case "done":
      return resolve(msg("Done in Jira"));
    case "error":
      return resolve(msg("Failed in Jira"));
    case "stopped":
      return resolve(msg("Stopped in Jira"));
  }
}

/** The state alone, for places that already say the session is in Jira. */
export function jiraAgentIndicatorShortLabel(
  state: JiraAgentSessionState,
  resolve: M = mFallback,
): string {
  switch (jiraAgentIndicatorState(state)) {
    case "working":
      return resolve(msg({ context: "Jira agent session state" })`Working`);
    case "awaiting-input":
      return resolve(msg({ context: "Jira agent session state" })`Waiting for input`);
    case "done":
      return resolve(msg({ context: "Jira agent session state" })`Done`);
    case "error":
      return resolve(msg({ context: "Jira agent session state" })`Failed`);
    case "stopped":
      return resolve(msg({ context: "Jira agent session state" })`Stopped`);
  }
}

/** The issue's address for the badge link; the server sends it, an empty one has no link. */
export function jiraAgentIssueLink(link: Pick<JiraAgentSessionLink, "issueKey" | "url">): {
  readonly label: string;
  readonly href: string | null;
} {
  return { label: link.issueKey, href: link.url.length > 0 ? link.url : null };
}

export function jiraAgentWizardStepLabel(
  step: JiraAgentWizardStep,
  resolve: M = mFallback,
): string {
  switch (step) {
    case "account":
      return resolve(msg("Account"));
    case "webhook":
      return resolve(msg("Webhook"));
    case "routes":
      return resolve(msg("Projects"));
    case "test":
      return resolve(msg("Test"));
  }
}

/** Whether a step's result is already on the server, so the stepper can tick it. */
export function jiraAgentWizardStepDone(
  status: JiraAgentStatus,
  step: JiraAgentWizardStep,
): boolean {
  switch (step) {
    case "account":
      return status.accounts.some((account) => account.status === "connected");
    case "webhook":
      // Skipping is a valid answer, so any account that has a webhook or a public URL check counts.
      return (
        status.publicUrlCheck?.ok === true ||
        status.accounts.some((account) => account.webhook.mode !== "none")
      );
    case "routes":
      return status.routes.some((route) => route.enabled);
    case "test":
      return status.test.workStarted;
  }
}

export function jiraAgentWebhookModeLabel(
  mode: JiraAgentAccount["webhook"]["mode"],
  resolve: M = mFallback,
): string {
  switch (mode) {
    case "none":
      return resolve(msg("Polling only"));
    case "registered":
      return resolve(msg("Webhook registered"));
    case "manual":
      return resolve(msg("Webhook set up manually"));
  }
}

/** The Jira side needs an admin to update the webhook URL after the public URL changed. */
export function jiraAgentWebhookNeedsUpdate(account: Pick<JiraAgentAccount, "webhook">): boolean {
  return account.webhook.mode !== "none" && account.webhook.publicUrlChanged;
}

/** Which people-triggers an account responds to, for the account summary line. */
export function jiraAgentTriggerSummary(
  account: Pick<JiraAgentAccount, "botOnly">,
  resolve: M = mFallback,
): string {
  return account.botOnly
    ? resolve(msg("Assignment, @mentions, labels and /j4 comments start work."))
    : resolve(msg("Labels and /j4 comments start work."));
}

export function jiraAgentAccountSummary(
  account: Pick<JiraAgentAccount, "displayName" | "site">,
): string {
  return `${account.displayName} · ${account.site}`;
}

/**
 * One line for a route row: Jira project, J4 project, mode, permissions and who may start work.
 * The caller resolves the names it holds; a null runtime is the server default and stays out.
 */
export function jiraAgentRouteSummary(
  route: Pick<
    JiraAgentProjectRoute,
    "projectKey" | "projectName" | "projectId" | "allowedPeople" | "enabled"
  >,
  names: {
    readonly project: string | null;
    readonly pipeline: string | null;
    readonly runtime: string | null;
  },
  resolve: M = mFallback,
): string {
  const jiraProject =
    route.projectName.length > 0 ? `${route.projectKey} · ${route.projectName}` : route.projectKey;
  if (!route.enabled) return `${jiraProject} · ${resolve(msg("Not allowed"))}`;
  const project =
    route.projectId === null
      ? resolve(msg("From issue tracker binding"))
      : (names.project ?? resolve(msg("Unknown project")));
  const mode =
    names.pipeline === null
      ? resolve(msg("Chat"))
      : resolve(msg`Pipeline ${{ name: names.pipeline }}`);
  const people =
    route.allowedPeople.length === 0
      ? resolve(msg("Anyone with access"))
      : resolve(
          msg`${plural({ count: route.allowedPeople.length }, { one: part`${{ count: route.allowedPeople.length }} allowed person`, other: part`${{ count: route.allowedPeople.length }} allowed people` })}`,
        );
  return [jiraProject, project, mode, names.runtime, people]
    .filter((item) => item !== null)
    .join(" · ");
}

export type JiraAgentTestStageId = "event" | "comment" | "work";
export interface JiraAgentTestStage {
  readonly id: JiraAgentTestStageId;
  readonly done: boolean;
}

export function jiraAgentTestStages(
  test: Pick<JiraAgentTestProgress, "eventReceived" | "commentPosted" | "workStarted">,
): ReadonlyArray<JiraAgentTestStage> {
  return [
    { id: "event", done: test.eventReceived },
    { id: "comment", done: test.commentPosted },
    { id: "work", done: test.workStarted },
  ];
}

export function jiraAgentTestStageLabel(
  id: JiraAgentTestStageId,
  test: Pick<JiraAgentTestProgress, "via">,
  resolve: M = mFallback,
): string {
  switch (id) {
    case "event":
      if (test.via === "webhook") return resolve(msg("Event received via webhook"));
      if (test.via === "poll") return resolve(msg("Event received via polling"));
      return resolve(msg("Event received"));
    case "comment":
      return resolve(msg("Comment posted"));
    case "work":
      return resolve(msg("Work started"));
  }
}

/** The first stage not yet reached, or null once work started. */
export function jiraAgentTestCurrentStage(
  test: Pick<JiraAgentTestProgress, "eventReceived" | "commentPosted" | "workStarted">,
): JiraAgentTestStageId | null {
  return jiraAgentTestStages(test).find((stage) => !stage.done)?.id ?? null;
}

export type JiraAgentPublicUrlState = "starting" | "failed" | "missing" | "changed";

/**
 * Why Jira may not reach the webhook: the tunnel is starting, failed or not installed, there is no
 * public URL, or it differs from the one a webhook was set up with. Null with no webhook in use.
 */
export function jiraAgentPublicUrlState(
  status: Pick<JiraAgentStatus, "accounts" | "publicUrl">,
  publicAccess: Pick<ServerPublicAccess, "tunnel">,
): JiraAgentPublicUrlState | null {
  if (!status.accounts.some((account) => account.webhook.mode !== "none")) return null;
  if (status.publicUrl === null) {
    switch (publicAccess.tunnel.state) {
      case "starting":
        return "starting";
      case "failed":
      case "cli-missing":
        return "failed";
      case "off":
      case "running":
        return "missing";
    }
  }
  return status.accounts.some(jiraAgentWebhookNeedsUpdate) ? "changed" : null;
}

/** The public URL state as one line for the mobile settings footer. */
export function jiraAgentPublicUrlWarning(
  status: Pick<JiraAgentStatus, "accounts" | "publicUrl">,
  publicAccess: Pick<ServerPublicAccess, "tunnel">,
  resolve: M = mFallback,
): string | null {
  switch (jiraAgentPublicUrlState(status, publicAccess)) {
    case null:
      return null;
    case "starting":
      return resolve(
        msg("The tunnel is starting. The Jira agent receives webhooks again once it is up."),
      );
    case "failed":
      return resolve(
        msg`${{ reason: publicAccessTunnelStatusText(publicAccess.tunnel, resolve) ?? "" }} Jira cannot reach this host. Fix the tunnel in Settings → Sharing & access on desktop or web.`,
      );
    case "missing":
      return resolve(
        msg(
          "This host has no public URL, so Jira cannot send webhooks. The agent still polls. Set it in Settings → Sharing & access on desktop or web.",
        ),
      );
    case "changed":
      return resolve(
        msg(
          "The public URL changed. Update the webhook URL in Jira; J4 Code on desktop or web shows the new one.",
        ),
      );
  }
}
