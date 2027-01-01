/**
 * Contract of the self-hosted CabriCode cloud beside the relay API: instance setup, orgs, and the
 * native issue tracker. Issue payloads are the tracker types from `issue.ts` without the fields
 * `apps/server` attaches, so the tracker driver passes them through unchanged.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as HttpApiSecurity from "effect/http-api/HttpApiSecurity";
import * as OpenApi from "effect/http-api/OpenApi";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  CABRICODE_DEVICE_LABEL_MAX_LENGTH,
  CabriCodeGrantAccessLevel,
} from "./cabricodeEnvironment.ts";
import {
  IssueCandidates,
  IssueCommentInput,
  IssueCommentsPage,
  IssueCommentsPageInput,
  IssueCreateInput,
  IssueCreateResult,
  IssueDetail,
  IssueInvolvement,
  IssueListInput,
  IssueListSort,
  IssueListState,
  IssueReactionInput,
  IssueSetStateInput,
  IssueSummary,
  IssueTemplateList,
  IssueUpdateInput,
  ISSUE_CANDIDATES_QUERY_MAX_LENGTH,
  ThreadIssueLinkSource,
} from "./issue.ts";

/**
 * An org's own sign-in rules: `SESSION_EXPIRED_BY_ORG_POLICY` (401) asks to sign in again,
 * `MFA_REQUIRED` (403) to set up two-factor authentication.
 */
export const CabriCodeOrgPolicyCode = Schema.Literals([
  "SESSION_EXPIRED_BY_ORG_POLICY",
  "MFA_REQUIRED",
]);
export type CabriCodeOrgPolicyCode = typeof CabriCodeOrgPolicyCode.Type;

/** No usable credential: missing, malformed, expired, or a wrong bootstrap secret. */
export class CabriCodeAuthError extends Schema.TaggedError<CabriCodeAuthError>()(
  "CabriCodeAuthError",
  { detail: TrimmedNonEmptyString, code: Schema.optionalKey(Schema.String) },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** A member whose role does not allow the operation. */
export class CabriCodeForbiddenError extends Schema.TaggedError<CabriCodeForbiddenError>()(
  "CabriCodeForbiddenError",
  { detail: TrimmedNonEmptyString, code: Schema.optionalKey(Schema.String) },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** Missing, or in an org the caller does not belong to: the two are never told apart. */
export class CabriCodeNotFoundError extends Schema.TaggedError<CabriCodeNotFoundError>()(
  "CabriCodeNotFoundError",
  { detail: TrimmedNonEmptyString },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}

export class CabriCodeConflictError extends Schema.TaggedError<CabriCodeConflictError>()(
  "CabriCodeConflictError",
  { detail: TrimmedNonEmptyString },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** A well-formed request naming something invalid: an unknown state, assignee or cursor. */
export class CabriCodeValidationError extends Schema.TaggedError<CabriCodeValidationError>()(
  "CabriCodeValidationError",
  { detail: TrimmedNonEmptyString },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return this.detail;
  }
}

export class CabriCodeRateLimitError extends Schema.TaggedError<CabriCodeRateLimitError>()(
  "CabriCodeRateLimitError",
  { detail: TrimmedNonEmptyString, retryAfterSeconds: PositiveInt },
  { httpApiStatus: 429 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** How the person behind a credential signed in, which some orgs have rules for. */
export interface CabriCodeSignInFacts {
  /** Null for an API key, which no sign-in dates. */
  readonly at: Date | null;
  /** Null when it is not known: an API key, or a session older than the record of it. */
  readonly method: "password" | "sso" | null;
}

/** Who a request acts as. Handlers still check current org membership and role. */
export class CabriCodePrincipal extends Context.Service<
  CabriCodePrincipal,
  {
    readonly userId: string;
    /** The one org a linked environment's credential reaches; null for the user's own credential. */
    readonly environment: { readonly environmentId: string; readonly orgId: string } | null;
    /** Orgs may refuse the API keys of their members and viewers. */
    readonly viaApiKey: boolean;
    /** Null for a linked environment. */
    readonly signIn: CabriCodeSignInFacts | null;
  }
>()("@t3tools/contracts/cabricodeCloud/CabriCodePrincipal") {}

export class CabriCodeCloudAuth extends HttpApiMiddleware.Service<
  CabriCodeCloudAuth,
  { provides: CabriCodePrincipal }
>()("CabriCodeCloudAuth", {
  error: CabriCodeAuthError,
  security: {
    bearer: HttpApiSecurity.http({ scheme: "bearer" }).pipe(
      HttpApiSecurity.annotate(
        OpenApi.Description,
        "Better Auth session JWT, API key, or linked environment credential.",
      ),
    ),
  },
}) {}

/**
 * For what only a signed-in person may do, such as publishing a conversation: agents hold API keys
 * and machine credentials, so both are refused. `CabriCodePrincipal.environment` is always null.
 */
export class CabriCodeSessionAuth extends HttpApiMiddleware.Service<
  CabriCodeSessionAuth,
  { provides: CabriCodePrincipal }
>()("CabriCodeSessionAuth", {
  error: CabriCodeAuthError,
  security: {
    bearer: HttpApiSecurity.http({ scheme: "bearer" }).pipe(
      HttpApiSecurity.annotate(
        OpenApi.Description,
        "Better Auth session JWT. API keys and environment credentials are refused.",
      ),
    ),
  },
}) {}

// Bootstrap and orgs

export const CabriCodeOrgId = TrimmedNonEmptyString.pipe(Schema.brand("CabriCodeOrgId"));
export type CabriCodeOrgId = typeof CabriCodeOrgId.Type;

export const CabriCodeOrgRole = Schema.Literals(["owner", "admin", "member", "viewer"]);
export type CabriCodeOrgRole = typeof CabriCodeOrgRole.Type;

export const CabriCodeOrg = Schema.Struct({
  id: CabriCodeOrgId,
  name: TrimmedNonEmptyString,
  slug: TrimmedNonEmptyString,
  /** The caller's own role in it. */
  role: CabriCodeOrgRole,
});
export type CabriCodeOrg = typeof CabriCodeOrg.Type;

export const CabriCodeBootstrapStatus = Schema.Struct({
  /** True until the first superadmin exists; setup is refused for good afterwards. */
  setupRequired: Schema.Boolean,
});
export type CabriCodeBootstrapStatus = typeof CabriCodeBootstrapStatus.Type;

const PASSWORD_MAX_LENGTH = 128;
/** A password being chosen. Never trimmed: spaces are part of a password. */
export const CabriCodeNewPassword = Schema.RedactedFromValue(
  Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(PASSWORD_MAX_LENGTH)),
);

export const CabriCodeBootstrapSetupInput = Schema.Struct({
  /** The one-time secret the operator configured. */
  secret: Schema.RedactedFromValue(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
  email: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  password: CabriCodeNewPassword,
  organizationName: TrimmedNonEmptyString,
});
export type CabriCodeBootstrapSetupInput = typeof CabriCodeBootstrapSetupInput.Type;

/** What an invitee sees before signing in. Holding the invitation id is what grants the read. */
export const CabriCodeInvitationPreview = Schema.Struct({
  id: TrimmedNonEmptyString,
  organizationName: TrimmedNonEmptyString,
  email: TrimmedNonEmptyString,
  role: CabriCodeOrgRole,
  expiresAt: IsoDateTime,
});
export type CabriCodeInvitationPreview = typeof CabriCodeInvitationPreview.Type;

const BootstrapGroup = HttpApiGroup.make("bootstrap").add(
  HttpApiEndpoint.get("status", "/v1/bootstrap/status", { success: CabriCodeBootstrapStatus }),
  HttpApiEndpoint.post("setup", "/v1/bootstrap/setup", {
    payload: CabriCodeBootstrapSetupInput,
    success: CabriCodeOrg,
    error: [
      CabriCodeAuthError,
      CabriCodeConflictError,
      CabriCodeValidationError,
      CabriCodeRateLimitError,
    ],
  }),
);

const InvitationsGroup = HttpApiGroup.make("invitations").add(
  HttpApiEndpoint.get("preview", "/v1/invitations/:id/preview", {
    params: { id: TrimmedNonEmptyString },
    success: CabriCodeInvitationPreview,
    // Expired, used and revoked invitations are not found either.
    error: CabriCodeNotFoundError,
  }),
);

// The signed-in person's own account

export const CabriCodeAccountOrg = Schema.Struct({
  ...CabriCodeOrg.fields,
  /** A suspended org is listed but cannot be made active. */
  suspendedAt: Schema.NullOr(IsoDateTime),
});
export type CabriCodeAccountOrg = typeof CabriCodeAccountOrg.Type;

export const CabriCodeActiveOrgInput = Schema.Struct({
  organizationId: Schema.NullOr(CabriCodeOrgId),
});
export type CabriCodeActiveOrgInput = typeof CabriCodeActiveOrgInput.Type;

/** Of the session that asks, so each signed-in client has its own. */
export const CabriCodeActiveOrg = Schema.Struct({
  activeOrganizationId: Schema.NullOr(CabriCodeOrgId),
});
export type CabriCodeActiveOrg = typeof CabriCodeActiveOrg.Type;

export const CabriCodeActiveOrgState = Schema.Struct({
  ...CabriCodeActiveOrg.fields,
  organizations: Schema.Array(CabriCodeAccountOrg),
});
export type CabriCodeActiveOrgState = typeof CabriCodeActiveOrgState.Type;

export const CabriCodeLeaveOrgResult = Schema.Struct({
  leftOrganizationId: CabriCodeOrgId,
  ...CabriCodeActiveOrg.fields,
});
export type CabriCodeLeaveOrgResult = typeof CabriCodeLeaveOrgResult.Type;

export const CabriCodeChangePasswordInput = Schema.Struct({
  currentPassword: Schema.RedactedFromValue(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(PASSWORD_MAX_LENGTH)),
  ),
  newPassword: CabriCodeNewPassword,
});
export type CabriCodeChangePasswordInput = typeof CabriCodeChangePasswordInput.Type;

export const CabriCodeChangePasswordResult = Schema.Struct({
  ok: Schema.Literal(true),
  revokedSessions: NonNegativeInt,
  revokedApiKeys: NonNegativeInt,
});
export type CabriCodeChangePasswordResult = typeof CabriCodeChangePasswordResult.Type;

/** Never carries the session's token: whoever reads it could sign in with it. */
export const CabriCodeAccountSession = Schema.Struct({
  id: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  expiresAt: IsoDateTime,
  ipAddress: Schema.NullOr(Schema.String),
  userAgent: Schema.NullOr(Schema.String),
  /** The one that asks. */
  current: Schema.Boolean,
});
export type CabriCodeAccountSession = typeof CabriCodeAccountSession.Type;

/** Whose key it is, for the clients to show. `envVarName` alone decides what a sandbox gets. */
export const CabriCodeAccountProviderKind = Schema.Literals([
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "custom",
]);
export type CabriCodeAccountProviderKind = typeof CabriCodeAccountProviderKind.Type;

/** An AI provider's key that someone keeps in their account. Nobody can read it back. */
export const CabriCodeAccountProviderCredential = Schema.Struct({
  id: TrimmedNonEmptyString,
  provider: CabriCodeAccountProviderKind,
  label: Schema.String,
  envVarName: Schema.String,
  /** The last four characters at most. */
  secretHint: Schema.String,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeAccountProviderCredential = typeof CabriCodeAccountProviderCredential.Type;

/** Names that change how a shell, linker, runtime, or sandbox runs rather than naming an API key. */
export const RESERVED_PROVIDER_ENV_VAR =
  /^(?:PATH|HOME|USER|SHELL|ENV|IFS|BASH_ENV|BASH_FUNC.*|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|PS4|LD_.*|DYLD_.*|GCONV_PATH|DOCKER_.*|NODE_(?:OPTIONS|PATH|EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED)|PYTHON(?:PATH|HOME|STARTUP)|PERL5?(?:OPT|LIB)|RUBY(?:OPT|LIB)|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|GIT_(?:SSH|SSH_COMMAND|ASKPASS|EXEC_PATH|EXTERNAL_DIFF|CONFIG.*)|CABRICODE_SANDBOX_.*|BETTER_AUTH_.*)$/;

/**
 * Replaces the caller's credential of the same `envVarName`, if there is one. The cloud refuses a
 * name that `RESERVED_PROVIDER_ENV_VAR` matches.
 */
export const CabriCodeAccountProviderCredentialUpsertInput = Schema.Struct({
  provider: CabriCodeAccountProviderKind,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(80), Schema.isPattern(/^\P{Cc}*$/u)),
  envVarName: Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]{1,63}$/)),
  /** Never trimmed. A single line: the cloud refuses any `\r`, `\n`, or `\0` in it. */
  secret: Schema.RedactedFromValue(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4_096),
      Schema.isPattern(/\S/),
      Schema.isPattern(/^[^\0]*$/),
    ),
  ),
});
export type CabriCodeAccountProviderCredentialUpsertInput =
  typeof CabriCodeAccountProviderCredentialUpsertInput.Type;

/** What the sign-in page needs to offer a provider, and nothing about its configuration. */
export const CabriCodeSsoProviderSummary = Schema.Struct({
  providerId: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
  /** Always this, or older clients would refuse the whole list. `protocol` tells them apart. */
  kind: Schema.Literal("oidc"),
  /** A `saml` provider is opened at `/v1/auth/saml/:providerId/login`. */
  protocol: Schema.optionalKey(Schema.Literals(["oidc", "saml"])),
});
export type CabriCodeSsoProviderSummary = typeof CabriCodeSsoProviderSummary.Type;

// Issue scopes and repositories

/**
 * A scope's key, unique across the instance and immutable: it is the prefix of `WEB-12`. No
 * hyphens, or the number could not be told from the key.
 */
export const CabriCodeIssueScopeKey = Schema.String.check(
  Schema.isMaxLength(16),
  Schema.isPattern(/^[A-Z][A-Z0-9_]*$/),
).pipe(Schema.brand("CabriCodeIssueScopeKey"));
export type CabriCodeIssueScopeKey = typeof CabriCodeIssueScopeKey.Type;

/** `WEB-12`: the scope's key and the issue's number in it. */
export const CabriCodeIssueKey = Schema.String.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/),
).pipe(Schema.brand("CabriCodeIssueKey"));
export type CabriCodeIssueKey = typeof CabriCodeIssueKey.Type;

export const CabriCodeIssueScope = Schema.Struct({
  key: CabriCodeIssueScopeKey,
  name: TrimmedNonEmptyString,
  orgId: CabriCodeOrgId,
});
export type CabriCodeIssueScope = typeof CabriCodeIssueScope.Type;

export const CabriCodeIssueScopeList = Schema.Struct({
  /** The caller's `login` on every issue, so one read verifies a credential and names its owner. */
  viewer: TrimmedNonEmptyString,
  scopes: Schema.Array(CabriCodeIssueScope),
});
export type CabriCodeIssueScopeList = typeof CabriCodeIssueScopeList.Type;

export const CabriCodeIssueScopeCreateInput = CabriCodeIssueScope.mapFields(Struct.omit(["orgId"]));
export type CabriCodeIssueScopeCreateInput = typeof CabriCodeIssueScopeCreateInput.Type;

/** `repositoryGroupingKeyOf` of the checkout, so clones with different remotes agree. */
export const CabriCodeRepoKey = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
export type CabriCodeRepoKey = typeof CabriCodeRepoKey.Type;

/** Where a repository's issues live. A repository has one scope per org. */
export const CabriCodeRepoBinding = Schema.Struct({
  canonicalRepoKey: CabriCodeRepoKey,
  scopeKey: CabriCodeIssueScopeKey,
});
export type CabriCodeRepoBinding = typeof CabriCodeRepoBinding.Type;

// Issues

/** `TrackerIssueSummary` on the wire. `url` comes from the cloud's public origin. */
export const CabriCodeIssueSummary = IssueSummary.mapFields(
  Struct.omit(["tracker", "host", "scope"]),
);
export type CabriCodeIssueSummary = typeof CabriCodeIssueSummary.Type;

export const CabriCodeIssuePage = Schema.Struct({
  items: Schema.Array(CabriCodeIssueSummary),
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type CabriCodeIssuePage = typeof CabriCodeIssuePage.Type;

const ExternalLink = Schema.String.check(
  Schema.isMaxLength(2_048),
  Schema.isPattern(/^https?:\/\/\S+$/),
);
const ExternalLinks = Schema.Array(ExternalLink).check(Schema.isMaxLength(50));

/** `TrackerIssueDetail` on the wire, plus the external links no tracker port carries. */
export const CabriCodeIssueDetail = Schema.Struct({
  ...Struct.omit(IssueDetail.fields, [
    "tracker",
    "host",
    "scope",
    "projectId",
    "projectTitle",
    "writable",
    "capabilities",
  ]),
  externalLinks: ExternalLinks,
});
export type CabriCodeIssueDetail = typeof CabriCodeIssueDetail.Type;

/** Involvement is always the caller's own, so no viewer is sent. */
export const CabriCodeIssueListQuery = Schema.Struct({
  state: IssueListState,
  involvement: IssueInvolvement,
  sort: IssueListSort,
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(200)),
  query: IssueListInput.fields.query,
  labels: IssueListInput.fields.labels,
  assignee: IssueListInput.fields.assignee,
  cursor: Schema.optional(IssueCommentsPageInput.fields.cursor),
});
export type CabriCodeIssueListQuery = typeof CabriCodeIssueListQuery.Type;

export const CabriCodeIssueCreateInput = IssueCreateInput.mapFields(
  Struct.pick(["title", "body", "labels", "assignees"]),
);
export type CabriCodeIssueCreateInput = typeof CabriCodeIssueCreateInput.Type;

/** Only the present fields are written; each list is the whole set. */
export const CabriCodeIssueUpdateInput = Schema.Struct({
  ...Struct.pick(IssueUpdateInput.fields, ["title", "body", "labels", "assignees"]),
  externalLinks: Schema.optional(ExternalLinks),
});
export type CabriCodeIssueUpdateInput = typeof CabriCodeIssueUpdateInput.Type;

/** A thread working on an issue, on any machine. Its title stays on that machine. */
export const CabriCodeIssueThreadLink = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: TrimmedNonEmptyString,
  threadId: ThreadId,
  /** Null for a project with no git remote. */
  canonicalRepoKey: Schema.NullOr(CabriCodeRepoKey),
  source: ThreadIssueLinkSource,
  linkedAt: IsoDateTime,
});
export type CabriCodeIssueThreadLink = typeof CabriCodeIssueThreadLink.Type;

export const CabriCodeIssueThreadLinkInput = CabriCodeIssueThreadLink.mapFields(
  Struct.pick(["environmentId", "threadId", "canonicalRepoKey", "source"]),
);
export type CabriCodeIssueThreadLinkInput = typeof CabriCodeIssueThreadLinkInput.Type;

/** Every thread link the environment holds on one of the org's issues; absent ones are removed. */
export const CabriCodeEnvironmentThreadLinksInput = Schema.Struct({
  links: Schema.Array(
    Schema.Struct({
      scopeKey: CabriCodeIssueScopeKey,
      issueKey: CabriCodeIssueKey,
      ...Struct.pick(CabriCodeIssueThreadLink.fields, ["threadId", "canonicalRepoKey", "source"]),
    }),
  ).check(Schema.isMaxLength(2_000)),
});
export type CabriCodeEnvironmentThreadLinksInput = typeof CabriCodeEnvironmentThreadLinksInput.Type;

export const CabriCodeEnvironmentThreadLinksResult = Schema.Struct({
  /** Links to issues that are missing or not the caller's; the others were still stored. */
  skipped: Schema.Array(Schema.Struct({ issueKey: CabriCodeIssueKey, threadId: ThreadId })),
});
export type CabriCodeEnvironmentThreadLinksResult =
  typeof CabriCodeEnvironmentThreadLinksResult.Type;

/** Bounded, and without control characters. */
const shortText = (maxLength: number) =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(maxLength), Schema.isPattern(/^[^\p{Cc}]+$/u));

/**
 * What a linked machine says about itself, for its org's administrators. Names no project, path,
 * account, or secret.
 */
export const CabriCodeEnvironmentPostureInput = Schema.Struct({
  serverVersion: shortText(64),
  osPlatform: shortText(32),
  hostname: Schema.NullOr(shortText(253)),
  /** As `cabricode policy show` prints it. Null without a managed policy. */
  policyFingerprint: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9a-f]{12}$/))),
  policyOrganization: Schema.NullOr(shortText(200)),
  /** The kinds of providers that are switched on. */
  activeProviders: Schema.Array(shortText(64)).check(Schema.isMaxLength(32)),
});
export type CabriCodeEnvironmentPostureInput = typeof CabriCodeEnvironmentPostureInput.Type;

// Issue dispatch

export const CabriCodeDispatchStatus = Schema.Literals([
  "queued",
  "dispatched",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type CabriCodeDispatchStatus = typeof CabriCodeDispatchStatus.Type;

export const CabriCodeDispatchTriggerSource = Schema.Literals(["manual", "auto_rule", "chatops"]);
export type CabriCodeDispatchTriggerSource = typeof CabriCodeDispatchTriggerSource.Type;

/** What a prompt template may name. Anything else in braces stays as it is written. */
export const CABRICODE_DISPATCH_PLACEHOLDERS = [
  "{{issue.key}}",
  "{{issue.title}}",
  "{{issue.body}}",
  "{{issue.labels}}",
  "{{scope.key}}",
] as const;

export const CABRICODE_DISPATCH_DEFAULT_PROMPT = `Work on issue {{issue.key}}: {{issue.title}}

{{issue.body}}`;

/** Not trimmed, as a prompt is markdown. Postgres refuses a NUL. */
export const CabriCodeDispatchPromptTemplate = Schema.String.check(
  Schema.isMaxLength(8_192),
  Schema.isPattern(/^[^\0]*\S[^\0]*$/),
);

/** The provider and model the machine should use, by its own names. Without them it decides. */
export const CabriCodeDispatchProvider = shortText(64);
export const CabriCodeDispatchModel = shortText(128);

/** Through a rule, whose machine and prompt then apply, or straight to a machine. */
export const CabriCodeIssueDispatchInput = Schema.Union([
  Schema.Struct({ ruleId: TrimmedNonEmptyString }),
  Schema.Struct({
    targetEnvironmentId: EnvironmentId,
    promptTemplate: Schema.optional(CabriCodeDispatchPromptTemplate),
    defaultProvider: Schema.optional(CabriCodeDispatchProvider),
    defaultModel: Schema.optional(CabriCodeDispatchModel),
  }),
]);
export type CabriCodeIssueDispatchInput = typeof CabriCodeIssueDispatchInput.Type;

export const CabriCodeIssueDispatch = Schema.Struct({
  id: TrimmedNonEmptyString,
  scopeKey: CabriCodeIssueScopeKey,
  issueKey: CabriCodeIssueKey,
  environmentId: EnvironmentId,
  status: CabriCodeDispatchStatus,
  triggerSource: CabriCodeDispatchTriggerSource,
  createdAt: IsoDateTime,
});
export type CabriCodeIssueDispatch = typeof CabriCodeIssueDispatch.Type;

/** Everything the machine needs to start, which only the claim that won gets. */
export const CabriCodeClaimedDispatch = Schema.Struct({
  ...CabriCodeIssueDispatch.fields,
  issueTitle: TrimmedNonEmptyString,
  issueUrl: TrimmedNonEmptyString,
  prompt: Schema.String,
  defaultProvider: Schema.NullOr(Schema.String),
  defaultModel: Schema.NullOr(Schema.String),
});
export type CabriCodeClaimedDispatch = typeof CabriCodeClaimedDispatch.Type;

const CABRICODE_DISPATCH_ERROR_MAX_LENGTH = 500;

/** A failed dispatch may name its thread too: it can have started and then gone wrong. */
export const CabriCodeDispatchCompleteInput = Schema.Struct({
  status: Schema.Literals(["completed", "failed"]),
  threadId: Schema.optional(ThreadId.check(Schema.isMaxLength(256))),
  canonicalRepoKey: Schema.optional(Schema.NullOr(CabriCodeRepoKey)),
  errorMessage: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.isMaxLength(CABRICODE_DISPATCH_ERROR_MAX_LENGTH),
      Schema.isPattern(/^[^\0]*$/),
    ),
  ),
});
export type CabriCodeDispatchCompleteInput = typeof CabriCodeDispatchCompleteInput.Type;

// Inbound ChatOps

export const CabriCodeChatOpsProvider = Schema.Literals(["slack", "generic"]);
export type CabriCodeChatOpsProvider = typeof CabriCodeChatOpsProvider.Type;

const ChatOpsLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(100));

/** The JSON a `generic` endpoint takes. */
export const CabriCodeChatOpsIssueInput = Schema.Struct({
  title: IssueCreateInput.fields.title,
  body: Schema.optional(IssueCreateInput.fields.body),
  labels: Schema.optional(Schema.Array(ChatOpsLabel).check(Schema.isMaxLength(20))),
  externalUrl: Schema.optional(ExternalLink),
  /** False only files the issue. True needs a rule that can run. */
  dispatch: Schema.optional(Schema.Boolean),
  /** Instead of the endpoint's own rule. */
  ruleId: Schema.optional(TrimmedNonEmptyString),
});
export type CabriCodeChatOpsIssueInput = typeof CabriCodeChatOpsIssueInput.Type;

// Usage reporting

/** A UTC calendar day. */
export const CabriCodeUtcDay = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

/** The largest value of the integer column it is stored in. */
const TurnCount = NonNegativeInt.check(Schema.isLessThanOrEqualTo(2_147_483_647));

/**
 * What one person used of one model on one UTC day: counts alone, never what was written. Totals
 * of the day so far rather than an increment, so that sending one twice changes nothing.
 */
export const CabriCodeUsageBucketInput = Schema.Struct({
  bucketDate: CabriCodeUtcDay,
  provider: shortText(64),
  model: shortText(128),
  /** Answers of the model, as the provider recorded them. */
  turnCount: TurnCount,
  /** Without what was read from or written to the cache. */
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  cacheReadTokens: NonNegativeInt,
  cacheWriteTokens: NonNegativeInt,
  estimatedCostUsdMicros: NonNegativeInt,
  /** Who used it, when that was not the machine's owner: an active member of the org. */
  actorUserId: Schema.optional(shortText(256)),
});
export type CabriCodeUsageBucketInput = typeof CabriCodeUsageBucketInput.Type;

export const CABRICODE_USAGE_REPORT_MAX_BUCKETS = 100;

/** A machine's credential already says which machine and org it is; a session has to name both. */
export const CabriCodeUsageReportInput = Schema.Struct({
  environmentId: Schema.optional(EnvironmentId.check(Schema.isMaxLength(256))),
  orgId: Schema.optional(CabriCodeOrgId),
  buckets: Schema.Array(CabriCodeUsageBucketInput).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CABRICODE_USAGE_REPORT_MAX_BUCKETS),
  ),
});
export type CabriCodeUsageReportInput = typeof CabriCodeUsageReportInput.Type;

export const CabriCodeUsageReportResult = Schema.Struct({
  /** Buckets now on record. One that counts nothing is not kept. */
  accepted: NonNegativeInt,
  /** False while the org has not opted in, and then nothing was kept. */
  reportingEnabled: Schema.Boolean,
});
export type CabriCodeUsageReportResult = typeof CabriCodeUsageReportResult.Type;

// Budgets

/** The whole org, one of its teams, or one of its members. */
export const CabriCodeBudgetScopeType = Schema.Literals(["org", "team", "user"]);
export type CabriCodeBudgetScopeType = typeof CabriCodeBudgetScopeType.Type;

/** A UTC calendar month, `YYYY-MM`. */
export const CabriCodeUtcMonth = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}$/));

/** Estimates that machines reported, over the UTC month so far. */
export const CabriCodeBudgetSpend = {
  monthlyUsdLimitMicros: Schema.NullOr(PositiveInt),
  monthlyTokenLimit: Schema.NullOr(PositiveInt),
  currentUsdMicros: NonNegativeInt,
  currentTokens: NonNegativeInt,
  /** Of the limit that is closer, rounded down. */
  percentUsed: NonNegativeInt,
};

/** A budget that covers the caller and is nearly or wholly used up. It never blocks anything. */
export const CabriCodeBudgetNotice = Schema.Struct({
  budgetId: TrimmedNonEmptyString,
  scopeType: CabriCodeBudgetScopeType,
  /** The name of the caller's own org or team, or of the caller. */
  scopeLabel: Schema.String,
  status: Schema.Literals(["warning", "exceeded"]),
  month: CabriCodeUtcMonth,
  ...CabriCodeBudgetSpend,
});
export type CabriCodeBudgetNotice = typeof CabriCodeBudgetNotice.Type;

export const CabriCodeBudgetStatus = Schema.Struct({
  budgets: Schema.Array(CabriCodeBudgetNotice),
});
export type CabriCodeBudgetStatus = typeof CabriCodeBudgetStatus.Type;

/**
 * What to read again; never the content itself. `reset` opens every connection, since missed
 * events are not replayed.
 */
export const CabriCodeIssueStreamEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("reset") }),
  Schema.Struct({
    type: Schema.Literals(["issue", "thread-links"]),
    scopeKey: CabriCodeIssueScopeKey,
    issueKey: CabriCodeIssueKey,
  }),
]);
export type CabriCodeIssueStreamEvent = typeof CabriCodeIssueStreamEvent.Type;

// Shared conversations

/** Of a whole create request, so of the content and everything sent beside it. */
export const SHARED_THREAD_MAX_BYTES = 2 * 1024 * 1024;
export const SHARED_THREAD_TITLE_MAX_LENGTH = 512;
const SHARED_THREAD_ID_MAX_LENGTH = 191;

/** `org`: every member of the org. `link`: whoever holds the secret link. */
export const CabriCodeSharedThreadVisibility = Schema.Literals(["org", "link"]);
export type CabriCodeSharedThreadVisibility = typeof CabriCodeSharedThreadVisibility.Type;

/** `agent` is a prompt no person typed: another agent's, or a scheduled task's. */
export const CabriCodeSharedThreadItemKind = Schema.Literals([
  "user",
  "guest",
  "agent",
  "assistant",
  "reasoning",
  "plan",
]);
export type CabriCodeSharedThreadItemKind = typeof CabriCodeSharedThreadItemKind.Type;

export const CabriCodeSharedThreadItem = Schema.Struct({
  kind: CabriCodeSharedThreadItemKind,
  /** Markdown. */
  text: Schema.String,
});
export type CabriCodeSharedThreadItem = typeof CabriCodeSharedThreadItem.Type;

export const CabriCodeSharedThreadContent = Schema.Struct({
  version: Schema.Literal(1),
  repository: Schema.NullOr(CabriCodeRepoKey),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  items: Schema.Array(CabriCodeSharedThreadItem),
});
export type CabriCodeSharedThreadContent = typeof CabriCodeSharedThreadContent.Type;

const SharedThreadTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(SHARED_THREAD_TITLE_MAX_LENGTH),
);

/** Never carries the content, nor anything about the link's secret. */
export const CabriCodeSharedThreadSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** These three are absent for someone reading through a link. */
  orgId: Schema.optionalKey(CabriCodeOrgId),
  environmentId: Schema.optionalKey(EnvironmentId),
  threadId: Schema.optionalKey(ThreadId),
  title: SharedThreadTitle,
  projectTitle: SharedThreadTitle,
  visibility: CabriCodeSharedThreadVisibility,
  /** Null once that account is gone. */
  createdByUserId: Schema.NullOr(Schema.String),
  createdByName: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  expiresAt: Schema.NullOr(IsoDateTime),
  revokedAt: Schema.NullOr(IsoDateTime),
});
export type CabriCodeSharedThreadSummary = typeof CabriCodeSharedThreadSummary.Type;

export const CabriCodeSharedThreadDetail = Schema.Struct({
  summary: CabriCodeSharedThreadSummary,
  content: CabriCodeSharedThreadContent,
});
export type CabriCodeSharedThreadDetail = typeof CabriCodeSharedThreadDetail.Type;

/** The row outlives the content, so nothing in it may be large. Postgres refuses a NUL. */
const isStorableId = [
  Schema.isMaxLength(SHARED_THREAD_ID_MAX_LENGTH),
  Schema.isPattern(/^[^\x00-\x1f\x7f]+$/),
] as const;

export const CabriCodeSharedThreadCreateInput = Schema.Struct({
  /** Not checked against the org's machines: one that is not linked can share as well. */
  environmentId: EnvironmentId.check(...isStorableId),
  threadId: ThreadId.check(...isStorableId),
  title: SharedThreadTitle,
  projectTitle: SharedThreadTitle,
  visibility: CabriCodeSharedThreadVisibility,
  /** Null keeps it until it is revoked, which a link cannot ask for. */
  expiresInDays: Schema.NullOr(Schema.Literals([1, 7, 30])),
  content: CabriCodeSharedThreadContent,
}).check(
  Schema.makeFilter(
    ({ visibility, expiresInDays }) =>
      visibility === "org" || expiresInDays !== null || "a shared link must expire",
  ),
);
export type CabriCodeSharedThreadCreateInput = typeof CabriCodeSharedThreadCreateInput.Type;

export const CabriCodeSharedThreadCreateResult = Schema.Struct({
  snapshot: CabriCodeSharedThreadSummary,
  /** The only time a link's secret is ever returned. */
  url: TrimmedNonEmptyString,
});
export type CabriCodeSharedThreadCreateResult = typeof CabriCodeSharedThreadCreateResult.Type;

const SharedThreadCursor = TrimmedNonEmptyString.check(Schema.isMaxLength(512));

export const CabriCodeSharedThreadListQuery = Schema.Struct({
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
  cursor: Schema.optional(SharedThreadCursor),
});
export type CabriCodeSharedThreadListQuery = typeof CabriCodeSharedThreadListQuery.Type;

/** Newest first. */
export const CabriCodeSharedThreadListPage = Schema.Struct({
  items: Schema.Array(CabriCodeSharedThreadSummary),
  nextCursor: Schema.NullOr(SharedThreadCursor),
});
export type CabriCodeSharedThreadListPage = typeof CabriCodeSharedThreadListPage.Type;

// Org themes and workspace defaults

/** Not one of the built-in themes, which `cabricodeOrgTheme.ts` in `packages/shared` lists. */
export const CabriCodeOrgThemeId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/),
);
export const ORG_THEME_LABEL_MAX_LENGTH = 48;
export const ORG_THEME_CSS_MAX_BYTES = 64 * 1024;

const ThemeColorRecord = Schema.Record(
  Schema.String.check(Schema.isMaxLength(64)),
  Schema.String.check(Schema.isMaxLength(128)),
);
const ThemeSyntaxRecord = Schema.Record(
  Schema.String.check(Schema.isMaxLength(128)),
  Schema.Struct({
    color: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(32))),
    font_style: Schema.optionalKey(Schema.Literals(["italic", "normal"])),
    font_weight: Schema.optionalKey(Schema.Literals([400, 700])),
  }),
);
const byAppearance = <S extends Schema.Top>(schema: S) =>
  Schema.Struct({ light: Schema.optionalKey(schema), dark: Schema.optionalKey(schema) });

/** `ThemeDefinition` of `packages/shared`, without its id and label. */
export const CabriCodeThemeDefinition = Schema.Struct({
  appearance: Schema.Literals(["light", "dark"]),
  /** By color role. A role left out gets the stock color. */
  colors: ThemeColorRecord,
  /** The other appearance's colors. Without them the theme has one appearance. */
  variants: Schema.optionalKey(byAppearance(ThemeColorRecord)),
  syntax: Schema.optionalKey(byAppearance(ThemeSyntaxRecord)),
  /** For web and desktop. It can load no file and run no script. */
  css: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(ORG_THEME_CSS_MAX_BYTES))),
});
export type CabriCodeThemeDefinition = typeof CabriCodeThemeDefinition.Type;

export const CabriCodeOrgTheme = Schema.Struct({
  /** Unique in the org. */
  themeId: CabriCodeOrgThemeId,
  label: TrimmedNonEmptyString,
  definition: CabriCodeThemeDefinition,
});
export type CabriCodeOrgTheme = typeof CabriCodeOrgTheme.Type;

export const CabriCodeAppearanceMode = Schema.Literals(["light", "dark", "system"]);
export type CabriCodeAppearanceMode = typeof CabriCodeAppearanceMode.Type;

/** A model's slug, or `<provider>/<slug>` for one provider's alone. */
export const CabriCodeModelIdentifier = TrimmedNonEmptyString.check(
  Schema.isMaxLength(200),
  Schema.isPattern(/^\P{Cc}+$/u),
);

/**
 * What an org starts its members with. Clients apply each value once for every time it was set, and
 * then leave it to the person, except a theme that is locked.
 */
export const CabriCodeWorkspaceDefaults = Schema.Struct({
  /** Null is no default. An empty string is the stock theme. */
  defaultThemeId: Schema.NullOr(Schema.String),
  /** Also moves when the lock changes, and when the default is pushed again. */
  defaultThemeSetAt: Schema.NullOr(IsoDateTime),
  /** Everyone gets the default theme and cannot choose another. Light or dark stays their choice. */
  themeLocked: Schema.Boolean,
  defaultAppearance: Schema.NullOr(CabriCodeAppearanceMode),
  defaultAppearanceSetAt: Schema.NullOr(IsoDateTime),
  /** `StoredSidebarRowLayout` of `packages/shared`. */
  defaultSidebarRowLayout: Schema.NullOr(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  defaultSidebarRowLayoutSetAt: Schema.NullOr(IsoDateTime),
  /** Listed first in model pickers. */
  recommendedModels: Schema.Array(CabriCodeModelIdentifier),
  /** Left out of model pickers. A thread that already uses one keeps it. */
  hiddenModels: Schema.Array(CabriCodeModelIdentifier),
  defaultProvider: Schema.NullOr(Schema.String),
  defaultModel: Schema.NullOr(Schema.String),
});
export type CabriCodeWorkspaceDefaults = typeof CabriCodeWorkspaceDefaults.Type;

export const CabriCodeOrgWorkspaceDefaults = Schema.Struct({
  orgId: CabriCodeOrgId,
  organizationName: TrimmedNonEmptyString,
  themes: Schema.Array(CabriCodeOrgTheme),
  ...CabriCodeWorkspaceDefaults.fields,
});
export type CabriCodeOrgWorkspaceDefaults = typeof CabriCodeOrgWorkspaceDefaults.Type;

// Org skills

/** Of the content as UTF-8. */
export const CABRICODE_ORG_SKILL_CONTENT_MAX_BYTES = 128 * 1024;
/** Machines name a folder after it, so it never has a dot or a slash. */
export const CABRICODE_ORG_SKILL_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const CabriCodeOrgSkillKind = Schema.Literals(["skill", "prompt", "agent_profile"]);
export type CabriCodeOrgSkillKind = typeof CabriCodeOrgSkillKind.Type;

const SkillModelName = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const SkillModelNames = Schema.Array(SkillModelName).check(Schema.isMaxLength(100));
/** For whoever invokes the skill. Neither the cloud nor the sync enforces it. */
export const CabriCodeOrgSkillModelPolicy = Schema.Struct({
  allowedModels: Schema.optional(SkillModelNames),
  blockedModels: Schema.optional(SkillModelNames),
  preferredModel: Schema.optional(SkillModelName),
  preferredProvider: Schema.optional(SkillModelName),
});
export type CabriCodeOrgSkillModelPolicy = typeof CabriCodeOrgSkillModelPolicy.Type;

/** What a member and a linked machine see of a skill. */
export const CabriCodeOrgSkill = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** Null for the whole org. */
  teamId: Schema.NullOr(Schema.String),
  /** Unique in the org. A plain string: whoever builds a path from it checks it again. */
  slug: Schema.String,
  name: Schema.String,
  description: Schema.String,
  kind: CabriCodeOrgSkillKind,
  /** Markdown. */
  content: Schema.String,
  modelPolicy: Schema.NullOr(CabriCodeOrgSkillModelPolicy),
  /** Goes up with every change to what the skill says, but not with its team or `enabled`. */
  version: PositiveInt,
  updatedAt: IsoDateTime,
});
export type CabriCodeOrgSkill = typeof CabriCodeOrgSkill.Type;

export const CabriCodeOrgSkillList = Schema.Struct({
  /** Changes with the list: a machine that has this one already writes nothing. */
  digest: TrimmedNonEmptyString,
  /** By slug, and only those that are enabled. */
  skills: Schema.Array(CabriCodeOrgSkill),
});
export type CabriCodeOrgSkillList = typeof CabriCodeOrgSkillList.Type;

// Guest links

/**
 * What an org allows of the links that a linked machine gives to people without an account. The
 * machine enforces it, and a link never lasts longer than the machine itself allows.
 */
export const CabriCodeGuestPolicy = Schema.Struct({
  /** Off refuses new links, and what guests write through those that are open. */
  allowGuestLinks: Schema.Boolean,
  /** How many may be open at once on one machine; null is no limit. */
  maxGuestLinksPerEnv: Schema.NullOr(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
  /** The longest a new link may last; null is the machine's own limit. */
  maxGuestLinkHours: Schema.NullOr(PositiveInt.check(Schema.isLessThanOrEqualTo(720))),
  /** `read` lets guests follow a conversation without writing in it. */
  maxGuestPermission: Schema.Literals(["read", "prompt"]),
});
export type CabriCodeGuestPolicy = typeof CabriCodeGuestPolicy.Type;

export const CABRICODE_DEFAULT_GUEST_POLICY: CabriCodeGuestPolicy = {
  allowGuestLinks: true,
  maxGuestLinksPerEnv: null,
  maxGuestLinkHours: null,
  maxGuestPermission: "prompt",
};

// Handoffs

const isPlainId = [
  Schema.isMaxLength(SHARED_THREAD_ID_MAX_LENGTH),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
] as const;

export const CabriCodeHandoffStatus = Schema.Literals(["open", "acknowledged", "resolved"]);
export type CabriCodeHandoffStatus = typeof CabriCodeHandoffStatus.Type;

export const HANDOFF_TITLE_MAX_LENGTH = 200;
export const HANDOFF_NOTE_MAX_LENGTH = 1_000;

/** Names are what people call themselves; an email address never appears here. */
export const CabriCodeHandoff = Schema.Struct({
  id: TrimmedNonEmptyString,
  orgId: CabriCodeOrgId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  note: Schema.String,
  fromUserId: Schema.String,
  fromName: Schema.String,
  /** Exactly one of these two is set, and `toName` is the name of it. */
  toUserId: Schema.NullOr(Schema.String),
  toTeamId: Schema.NullOr(Schema.String),
  toName: Schema.String,
  status: CabriCodeHandoffStatus,
  resolvedByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
});
export type CabriCodeHandoff = typeof CabriCodeHandoff.Type;

export const CabriCodeHandoffCreateInput = Schema.Struct({
  environmentId: EnvironmentId.check(...isPlainId),
  threadId: ThreadId.check(...isPlainId),
  /** Written by the sender, never taken from the conversation. */
  title: shortText(HANDOFF_TITLE_MAX_LENGTH),
  note: Schema.optional(
    Schema.String.check(
      Schema.isMaxLength(HANDOFF_NOTE_MAX_LENGTH),
      // Lines and tabs, but no other control characters.
      Schema.isPattern(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/),
    ),
  ),
  toUserId: Schema.optional(Schema.NullOr(shortText(256))),
  toTeamId: Schema.optional(Schema.NullOr(shortText(256))),
}).check(
  Schema.makeFilter(
    ({ toUserId, toTeamId }) =>
      (toUserId == null) !== (toTeamId == null) || "name either one person or one team",
  ),
);
export type CabriCodeHandoffCreateInput = typeof CabriCodeHandoffCreateInput.Type;

export const CabriCodeHandoffUpdateInput = Schema.Struct({ status: CabriCodeHandoffStatus });
export type CabriCodeHandoffUpdateInput = typeof CabriCodeHandoffUpdateInput.Type;

export const CabriCodeHandoffListQuery = Schema.Struct({
  /** `inbox`, the default: to the caller or a team of theirs. `all`: those and the ones they sent. */
  box: Schema.optional(Schema.Literals(["inbox", "sent", "all"])),
  status: Schema.optional(CabriCodeHandoffStatus),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
  cursor: Schema.optional(SharedThreadCursor),
});
export type CabriCodeHandoffListQuery = typeof CabriCodeHandoffListQuery.Type;

/** Newest first. */
export const CabriCodeHandoffPage = Schema.Struct({
  items: Schema.Array(CabriCodeHandoff),
  nextCursor: Schema.NullOr(SharedThreadCursor),
});
export type CabriCodeHandoffPage = typeof CabriCodeHandoffPage.Type;

/** Whom the caller can hand a conversation to: the org's other active members, and its teams. */
export const CabriCodeHandoffRecipients = Schema.Struct({
  members: Schema.Array(Schema.Struct({ userId: Schema.String, displayName: Schema.String })),
  teams: Schema.Array(Schema.Struct({ teamId: Schema.String, name: Schema.String })),
});
export type CabriCodeHandoffRecipients = typeof CabriCodeHandoffRecipients.Type;

// Presence

/** How long someone counts as present after their client last said so. */
export const CABRICODE_PRESENCE_TTL_SECONDS = 45;

export const CabriCodePresenceState = Schema.Literals(["viewing", "typing", "idle"]);
export type CabriCodePresenceState = typeof CabriCodePresenceState.Type;

export const CabriCodePresenceThread = Schema.Struct({
  environmentId: EnvironmentId.check(...isPlainId),
  threadId: ThreadId.check(...isPlainId),
});
export type CabriCodePresenceThread = typeof CabriCodePresenceThread.Type;

export const CabriCodePresenceInput = Schema.Struct({
  ...CabriCodePresenceThread.fields,
  state: CabriCodePresenceState,
  deviceLabel: Schema.optional(shortText(CABRICODE_DEVICE_LABEL_MAX_LENGTH)),
});
export type CabriCodePresenceInput = typeof CabriCodePresenceInput.Type;

/** One entry for each person, whatever they have open. */
export const CabriCodePresenceParticipant = Schema.Struct({
  userId: Schema.String,
  displayName: Schema.String,
  state: CabriCodePresenceState,
  deviceLabel: Schema.optionalKey(Schema.String),
  updatedAt: IsoDateTime,
});
export type CabriCodePresenceParticipant = typeof CabriCodePresenceParticipant.Type;

export const CabriCodePresenceList = Schema.Struct({
  participants: Schema.Array(CabriCodePresenceParticipant),
});
export type CabriCodePresenceList = typeof CabriCodePresenceList.Type;

// Sandboxes

/** What creates and stops an org's sandboxes. */
export const CabriCodeSandboxDriver = Schema.Literals(["webhook"]);
export type CabriCodeSandboxDriver = typeof CabriCodeSandboxDriver.Type;

/** All but the last two count against the limits of a template. */
export const CabriCodeSandboxStatus = Schema.Literals([
  "provisioning",
  "running",
  "stopping",
  "stopped",
  "failed",
]);
export type CabriCodeSandboxStatus = typeof CabriCodeSandboxStatus.Type;

const NoControlCharacters = Schema.isPattern(/^\P{Cc}*$/u);
const SandboxText = (maxLength: number) =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(maxLength), NoControlCharacters);
export const CabriCodeSandboxName = SandboxText(120);
const SandboxRepoUrl = SandboxText(2_048);
const SandboxSize = (maximum: number) =>
  Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(maximum));
const SandboxMinutes = (minimum: number, maximum: number, byDefault: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum })).pipe(
    Schema.withDecodingDefault(Effect.succeed(byDefault)),
  );

/** Everything but the two times is for the provisioner to act on. */
export const CabriCodeSandboxConfig = Schema.Struct({
  image: Schema.optionalKey(SandboxText(512)),
  cpuCores: Schema.optionalKey(SandboxSize(256)),
  memoryGb: Schema.optionalKey(SandboxSize(4_096)),
  diskGb: Schema.optionalKey(SandboxSize(65_536)),
  /** Without a heartbeat for this long, the sandbox is stopped. */
  idleTimeoutMinutes: SandboxMinutes(5, 1_440, 60),
  /** The sandbox is stopped after this long, whatever happens in it. */
  maxLifetimeMinutes: SandboxMinutes(15, 10_080, 480),
  /** Addresses that a repository has to be, or be under. Without them, any https:// one will do. */
  allowedRepos: Schema.optionalKey(
    Schema.Array(SandboxRepoUrl).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  ),
  region: Schema.optionalKey(SandboxText(120)),
  /** Not for secrets: the org's administrators and its compliance tokens read them. */
  envDefaults: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)),
      Schema.String.check(Schema.isMaxLength(4_096), NoControlCharacters),
    ).check(Schema.isMaxProperties(50)),
  ),
  /** Whether whoever launches keeps their files from one sandbox to the next. True when absent. */
  persistentUserVolume: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether the provisioner gets the provider credentials of whoever launches, as `providerEnv`.
   * True when absent.
   */
  injectRequesterCredentials: Schema.optionalKey(Schema.Boolean),
});
export type CabriCodeSandboxConfig = typeof CabriCodeSandboxConfig.Type;

/** What a member picks from. Never says where the provisioner is, nor the environment defaults. */
export const CabriCodeSandboxTemplateSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  slug: Schema.String,
  description: Schema.String,
  config: CabriCodeSandboxConfig.mapFields(Struct.omit(["envDefaults"])),
  maxConcurrentPerUser: PositiveInt,
  maxConcurrentPerOrg: PositiveInt,
  defaultGrantAccessLevel: CabriCodeGrantAccessLevel,
});
export type CabriCodeSandboxTemplateSummary = typeof CabriCodeSandboxTemplateSummary.Type;

export const CabriCodeSandbox = Schema.Struct({
  id: TrimmedNonEmptyString,
  orgId: CabriCodeOrgId,
  /** Null once the template is deleted, which only a sandbox that has ended allows. */
  templateId: Schema.NullOr(Schema.String),
  templateName: Schema.NullOr(Schema.String),
  requestedByUserId: Schema.String,
  requestedByName: Schema.String,
  requestedByEmail: Schema.String,
  label: Schema.String,
  repoUrl: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  /** What the provisioner says it runs as. A label, which grants nothing. */
  environmentId: Schema.NullOr(Schema.String),
  /** The provisioner's own name for it. */
  externalId: Schema.NullOr(Schema.String),
  status: CabriCodeSandboxStatus,
  idleExpiresAt: IsoDateTime,
  maxExpiresAt: IsoDateTime,
  lastActivityAt: IsoDateTime,
  errorMessage: Schema.NullOr(Schema.String),
  stoppedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeSandbox = typeof CabriCodeSandbox.Type;

export const CabriCodeSandboxLaunchInput = Schema.Struct({
  templateId: TrimmedNonEmptyString,
  label: CabriCodeSandboxName,
  repoUrl: Schema.optional(SandboxRepoUrl),
  /** Neither an option of git nor a name that git refuses. */
  branch: Schema.optional(
    Schema.String.check(
      Schema.isMaxLength(120),
      Schema.isPattern(/^(?![-/.])(?!.*\.\.)[^\s~^:?*[\\\p{Cc}]+$/u),
    ),
  ),
});
export type CabriCodeSandboxLaunchInput = typeof CabriCodeSandboxLaunchInput.Type;

/** What a provisioner may call itself or its sandbox. */
const SandboxExternalName = SandboxText(200);

/** The answer to `create`. Without a status, the provisioner reports back once it is running. */
export const CabriCodeSandboxCreateAnswer = Schema.Struct({
  externalId: SandboxExternalName,
  status: Schema.optional(Schema.Literals(["provisioning", "running"])),
  environmentId: Schema.optional(Schema.NullOr(SandboxExternalName)),
});
export type CabriCodeSandboxCreateAnswer = typeof CabriCodeSandboxCreateAnswer.Type;

/** What a provisioner reports later, signed with the template's secret. */
export const CabriCodeSandboxCallbackInput = Schema.Struct({
  status: Schema.Literals(["running", "stopped", "failed"]),
  /** Checked against the address: every sandbox of a template shares one secret. */
  instanceId: Schema.String,
  externalId: Schema.optional(Schema.NullOr(SandboxExternalName)),
  environmentId: Schema.optional(Schema.NullOr(SandboxExternalName)),
  errorMessage: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CabriCodeSandboxCallbackInput = typeof CabriCodeSandboxCallbackInput.Type;

const OrgParams = { orgId: CabriCodeOrgId };
const ScopeParams = { scopeKey: CabriCodeIssueScopeKey };
const IssueParams = { ...ScopeParams, issueKey: CabriCodeIssueKey };

const ReadErrors = [CabriCodeNotFoundError, CabriCodeValidationError] as const;
/** Unauthorized when the org wants a more recent sign-in. */
const WriteErrors = [...ReadErrors, CabriCodeForbiddenError, CabriCodeAuthError] as const;
/** Every role may read, but an org may refuse the credential they read with. */
const OrgReadErrors = WriteErrors;

const OrgsGroup = HttpApiGroup.make("orgs")
  .add(
    HttpApiEndpoint.get("list", "/v1/orgs", {
      success: Schema.Struct({ orgs: Schema.Array(CabriCodeOrg) }),
      // Every org of theirs refuses the sign-in.
      error: [CabriCodeForbiddenError, CabriCodeAuthError],
    }),
  )
  .middleware(CabriCodeCloudAuth);

/** A session only: an API key must not outlive a password change, nor move the person's org. */
const AccountGroup = HttpApiGroup.make("account")
  .add(
    HttpApiEndpoint.get("getActiveOrg", "/v1/account/active-org", {
      success: CabriCodeActiveOrgState,
    }),
    HttpApiEndpoint.put("setActiveOrg", "/v1/account/active-org", {
      payload: CabriCodeActiveOrgInput,
      success: CabriCodeActiveOrg,
      error: WriteErrors,
    }),
    HttpApiEndpoint.post("leaveOrg", "/v1/orgs/:orgId/leave", {
      params: OrgParams,
      success: CabriCodeLeaveOrgResult,
      // The last owner cannot leave.
      error: [...WriteErrors, CabriCodeConflictError],
    }),
    HttpApiEndpoint.post("changePassword", "/v1/account/password", {
      payload: CabriCodeChangePasswordInput,
      success: CabriCodeChangePasswordResult,
      error: [
        CabriCodeForbiddenError,
        CabriCodeValidationError,
        // An account that only signs in through a provider has no password to change.
        CabriCodeConflictError,
        CabriCodeRateLimitError,
      ],
    }),
    HttpApiEndpoint.get("listSessions", "/v1/account/sessions", {
      success: Schema.Struct({ sessions: Schema.Array(CabriCodeAccountSession) }),
    }),
    HttpApiEndpoint.delete("revokeSession", "/v1/account/sessions/:sessionId", {
      params: { sessionId: TrimmedNonEmptyString },
      success: Schema.Struct({ revoked: Schema.Literal(true) }),
      error: ReadErrors,
    }),
    HttpApiEndpoint.get("listProviderCredentials", "/v1/account/provider-credentials", {
      success: Schema.Struct({
        credentials: Schema.Array(CabriCodeAccountProviderCredential),
      }),
    }),
    HttpApiEndpoint.put("saveProviderCredential", "/v1/account/provider-credentials", {
      payload: CabriCodeAccountProviderCredentialUpsertInput,
      success: CabriCodeAccountProviderCredential,
      error: CabriCodeValidationError,
    }),
    HttpApiEndpoint.delete(
      "deleteProviderCredential",
      "/v1/account/provider-credentials/:credentialId",
      {
        params: { credentialId: TrimmedNonEmptyString },
        success: HttpApiSchema.NoContent,
        error: ReadErrors,
      },
    ),
  )
  .middleware(CabriCodeSessionAuth);

/** Public: the sign-in page reads it. */
const SsoDiscoveryGroup = HttpApiGroup.make("ssoDiscovery").add(
  HttpApiEndpoint.get("list", "/v1/auth/sso-providers", {
    success: Schema.Struct({
      providers: Schema.Array(CabriCodeSsoProviderSummary),
      /**
       * Where a sign-in through a provider has to run: the dashboard is often served elsewhere.
       * Absent from a server older than the client.
       */
      authOrigin: Schema.optionalKey(Schema.String),
    }),
  }),
);

const IssueScopesGroup = HttpApiGroup.make("issueScopes")
  .add(
    HttpApiEndpoint.get("list", "/v1/issue-scopes", {
      success: CabriCodeIssueScopeList,
      error: [CabriCodeForbiddenError, CabriCodeAuthError],
    }),
    HttpApiEndpoint.post("create", "/v1/orgs/:orgId/issue-scopes", {
      params: OrgParams,
      payload: CabriCodeIssueScopeCreateInput,
      success: CabriCodeIssueScope,
      error: [...WriteErrors, CabriCodeConflictError],
    }),
    HttpApiEndpoint.get("listRepoBindings", "/v1/orgs/:orgId/repo-bindings", {
      params: OrgParams,
      success: Schema.Struct({ bindings: Schema.Array(CabriCodeRepoBinding) }),
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.put("setRepoBinding", "/v1/orgs/:orgId/repo-bindings", {
      params: OrgParams,
      payload: CabriCodeRepoBinding,
      success: HttpApiSchema.NoContent,
      error: WriteErrors,
    }),
    HttpApiEndpoint.delete("removeRepoBinding", "/v1/orgs/:orgId/repo-bindings", {
      params: OrgParams,
      query: { canonicalRepoKey: CabriCodeRepoKey },
      success: HttpApiSchema.NoContent,
      error: WriteErrors,
    }),
  )
  .middleware(CabriCodeCloudAuth);

const IssuesGroup = HttpApiGroup.make("issues")
  .add(
    HttpApiEndpoint.get("list", "/v1/issue-scopes/:scopeKey/issues", {
      params: ScopeParams,
      query: CabriCodeIssueListQuery,
      success: CabriCodeIssuePage,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.post("create", "/v1/issue-scopes/:scopeKey/issues", {
      params: ScopeParams,
      payload: CabriCodeIssueCreateInput,
      success: IssueCreateResult,
      error: WriteErrors,
    }),
    HttpApiEndpoint.get("candidates", "/v1/issue-scopes/:scopeKey/candidates", {
      params: ScopeParams,
      query: {
        query: Schema.optional(
          Schema.String.check(Schema.isMaxLength(ISSUE_CANDIDATES_QUERY_MAX_LENGTH)),
        ),
      },
      success: IssueCandidates,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.get("templates", "/v1/issue-scopes/:scopeKey/templates", {
      params: ScopeParams,
      success: IssueTemplateList,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.get("get", "/v1/issue-scopes/:scopeKey/issues/:issueKey", {
      params: IssueParams,
      success: CabriCodeIssueDetail,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.patch("update", "/v1/issue-scopes/:scopeKey/issues/:issueKey", {
      params: IssueParams,
      payload: CabriCodeIssueUpdateInput,
      success: HttpApiSchema.NoContent,
      error: WriteErrors,
    }),
    HttpApiEndpoint.post("setState", "/v1/issue-scopes/:scopeKey/issues/:issueKey/state", {
      params: IssueParams,
      payload: IssueSetStateInput.mapFields(Struct.pick(["state"])),
      success: HttpApiSchema.NoContent,
      error: WriteErrors,
    }),
    HttpApiEndpoint.get("comments", "/v1/issue-scopes/:scopeKey/issues/:issueKey/comments", {
      params: IssueParams,
      query: IssueCommentsPageInput.mapFields(Struct.pick(["cursor"])),
      success: IssueCommentsPage,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.post("comment", "/v1/issue-scopes/:scopeKey/issues/:issueKey/comments", {
      params: IssueParams,
      payload: IssueCommentInput.mapFields(Struct.pick(["body"])),
      success: HttpApiSchema.NoContent,
      error: WriteErrors,
    }),
    HttpApiEndpoint.post("setReaction", "/v1/issue-scopes/:scopeKey/issues/:issueKey/reactions", {
      params: IssueParams,
      payload: IssueReactionInput.mapFields(Struct.pick(["subjectId", "content", "reacted"])),
      success: HttpApiSchema.NoContent,
      error: WriteErrors,
    }),
    HttpApiEndpoint.get("threadLinks", "/v1/issue-scopes/:scopeKey/issues/:issueKey/thread-links", {
      params: IssueParams,
      success: Schema.Struct({ links: Schema.Array(CabriCodeIssueThreadLink) }),
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.post("linkThread", "/v1/issue-scopes/:scopeKey/issues/:issueKey/thread-links", {
      params: IssueParams,
      payload: CabriCodeIssueThreadLinkInput,
      success: HttpApiSchema.NoContent,
      error: WriteErrors,
    }),
    HttpApiEndpoint.delete(
      "unlinkThread",
      "/v1/issue-scopes/:scopeKey/issues/:issueKey/thread-links",
      {
        params: IssueParams,
        query: { environmentId: EnvironmentId, threadId: ThreadId },
        success: HttpApiSchema.NoContent,
        error: WriteErrors,
      },
    ),
    HttpApiEndpoint.put(
      "syncThreadLinks",
      "/v1/orgs/:orgId/environments/:environmentId/thread-links",
      {
        params: { ...OrgParams, environmentId: EnvironmentId },
        payload: CabriCodeEnvironmentThreadLinksInput,
        success: CabriCodeEnvironmentThreadLinksResult,
        error: WriteErrors,
      },
    ),
    HttpApiEndpoint.get("stream", "/v1/orgs/:orgId/issues/stream", {
      params: OrgParams,
      success: HttpApiSchema.StreamSse({
        data: CabriCodeIssueStreamEvent,
        // Reverse proxies commonly drop a response that is silent for 30 to 60 seconds.
        keepAlive: "25 seconds",
      }),
      error: OrgReadErrors,
    }),
  )
  .middleware(CabriCodeCloudAuth);

const EnvironmentPostureGroup = HttpApiGroup.make("environmentPosture")
  .add(
    // Only with the credential of this very machine.
    HttpApiEndpoint.post("report", "/v1/environments/:environmentId/posture", {
      params: { environmentId: EnvironmentId },
      payload: CabriCodeEnvironmentPostureInput,
      success: HttpApiSchema.NoContent,
      error: CabriCodeForbiddenError,
    }),
  )
  .middleware(CabriCodeCloudAuth);

const EnvironmentParams = { environmentId: EnvironmentId };
const DispatchParams = { ...EnvironmentParams, dispatchId: TrimmedNonEmptyString };

/** Conflicts are a suspended org, a machine that is not linked, or work another request took. */
const IssueDispatchClientGroup = HttpApiGroup.make("issueDispatchClient")
  .add(
    HttpApiEndpoint.post("dispatch", "/v1/issue-scopes/:scopeKey/issues/:issueKey/dispatch", {
      params: IssueParams,
      payload: CabriCodeIssueDispatchInput,
      success: CabriCodeIssueDispatch,
      error: [...WriteErrors, CabriCodeConflictError],
    }),
  )
  // Work for someone's machine is a person's decision: an agent must not start more agents.
  .middleware(CabriCodeSessionAuth)
  .add(
    // These three only with the credential of this very machine.
    HttpApiEndpoint.get("listQueued", "/v1/environments/:environmentId/dispatches", {
      params: EnvironmentParams,
      success: Schema.Struct({ dispatches: Schema.Array(CabriCodeIssueDispatch) }),
      error: [CabriCodeForbiddenError, CabriCodeAuthError],
    }).middleware(CabriCodeCloudAuth),
    HttpApiEndpoint.post("claim", "/v1/environments/:environmentId/dispatches/:dispatchId/claim", {
      params: DispatchParams,
      success: CabriCodeClaimedDispatch,
      error: [...WriteErrors, CabriCodeConflictError],
    }).middleware(CabriCodeCloudAuth),
    HttpApiEndpoint.post(
      "complete",
      "/v1/environments/:environmentId/dispatches/:dispatchId/complete",
      {
        params: DispatchParams,
        payload: CabriCodeDispatchCompleteInput,
        success: CabriCodeIssueDispatch,
        error: [...WriteErrors, CabriCodeConflictError],
      },
    ).middleware(CabriCodeCloudAuth),
  );

/** A machine's credential or a session JWT. API keys are refused. */
const UsageReportsGroup = HttpApiGroup.make("usageReports")
  .add(
    HttpApiEndpoint.post("report", "/v1/usage/report", {
      payload: CabriCodeUsageReportInput,
      success: CabriCodeUsageReportResult,
      error: [...WriteErrors, CabriCodeRateLimitError],
    }),
  )
  .middleware(CabriCodeCloudAuth);

/** Nobody else's spending: not of a team the caller is not in, nor of another member. */
const BudgetsClientGroup = HttpApiGroup.make("budgetsClient")
  .add(
    HttpApiEndpoint.get("status", "/v1/orgs/:orgId/budget-status", {
      params: OrgParams,
      success: CabriCodeBudgetStatus,
      error: OrgReadErrors,
    }),
  )
  .middleware(CabriCodeSessionAuth);

/** For every role, and for a machine in the org it is linked to. */
const OrgWorkspaceDefaultsGroup = HttpApiGroup.make("orgWorkspaceDefaults")
  .add(
    HttpApiEndpoint.get("get", "/v1/orgs/:orgId/workspace-defaults", {
      params: OrgParams,
      success: CabriCodeOrgWorkspaceDefaults,
      error: OrgReadErrors,
    }),
  )
  .middleware(CabriCodeCloudAuth);

/** For a member with a session or an API key, and for the org's own machines. */
const OrgSkillsClientGroup = HttpApiGroup.make("orgSkillsClient")
  .add(
    HttpApiEndpoint.get("list", "/v1/orgs/:orgId/skills", {
      params: OrgParams,
      success: CabriCodeOrgSkillList,
      error: OrgReadErrors,
    }),
  )
  .middleware(CabriCodeCloudAuth);

const SharedThreadsGroup = HttpApiGroup.make("sharedThreads")
  .add(
    HttpApiEndpoint.post("create", "/v1/orgs/:orgId/shared-threads", {
      params: OrgParams,
      payload: CabriCodeSharedThreadCreateInput,
      success: CabriCodeSharedThreadCreateResult,
      error: [...WriteErrors, CabriCodeRateLimitError],
    }),
    HttpApiEndpoint.get("list", "/v1/orgs/:orgId/shared-threads", {
      params: OrgParams,
      query: CabriCodeSharedThreadListQuery,
      success: CabriCodeSharedThreadListPage,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.delete("revoke", "/v1/orgs/:orgId/shared-threads/:snapshotId", {
      params: { ...OrgParams, snapshotId: TrimmedNonEmptyString },
      success: HttpApiSchema.NoContent,
      error: WriteErrors,
    }),
  )
  .middleware(CabriCodeSessionAuth);

/** No middleware: the handler takes a member's session JWT or the link's own `cabshare_` secret. */
const SharedThreadReaderGroup = HttpApiGroup.make("sharedThreadReader").add(
  HttpApiEndpoint.get("read", "/v1/shared-threads/:snapshotId", {
    params: { snapshotId: TrimmedNonEmptyString },
    headers: { authorization: Schema.optionalKey(Schema.String) },
    success: CabriCodeSharedThreadDetail,
    // Every refusal reads the same, so an id alone never says that a conversation exists.
    error: CabriCodeNotFoundError,
  }),
);

/** For people and for the org's machines, which enforce it. */
const GuestPolicyGroup = HttpApiGroup.make("guestPolicy")
  .add(
    HttpApiEndpoint.get("get", "/v1/orgs/:orgId/guest-policy", {
      params: OrgParams,
      success: CabriCodeGuestPolicy,
      error: OrgReadErrors,
    }),
  )
  .middleware(CabriCodeCloudAuth);

const HandoffParams = { ...OrgParams, handoffId: TrimmedNonEmptyString };

// No endpoint here may be called `create`: `CabriCodeSessionAuth` lets those send megabytes.
const HandoffsGroup = HttpApiGroup.make("handoffsClient")
  .add(
    HttpApiEndpoint.post("send", "/v1/orgs/:orgId/handoffs", {
      params: OrgParams,
      payload: CabriCodeHandoffCreateInput,
      success: CabriCodeHandoff,
      error: [...WriteErrors, CabriCodeRateLimitError],
    }),
    HttpApiEndpoint.get("list", "/v1/orgs/:orgId/handoffs", {
      params: OrgParams,
      query: CabriCodeHandoffListQuery,
      success: CabriCodeHandoffPage,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.get("recipients", "/v1/orgs/:orgId/handoff-recipients", {
      params: OrgParams,
      success: CabriCodeHandoffRecipients,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.patch("update", "/v1/orgs/:orgId/handoffs/:handoffId", {
      params: HandoffParams,
      payload: CabriCodeHandoffUpdateInput,
      success: CabriCodeHandoff,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.delete("delete", "/v1/orgs/:orgId/handoffs/:handoffId", {
      params: HandoffParams,
      success: HttpApiSchema.NoContent,
      error: WriteErrors,
    }),
  )
  .middleware(CabriCodeSessionAuth);

const PresenceGroup = HttpApiGroup.make("presenceClient")
  .add(
    // Clients know a machine by its id alone, and these endpoints need its org.
    HttpApiEndpoint.get("locate", "/v1/environments/:environmentId/org", {
      params: { environmentId: EnvironmentId },
      success: Schema.Struct({ orgId: CabriCodeOrgId }),
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.post("heartbeat", "/v1/orgs/:orgId/presence", {
      params: OrgParams,
      payload: CabriCodePresenceInput,
      success: CabriCodePresenceList,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.get("list", "/v1/orgs/:orgId/presence", {
      params: OrgParams,
      query: CabriCodePresenceThread,
      success: CabriCodePresenceList,
      error: OrgReadErrors,
    }),
    HttpApiEndpoint.delete("leave", "/v1/orgs/:orgId/presence", {
      params: OrgParams,
      query: CabriCodePresenceThread,
      success: HttpApiSchema.NoContent,
    }),
  )
  .middleware(CabriCodeSessionAuth);

const SandboxParams = { ...OrgParams, instanceId: TrimmedNonEmptyString };
/** Conflicts are a suspended org, a limit that is reached, or a sandbox that has ended. */
const SandboxErrors = [...WriteErrors, CabriCodeConflictError] as const;

const SandboxesClientGroup = HttpApiGroup.make("sandboxesClient")
  .add(
    HttpApiEndpoint.get("listTemplates", "/v1/orgs/:orgId/sandbox-templates", {
      params: OrgParams,
      success: Schema.Struct({ templates: Schema.Array(CabriCodeSandboxTemplateSummary) }),
      error: OrgReadErrors,
    }),
    // The caller's own, active ones first. `all` is for the org's owners and admins.
    HttpApiEndpoint.get("list", "/v1/orgs/:orgId/sandboxes", {
      params: OrgParams,
      query: { all: Schema.optional(Schema.Boolean) },
      success: Schema.Struct({ sandboxes: Schema.Array(CabriCodeSandbox) }),
      error: WriteErrors,
    }),
    HttpApiEndpoint.post("launch", "/v1/orgs/:orgId/sandboxes", {
      params: OrgParams,
      payload: CabriCodeSandboxLaunchInput,
      success: CabriCodeSandbox,
      error: SandboxErrors,
    }),
    HttpApiEndpoint.post("heartbeat", "/v1/orgs/:orgId/sandboxes/:instanceId/heartbeat", {
      params: SandboxParams,
      success: CabriCodeSandbox,
      error: SandboxErrors,
    }),
    HttpApiEndpoint.post("stop", "/v1/orgs/:orgId/sandboxes/:instanceId/stop", {
      params: SandboxParams,
      success: CabriCodeSandbox,
      error: SandboxErrors,
    }),
  )
  .middleware(CabriCodeSessionAuth)
  .add(
    // No middleware: the signature of the template's provisioner is the credential.
    HttpApiEndpoint.post("callback", "/v1/sandboxes/:instanceId/callback", {
      params: { instanceId: TrimmedNonEmptyString },
      payload: CabriCodeSandboxCallbackInput,
      success: HttpApiSchema.NoContent,
      // A conflict is a sandbox that has ended here, which the provisioner should take down.
      error: [CabriCodeAuthError, CabriCodeValidationError, CabriCodeConflictError],
    }),
  );

export const CabriCodeCloudApi = HttpApi.make("CabriCodeCloudApi").add(
  BootstrapGroup,
  InvitationsGroup,
  OrgsGroup,
  AccountGroup,
  SsoDiscoveryGroup,
  IssueScopesGroup,
  IssuesGroup,
  EnvironmentPostureGroup,
  IssueDispatchClientGroup,
  UsageReportsGroup,
  BudgetsClientGroup,
  OrgWorkspaceDefaultsGroup,
  OrgSkillsClientGroup,
  SharedThreadsGroup,
  SharedThreadReaderGroup,
  GuestPolicyGroup,
  HandoffsGroup,
  PresenceGroup,
  SandboxesClientGroup,
);
export type CabriCodeCloudApi = typeof CabriCodeCloudApi;
