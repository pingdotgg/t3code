/**
 * Wire contracts for the Linear agent: a Linear OAuth app installed per workspace, whose
 * sessions run J4 chats and pipelines. Fork file; see `docs/user/linear-agent.md`.
 *
 * @module linearAgent
 */
import * as Schema from "effect/Schema";

import {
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
export const LINEAR_AGENT_WEBHOOK_CATEGORIES = [
  "Agent session events",
  "Permission changes",
  "Inbox notifications",
  "OAuth app revoked",
] as const;
export const LINEAR_AGENT_NEW_APP_URL = "https://linear.app/settings/api/applications/new";

/** What Linear and the host see for the three public-URL rules shared with the Connect work. */
export type PublicUrlCheck =
  | { readonly ok: true; readonly url: string; readonly warning?: string }
  | { readonly ok: false; readonly error: string };

/**
 * An absolute `http(s)://` origin with no path, query or fragment; the trailing slash is
 * stripped. `http` is allowed with a warning. Also used by the server's public-URL resolver.
 */
export function normalizePublicUrl(input: string): PublicUrlCheck {
  const text = input.trim();
  if (text === "") return { ok: false, error: "Enter the public URL of this host." };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: "That is not a valid URL. Start with https://." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, error: "The URL must start with https:// (or http://)." };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, error: "The URL must not contain credentials." };
  }
  if (url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) {
    return { ok: false, error: "Use only the origin, without a path, query or fragment." };
  }
  const origin = url.origin;
  return url.protocol === "http:"
    ? { ok: true, url: origin, warning: "http is not encrypted. Linear may refuse it." }
    : { ok: true, url: origin };
}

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
});
export type LinearAgentTeamRoute = typeof LinearAgentTeamRoute.Type;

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
  blockedReasonCode: Schema.NullOr(Schema.Literals(["linear-agent", "connect", "webhook-tasks"])),
  enabled: Schema.Boolean,
  publicUrl: Schema.NullOr(Schema.String),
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
  resumeStep: LinearAgentWizardStep,
  lastDeliveryAt: Schema.NullOr(IsoDateTime),
  /** No delivery arrived after a test; Linear may have disabled the webhook. */
  webhookMaybeDisabled: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
  webhookCategories: Schema.Array(Schema.String),
  newAppUrl: Schema.String,
  test: LinearAgentTestProgress,
  /** The port this server listens on, for the tunnel recipes. */
  listenPort: Schema.NullOr(Schema.Number),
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
  publicUrl: Schema.optional(Schema.String),
  appName: Schema.optional(Schema.String),
  clientId: Schema.optional(Schema.String),
  clientSecret: Schema.optional(Schema.String),
  webhookSecret: Schema.optional(Schema.String),
  /** A new path token invalidates the webhook URL registered with Linear. */
  rotateWebhookToken: Schema.optional(Schema.Boolean),
});
export type LinearAgentSaveAppInput = typeof LinearAgentSaveAppInput.Type;

export const LinearAgentCheckPublicUrlInput = Schema.Struct({
  url: Schema.optional(Schema.String),
});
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
    const { accessRemoved: _accessRemoved, ...rest } = fields;
    return rest;
  }),
});
export type LinearAgentSaveRouteInput = typeof LinearAgentSaveRouteInput.Type;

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
