/**
 * Wire contracts for the Linear agent: a Linear OAuth app installed per workspace, whose
 * sessions run J4 chats and pipelines. Fork file; see `docs/user/linear-agent.md`.
 *
 * @module linearAgent
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PipelineId,
  PipelineRunId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { RuntimeMode } from "./providerPolicy.ts";

/** Path (under the public base URL) a Linear webhook is delivered to; a secret token follows. */
export const LINEAR_AGENT_HOOK_PREFIX = "linear-agent";
export const LINEAR_AGENT_OAUTH_CALLBACK_PATH = "/api/linear-agent/oauth/callback";
export const LINEAR_AGENT_PING_PATH = "/api/linear-agent/ping";
export const LINEAR_AGENT_SCOPES = [
  "read",
  "write",
  "app:assignable",
  "app:mentionable",
  "comments:create",
  "issues:create",
] as const;
// Named as Linear's "new application" form names them.
export const LINEAR_AGENT_APP_EVENTS = [
  "Agent session events",
  "Inbox notifications",
  "Permission changes",
] as const;
export const LINEAR_AGENT_AUTHORIZATION_EVENTS = ["OAuth authorization events"] as const;
export const LINEAR_AGENT_NEW_APP_URL = "https://linear.app/settings/api/applications/new";

export const LinearAgentInstallStatus = Schema.Literals([
  "connected",
  "needs-reconnect",
  "revoked",
]);
export type LinearAgentInstallStatus = typeof LinearAgentInstallStatus.Type;

export const LinearAgentInstall = Schema.Struct({
  organizationId: TrimmedNonEmptyString,
  organizationName: TrimmedNonEmptyString,
  /** The workspace's URL key, for issue links. */
  urlKey: Schema.NullOr(Schema.String),
  appUserId: TrimmedNonEmptyString,
  appUserName: Schema.String,
  scopes: Schema.Array(Schema.String),
  status: LinearAgentInstallStatus,
  installedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type LinearAgentInstall = typeof LinearAgentInstall.Type;

export const LinearAgentTeamRoute = Schema.Struct({
  organizationId: TrimmedNonEmptyString,
  teamId: TrimmedNonEmptyString,
  teamKey: TrimmedNonEmptyString,
  teamName: Schema.String,
  enabled: Schema.Boolean,
  projectId: Schema.NullOr(ProjectId),
  /** Null starts a chat; a pipeline id starts that pipeline by default. */
  defaultPipelineId: Schema.NullOr(PipelineId),
  /** Null uses the server default. Policy still clamps it. */
  runtimeMode: Schema.NullOr(RuntimeMode),
  /** Linear user ids; null lets everyone on the team start work. */
  allowedUserIds: Schema.NullOr(Schema.Array(Schema.String)),
  /** Linear took the app's access to this team away; the route is disabled. */
  accessRemoved: Schema.Boolean,
  /**
   * Linking a J4 thread to an issue of this team starts an agent session there that mirrors the
   * thread. On unless switched off; a host that predates it reads it as on.
   */
  mirrorLinkedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type LinearAgentTeamRoute = typeof LinearAgentTeamRoute.Type;

/**
 * The pipeline sessions on issues of one Linear project (not a J4 project) start by default. A
 * label or a command in the mention still wins; see `chooseMode`.
 */
export const LinearAgentProjectDefault = Schema.Struct({
  organizationId: TrimmedNonEmptyString,
  linearProjectId: TrimmedNonEmptyString,
  linearProjectName: Schema.String,
  defaultPipelineId: PipelineId,
});
export type LinearAgentProjectDefault = typeof LinearAgentProjectDefault.Type;

export const LinearAgentWizardStep = Schema.Literals([
  "public-url",
  "create-app",
  "install",
  "route",
  "test",
]);
export type LinearAgentWizardStep = typeof LinearAgentWizardStep.Type;

export const LinearAgentPublicUrlCheckFailure = Schema.Literals([
  "invalid",
  "dns",
  "tls",
  "timeout",
  "unreachable",
  "other-host",
]);

export const LinearAgentPublicUrlCheckResult = Schema.Struct({
  url: Schema.String,
  ok: Schema.Boolean,
  checkedAt: IsoDateTime,
  latencyMs: Schema.NullOr(NonNegativeInt),
  failure: Schema.NullOr(LinearAgentPublicUrlCheckFailure),
  message: Schema.NullOr(Schema.String),
  warning: Schema.NullOr(Schema.String),
});
export type LinearAgentPublicUrlCheckResult = typeof LinearAgentPublicUrlCheckResult.Type;

export const LinearAgentSessionState = Schema.Literals([
  "working",
  "awaiting-input",
  "done",
  "error",
  "stopped",
  "ended",
]);
export type LinearAgentSessionState = typeof LinearAgentSessionState.Type;

/** What a client needs to badge a thread or run and open its Linear issue. No transcript. */
export const LinearAgentSessionLink = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  organizationId: TrimmedNonEmptyString,
  issueIdentifier: TrimmedNonEmptyString,
  /** Opens the issue, where Linear shows the agent session. */
  url: Schema.String,
  kind: Schema.Literals(["thread", "pipeline"]),
  threadId: Schema.NullOr(ThreadId),
  pipelineRunId: Schema.NullOr(PipelineRunId),
  /** The linked environment the chat runs on; null is the host this link came from. */
  environmentId: Schema.NullOr(EnvironmentId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  state: LinearAgentSessionState,
  updatedAt: IsoDateTime,
});
export type LinearAgentSessionLink = typeof LinearAgentSessionLink.Type;

/** The wizard's test step ticks these off for the newest session. */
export const LinearAgentTestProgress = Schema.Struct({
  sessionId: Schema.NullOr(Schema.String),
  webhookReceived: Schema.Boolean,
  signatureOk: Schema.Boolean,
  thoughtPosted: Schema.Boolean,
  workLaunched: Schema.Boolean,
  threadId: Schema.NullOr(ThreadId),
  pipelineRunId: Schema.NullOr(PipelineRunId),
  error: Schema.NullOr(Schema.String),
});
export type LinearAgentTestProgress = typeof LinearAgentTestProgress.Type;

export const LinearAgentOverallState = Schema.Literals([
  "off",
  "setup-needed",
  "ready",
  "needs-reconnect",
  "blocked",
]);
export type LinearAgentOverallState = typeof LinearAgentOverallState.Type;

export const LinearAgentStatus = Schema.Struct({
  state: LinearAgentOverallState,
  /** Set with `blocked`: the organization whose policy forbids it, and what blocks. */
  blockedBy: Schema.NullOr(Schema.String),
  blockedReason: Schema.NullOr(Schema.String),
  /** Which policy limit blocks it, for clients to word the reason themselves. */
  blockedReasonCode: Schema.NullOr(
    Schema.Literals(["linear-agent", "public-access", "webhook-tasks"]),
  ),
  enabled: Schema.Boolean,
  /** `PublicAccess.effectiveUrl`: the one public address, edited in Public access settings. */
  publicUrl: Schema.NullOr(Schema.String),
  /** The URL the Linear app was last set up with; differs from `publicUrl` after a tunnel restart. */
  appUrl: Schema.NullOr(Schema.String),
  publicUrlChanged: Schema.Boolean,
  publicUrlCheck: Schema.NullOr(LinearAgentPublicUrlCheckResult),
  appName: Schema.String,
  clientId: Schema.NullOr(Schema.String),
  /** "••••1234"; the value itself is never sent back. */
  clientSecretHint: Schema.NullOr(Schema.String),
  webhookSecretHint: Schema.NullOr(Schema.String),
  webhookUrl: Schema.NullOr(Schema.String),
  /** Public first, then loopback. Both are registered with the Linear app. */
  callbackUrls: Schema.Array(Schema.String),
  installs: Schema.Array(LinearAgentInstall),
  routes: Schema.Array(LinearAgentTeamRoute),
  /** Default pipelines per Linear project; a host that predates them sends none. */
  projectDefaults: Schema.Array(LinearAgentProjectDefault).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * The linked environments that take new chats besides this host, in order. This host always
   * does. A host that predates it sends none.
   */
  workerEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  resumeStep: LinearAgentWizardStep,
  lastDeliveryAt: Schema.NullOr(IsoDateTime),
  /** No delivery arrived after a test; Linear may have disabled the webhook. */
  webhookMaybeDisabled: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
  appEvents: Schema.Array(Schema.String),
  authorizationEvents: Schema.Array(Schema.String),
  newAppUrl: Schema.String,
  test: LinearAgentTestProgress,
});
export type LinearAgentStatus = typeof LinearAgentStatus.Type;

export const LinearAgentTeamOption = Schema.Struct({
  id: TrimmedNonEmptyString,
  key: TrimmedNonEmptyString,
  name: Schema.String,
});
export type LinearAgentTeamOption = typeof LinearAgentTeamOption.Type;

export const LinearAgentStatusInput = Schema.Struct({});
export type LinearAgentStatusInput = typeof LinearAgentStatusInput.Type;

/** Secrets are written, never read back. Omitted fields stay as they are. */
export const LinearAgentSaveAppInput = Schema.Struct({
  appName: Schema.optional(Schema.String),
  /** The user copied the current URLs into the Linear app. Clears `publicUrlChanged`. */
  appUrlUpdated: Schema.optional(Schema.Boolean),
  clientId: Schema.optional(Schema.String),
  clientSecret: Schema.optional(Schema.String),
  webhookSecret: Schema.optional(Schema.String),
});
export type LinearAgentSaveAppInput = typeof LinearAgentSaveAppInput.Type;

/** Always checks the effective public URL; clients cannot name another origin. */
export const LinearAgentCheckPublicUrlInput = Schema.Struct({});
export type LinearAgentCheckPublicUrlInput = typeof LinearAgentCheckPublicUrlInput.Type;

export const LinearAgentStartInstallInput = Schema.Struct({
  /** Which registered callback the browser can reach. */
  callback: Schema.Literals(["public", "loopback"]),
  /** Where the callback sends the browser afterwards; defaults to the web app. */
  returnTo: Schema.optional(Schema.String),
});
export type LinearAgentStartInstallInput = typeof LinearAgentStartInstallInput.Type;

export const LinearAgentStartInstallResult = Schema.Struct({
  authorizeUrl: Schema.String,
  expiresAt: IsoDateTime,
});
export type LinearAgentStartInstallResult = typeof LinearAgentStartInstallResult.Type;

export const LinearAgentOrganizationInput = Schema.Struct({
  organizationId: TrimmedNonEmptyString,
});
export type LinearAgentOrganizationInput = typeof LinearAgentOrganizationInput.Type;

export const LinearAgentSetEnabledInput = Schema.Struct({ enabled: Schema.Boolean });
export type LinearAgentSetEnabledInput = typeof LinearAgentSetEnabledInput.Type;

export const LinearAgentListTeamsResult = Schema.Struct({
  teams: Schema.Array(LinearAgentTeamOption),
});
export type LinearAgentListTeamsResult = typeof LinearAgentListTeamsResult.Type;

export const LinearAgentSaveRouteInput = Schema.Struct({
  route: LinearAgentTeamRoute.mapFields((fields) => {
    const { accessRemoved: _accessRemoved, mirrorLinkedThreads: _mirror, ...rest } = fields;
    // Left out by a client that predates it: the stored value stays.
    return { ...rest, mirrorLinkedThreads: Schema.optional(Schema.Boolean) };
  }),
});
export type LinearAgentSaveRouteInput = typeof LinearAgentSaveRouteInput.Type;

export const LinearAgentProjectOption = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  teamKeys: Schema.Array(Schema.String),
});
export type LinearAgentProjectOption = typeof LinearAgentProjectOption.Type;

export const LinearAgentListProjectsInput = Schema.Struct({
  organizationId: TrimmedNonEmptyString,
  /** Matches project names, ignoring case. Without it the workspace's first projects. */
  search: Schema.optional(Schema.String),
});
export type LinearAgentListProjectsInput = typeof LinearAgentListProjectsInput.Type;

export const LinearAgentListProjectsResult = Schema.Struct({
  projects: Schema.Array(LinearAgentProjectOption),
});
export type LinearAgentListProjectsResult = typeof LinearAgentListProjectsResult.Type;

export const LinearAgentSaveProjectDefaultInput = Schema.Struct({
  organizationId: TrimmedNonEmptyString,
  linearProjectId: TrimmedNonEmptyString,
  linearProjectName: Schema.String,
  /** Null removes the default. */
  defaultPipelineId: Schema.NullOr(PipelineId),
});
export type LinearAgentSaveProjectDefaultInput = typeof LinearAgentSaveProjectDefaultInput.Type;

/** Replaces the linked environments that take new chats besides this host. */
export const LinearAgentSaveWorkersInput = Schema.Struct({
  environmentIds: Schema.Array(EnvironmentId),
});
export type LinearAgentSaveWorkersInput = typeof LinearAgentSaveWorkersInput.Type;

export const LinearAgentMirrorThreadInput = Schema.Struct({
  threadId: ThreadId,
  /** Which linked Linear issue, such as `ENG-12`. Required when the thread links several. */
  issueIdentifier: Schema.optional(Schema.String),
});
export type LinearAgentMirrorThreadInput = typeof LinearAgentMirrorThreadInput.Type;

export const LinearAgentMirrorThreadResult = Schema.Struct({
  session: LinearAgentSessionLink,
  /** The thread already had a live session on that issue; nothing was created. */
  alreadyMirrored: Schema.Boolean,
});
export type LinearAgentMirrorThreadResult = typeof LinearAgentMirrorThreadResult.Type;

export const LinearAgentStartTestInput = Schema.Struct({
  organizationId: TrimmedNonEmptyString,
  /** An issue identifier such as `ENG-12` in an allowed team. Omit to wait for a mention. */
  issueIdentifier: Schema.optional(Schema.String),
});
export type LinearAgentStartTestInput = typeof LinearAgentStartTestInput.Type;

export class LinearAgentError extends Schema.TaggedError<LinearAgentError>()("LinearAgentError", {
  code: Schema.Literals([
    "blocked-by-policy",
    "not-configured",
    "invalid-input",
    "not-found",
    "linear-failed",
    "needs-reconnect",
    "unavailable",
  ]),
  message: Schema.String,
}) {}
