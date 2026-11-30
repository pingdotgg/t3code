import * as Schema from "effect/Schema";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { IsoDateTime, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PullRequestActor } from "./pullRequest.ts";
import { SourceControlProviderKind } from "./sourceControl.ts";

export const DeploymentActor = PullRequestActor;
export type DeploymentActor = typeof DeploymentActor.Type;

/**
 * Where a deployment stands, in the vocabulary every host maps to. Hosts with finer states
 * collapse them: queued and waiting are still `pending`, an abandoned or destroyed one is
 * `inactive`, and one currently serving is `success`.
 */
export const DeploymentState = Schema.Literals([
  "pending",
  "in_progress",
  "success",
  "failure",
  "inactive",
]);
export type DeploymentState = typeof DeploymentState.Type;

/** One deployment as its host sees it, before the service attaches project context. */
export const DeploymentSummary = Schema.Struct({
  provider: SourceControlProviderKind,
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  /** The host's native id, as it writes it: a GraphQL node id on GitHub. */
  id: TrimmedNonEmptyString,
  /** The environment deployed to, such as `production`. */
  environment: TrimmedNonEmptyString,
  state: DeploymentState,
  /** The deployed branch or tag, absent where the host deployed a bare commit. */
  ref: Schema.optional(TrimmedNonEmptyString),
  /** The full commit sha the deployment was made from. */
  sha: TrimmedNonEmptyString,
  /** The deployed site where the host names one, else the deployment's log or page. */
  url: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  creator: Schema.NullOr(DeploymentActor),
  createdAt: IsoDateTime,
  /** When the deployment last moved, else when it was created. */
  updatedAt: IsoDateTime,
});
export type DeploymentSummary = typeof DeploymentSummary.Type;

export const DeploymentListEntry = Schema.Struct({
  ...DeploymentSummary.fields,
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
});
export type DeploymentListEntry = typeof DeploymentListEntry.Type;

/** Where each repository a listing already reached carries on, keyed `"<host> <repository>"`. */
export const DeploymentListCursors = Schema.Record(
  TrimmedNonEmptyString,
  TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
);
export type DeploymentListCursors = typeof DeploymentListCursors.Type;

const DEPLOYMENT_LIST_PROJECT_LIMIT = 100;

export const DeploymentListInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  projectIds: Schema.optional(
    Schema.Array(ProjectId).check(Schema.isMaxLength(DEPLOYMENT_LIST_PROJECT_LIMIT)),
  ),
  /** Narrows to one host, named as the host itself. Absent means every host the workspace has. */
  host: Schema.optional(TrimmedNonEmptyString),
  /** Rows per repository, which with a continuation is rows per slice. */
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  /** Carry on from an earlier answer: only the repositories named here are read, one slice each. */
  cursors: Schema.optional(DeploymentListCursors),
});
export type DeploymentListInput = typeof DeploymentListInput.Type;

/** One provider the workspace has projects on, and whether it can be read right now. */
export const DeploymentProviderSummary = Schema.Struct({
  provider: SourceControlProviderKind,
  host: TrimmedNonEmptyString,
  projectCount: PositiveInt,
  /** False when the provider's tool or credentials are missing, with `detail` saying which. */
  configured: Schema.Boolean,
  detail: Schema.NullOr(TrimmedNonEmptyString),
});
export type DeploymentProviderSummary = typeof DeploymentProviderSummary.Type;

export const DeploymentListProjectError = Schema.Struct({
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
});
export type DeploymentListProjectError = typeof DeploymentListProjectError.Type;

export const DeploymentListResult = Schema.Struct({
  providers: Schema.Array(DeploymentProviderSummary),
  /** Newest first by `updatedAt`, across every repository this answer covers. */
  entries: Schema.Array(DeploymentListEntry),
  errors: Schema.Array(DeploymentListProjectError),
  truncated: Schema.Boolean,
  /** Where each repository carries on, sent straight back as `cursors`. Absent once one is done. */
  nextCursors: DeploymentListCursors,
});
export type DeploymentListResult = typeof DeploymentListResult.Type;

export const DeploymentUnavailableReason = Schema.Literals([
  "tool-missing",
  "unauthenticated",
  "provider-unsupported",
]);
export type DeploymentUnavailableReason = typeof DeploymentUnavailableReason.Type;

/** Deployments cannot be read at all for this project, as opposed to one request failing. */
export class DeploymentUnavailableError extends Schema.TaggedError<DeploymentUnavailableError>()(
  "DeploymentUnavailableError",
  {
    reason: DeploymentUnavailableReason,
    provider: Schema.optional(SourceControlProviderKind),
    cause: Schema.optional(Schema.Defect()),
  },
  { httpApiStatus: 503 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(DeploymentUnavailableError)(this, { status: 503 });
  }

  override get message(): string {
    switch (this.reason) {
      case "tool-missing":
        return "The tool deployments are read through is not installed or set up.";
      case "unauthenticated":
        return "Deployments have no working credentials on this host.";
      case "provider-unsupported":
        return "Deployments cannot be browsed for this project's host yet.";
    }
  }
}

export class DeploymentOperationError extends Schema.TaggedError<DeploymentOperationError>()(
  "DeploymentOperationError",
  {
    operation: Schema.String,
    detail: TrimmedNonEmptyString,
    reason: Schema.optional(Schema.Literals(["not-found", "rate-limited"])),
    retryAt: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
  // Not 502: Cloudflare, in front of T3 Connect, swaps an origin 502 for its own page.
  { httpApiStatus: 503 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(DeploymentOperationError)(this, { status: 503 });
  }

  override get message(): string {
    return `Deployment operation ${this.operation} failed: ${this.detail}`;
  }
}

export type DeploymentError = DeploymentUnavailableError | DeploymentOperationError;
