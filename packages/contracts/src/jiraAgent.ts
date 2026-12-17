/**
 * Wire contracts for the Jira agent: an issue tracker account already saved under Issue trackers,
 * polled (and woken by a webhook) for work addressed to it. Fork file; see `docs/user/jira-agent.md`.
 *
 * @module jiraAgent
 */
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  PipelineId,
  PipelineRunId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { IssueTrackerAccountId } from "./issue.ts";
import { LinearAgentPublicUrlCheckResult } from "./linearAgent.ts";
import { RuntimeMode } from "./providerPolicy.ts";

/** Path (under the public base URL) a Jira webhook is delivered to; a secret token follows. */
export const JIRA_AGENT_HOOK_PREFIX = "jira-agent";
/** Route (under the public base URL) the public-URL self-test asks. */
export const JIRA_AGENT_PING_PATH = "/api/jira-agent/ping";
/** Events a Jira webhook for the agent subscribes to. */
export const JIRA_AGENT_WEBHOOK_EVENTS = [
  "jira:issue_created",
  "jira:issue_updated",
  "comment_created",
] as const;

/**
 * The saved Jira account an agent runs as. A tracker's first account has no id (`null`), so every
 * `accountId` below is nullable and clients pass it back unchanged.
 */
export const JiraAgentAccountRef = Schema.NullOr(IssueTrackerAccountId);

export const JiraAgentAccountStatus = Schema.Literals(["connected", "needs-reconnect"]);
export type JiraAgentAccountStatus = typeof JiraAgentAccountStatus.Type;

export const JiraAgentWebhookMode = Schema.Literals(["none", "registered", "manual"]);
export type JiraAgentWebhookMode = typeof JiraAgentWebhookMode.Type;

export const JiraAgentWebhook = Schema.Struct({
  /** `registered`: J4 created it in Jira. `manual`: an admin pasted the values. `none`: polling only. */
  mode: JiraAgentWebhookMode,
  /** Path under the public base URL, token included; null until one is minted. */
  hookPath: Schema.NullOr(Schema.String),
  hookUrl: Schema.NullOr(Schema.String),
  /** A signing secret is configured. The value itself is only returned by `showWebhook`. */
  secretSet: Schema.Boolean,
  registered: Schema.Boolean,
  /** The public URL changed since the webhook was set up; update it in Jira. */
  publicUrlChanged: Schema.Boolean,
  /** The account holds global ADMINISTER, so J4 can register the webhook itself. */
  canRegister: Schema.NullOr(Schema.Boolean),
  lastDeliveryAt: Schema.NullOr(IsoDateTime),
});
export type JiraAgentWebhook = typeof JiraAgentWebhook.Type;

export const JiraAgentAccount = Schema.Struct({
  accountId: JiraAgentAccountRef,
  /** The Jira user the agent acts as, shown in setup and status. */
  displayName: Schema.String,
  /** The Jira user's own account id (or username on Data Center), used for assignment and mentions. */
  jiraUserId: Schema.NullOr(Schema.String),
  /** Host of the Jira site, e.g. `acme.atlassian.net`. */
  site: TrimmedNonEmptyString,
  /** Base URL of the site, for issue links. */
  siteUrl: Schema.NullOr(Schema.String),
  /** Only used by J4: assignment and @mentions start work. Shared: labels and `/j4` only. */
  botOnly: Schema.Boolean,
  status: JiraAgentAccountStatus,
  webhook: JiraAgentWebhook,
  addedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type JiraAgentAccount = typeof JiraAgentAccount.Type;

export const JiraAgentPerson = Schema.Struct({
  accountId: TrimmedNonEmptyString,
  displayName: Schema.String,
});
export type JiraAgentPerson = typeof JiraAgentPerson.Type;

export const JiraAgentProjectRoute = Schema.Struct({
  accountId: JiraAgentAccountRef,
  /** Jira project key, e.g. `ENG`. */
  projectKey: TrimmedNonEmptyString,
  projectName: Schema.String,
  enabled: Schema.Boolean,
  /** The J4 project work runs in; null uses the issue tracker's project binding. */
  projectId: Schema.NullOr(ProjectId),
  /** Null starts a chat; a pipeline id starts that pipeline by default. */
  defaultPipelineId: Schema.NullOr(PipelineId),
  /** Null uses the server default. Policy still clamps it. */
  runtimeMode: Schema.NullOr(RuntimeMode),
  /** Empty lets everyone with access to the issue start work. */
  allowedPeople: Schema.Array(JiraAgentPerson),
});
export type JiraAgentProjectRoute = typeof JiraAgentProjectRoute.Type;

export const JiraAgentWizardStep = Schema.Literals(["account", "webhook", "routes", "test"]);
export type JiraAgentWizardStep = typeof JiraAgentWizardStep.Type;

export const JiraAgentSessionState = Schema.Literals([
  "working",
  "awaiting-input",
  "done",
  "error",
  "stopped",
  "ended",
]);
export type JiraAgentSessionState = typeof JiraAgentSessionState.Type;

export const JiraAgentStartedBy = Schema.Literals(["assignment", "label", "comment"]);
export type JiraAgentStartedBy = typeof JiraAgentStartedBy.Type;

/** What a client needs to badge a thread or run and open its Jira issue. No transcript. */
export const JiraAgentSessionLink = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  accountId: JiraAgentAccountRef,
  issueKey: TrimmedNonEmptyString,
  url: Schema.String,
  kind: Schema.Literals(["thread", "pipeline"]),
  threadId: Schema.NullOr(ThreadId),
  pipelineRunId: Schema.NullOr(PipelineRunId),
  state: JiraAgentSessionState,
  startedBy: JiraAgentStartedBy,
  updatedAt: IsoDateTime,
});
export type JiraAgentSessionLink = typeof JiraAgentSessionLink.Type;

/** The wizard's test step ticks these off for the newest session. */
export const JiraAgentTestProgress = Schema.Struct({
  sessionId: Schema.NullOr(Schema.String),
  eventReceived: Schema.Boolean,
  via: Schema.NullOr(Schema.Literals(["webhook", "poll"])),
  commentPosted: Schema.Boolean,
  workStarted: Schema.Boolean,
  threadId: Schema.NullOr(ThreadId),
  pipelineRunId: Schema.NullOr(PipelineRunId),
  error: Schema.NullOr(Schema.String),
});
export type JiraAgentTestProgress = typeof JiraAgentTestProgress.Type;

export const JiraAgentOverallState = Schema.Literals([
  "off",
  "setup-needed",
  "ready",
  "needs-reconnect",
  "blocked",
]);
export type JiraAgentOverallState = typeof JiraAgentOverallState.Type;

export const JiraAgentStatus = Schema.Struct({
  state: JiraAgentOverallState,
  /** Set with `blocked`: the organization whose policy forbids it, and what blocks. */
  blockedBy: Schema.NullOr(Schema.String),
  blockedReason: Schema.NullOr(Schema.String),
  blockedReasonCode: Schema.NullOr(
    Schema.Literals(["jira-agent", "public-access", "webhook-tasks"]),
  ),
  /** The master switch. */
  enabled: Schema.Boolean,
  /** `PublicAccess.effectiveUrl`, edited in Public access settings. */
  publicUrl: Schema.NullOr(Schema.String),
  publicUrlCheck: Schema.NullOr(LinearAgentPublicUrlCheckResult),
  accounts: Schema.Array(JiraAgentAccount),
  routes: Schema.Array(JiraAgentProjectRoute),
  resumeStep: JiraAgentWizardStep,
  webhookEvents: Schema.Array(Schema.String),
  test: JiraAgentTestProgress,
});
export type JiraAgentStatus = typeof JiraAgentStatus.Type;

/** A saved Jira account under Issue trackers that can be picked as the agent. */
export const JiraAgentAccountOption = Schema.Struct({
  accountId: JiraAgentAccountRef,
  displayName: Schema.String,
  site: Schema.String,
  /** A credential is stored; it may still be rejected. */
  hasCredential: Schema.Boolean,
  /** Already set up as an agent. */
  selected: Schema.Boolean,
});
export type JiraAgentAccountOption = typeof JiraAgentAccountOption.Type;

export const JiraAgentProjectOption = Schema.Struct({
  key: TrimmedNonEmptyString,
  name: Schema.String,
  /** Another agent account on the same site already routes this project. */
  routedByOtherAccount: Schema.Boolean,
});
export type JiraAgentProjectOption = typeof JiraAgentProjectOption.Type;

export const JiraAgentStatusInput = Schema.Struct({});
export type JiraAgentStatusInput = typeof JiraAgentStatusInput.Type;

/** Always checks the effective public URL; clients cannot name another origin. */
export const JiraAgentCheckPublicUrlInput = Schema.Struct({});
export type JiraAgentCheckPublicUrlInput = typeof JiraAgentCheckPublicUrlInput.Type;
export const JiraAgentPublicUrlCheckResult = LinearAgentPublicUrlCheckResult;
export type JiraAgentPublicUrlCheckResult = typeof JiraAgentPublicUrlCheckResult.Type;

export const JiraAgentListAccountsResult = Schema.Struct({
  accounts: Schema.Array(JiraAgentAccountOption),
});
export type JiraAgentListAccountsResult = typeof JiraAgentListAccountsResult.Type;

/** Picks (or updates) the saved account an agent runs as. */
export const JiraAgentSelectAccountInput = Schema.Struct({
  accountId: JiraAgentAccountRef,
  botOnly: Schema.Boolean,
});
export type JiraAgentSelectAccountInput = typeof JiraAgentSelectAccountInput.Type;

export const JiraAgentAccountInput = Schema.Struct({ accountId: JiraAgentAccountRef });
export type JiraAgentAccountInput = typeof JiraAgentAccountInput.Type;

export const JiraAgentSetEnabledInput = Schema.Struct({ enabled: Schema.Boolean });
export type JiraAgentSetEnabledInput = typeof JiraAgentSetEnabledInput.Type;

/** What an admin pastes into Jira's webhook form when J4 cannot register it. */
export const JiraAgentWebhookValues = Schema.Struct({
  name: Schema.String,
  url: Schema.String,
  secret: Schema.String,
  events: Schema.Array(Schema.String),
  jql: Schema.String,
});
export type JiraAgentWebhookValues = typeof JiraAgentWebhookValues.Type;

export const JiraAgentShowWebhookResult = Schema.Struct({
  values: JiraAgentWebhookValues,
  status: JiraAgentStatus,
});
export type JiraAgentShowWebhookResult = typeof JiraAgentShowWebhookResult.Type;

/** `manual` marks the webhook as set up by hand; `skip` falls back to polling only. */
export const JiraAgentWebhookChoiceInput = Schema.Struct({
  accountId: JiraAgentAccountRef,
  choice: Schema.Literals(["manual", "skip"]),
});
export type JiraAgentWebhookChoiceInput = typeof JiraAgentWebhookChoiceInput.Type;

export const JiraAgentListProjectsResult = Schema.Struct({
  projects: Schema.Array(JiraAgentProjectOption),
});
export type JiraAgentListProjectsResult = typeof JiraAgentListProjectsResult.Type;

export const JiraAgentSaveRouteInput = Schema.Struct({
  route: JiraAgentProjectRoute,
});
export type JiraAgentSaveRouteInput = typeof JiraAgentSaveRouteInput.Type;

export const JiraAgentDeleteRouteInput = Schema.Struct({
  accountId: JiraAgentAccountRef,
  projectKey: TrimmedNonEmptyString,
});
export type JiraAgentDeleteRouteInput = typeof JiraAgentDeleteRouteInput.Type;

export const JiraAgentFindUsersInput = Schema.Struct({
  accountId: JiraAgentAccountRef,
  query: Schema.String,
  /** Narrows to people who can be assigned in this project. */
  projectKey: Schema.optional(Schema.String),
});
export type JiraAgentFindUsersInput = typeof JiraAgentFindUsersInput.Type;

export const JiraAgentFindUsersResult = Schema.Struct({
  users: Schema.Array(JiraAgentPerson),
});
export type JiraAgentFindUsersResult = typeof JiraAgentFindUsersResult.Type;

export const JiraAgentStartTestInput = Schema.Struct({
  accountId: JiraAgentAccountRef,
  /** An issue key such as `ENG-12` in a routed project. Omit to wait for one. */
  issueKey: Schema.optional(Schema.String),
});
export type JiraAgentStartTestInput = typeof JiraAgentStartTestInput.Type;

export class JiraAgentError extends Schema.TaggedError<JiraAgentError>()("JiraAgentError", {
  code: Schema.Literals([
    "blocked-by-policy",
    "not-configured",
    "invalid-input",
    "not-found",
    "jira-failed",
    "needs-reconnect",
    "route-conflict",
    "forbidden",
    "unavailable",
  ]),
  message: Schema.String,
}) {}
