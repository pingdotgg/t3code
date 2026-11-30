/**
 * The port every deployment reader implements. A reader hands back the neutral contract types;
 * the service attaches provider, host, and project context. Only git hosts implement it:
 * standalone trackers keep no deployments.
 */
import * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type { DeploymentSummary, SourceControlProviderKind } from "@t3tools/contracts";
import { SourceControlProviderKind as SourceControlProviderKindSchema } from "@t3tools/contracts";

/**
 * The one failure shape every deployment reader reports, so the service can decide what a
 * failure means without knowing which API produced it. A missing or unauthenticated tool
 * disables the provider for the whole workspace; everything else is specific to the request.
 */
export class DeploymentTrackerError extends Schema.TaggedError<DeploymentTrackerError>()(
  "DeploymentTrackerError",
  {
    provider: SourceControlProviderKindSchema,
    operation: Schema.String,
    reason: Schema.Literals([
      "missing-tool",
      "unauthenticated",
      "rate-limited",
      "not-found",
      "failed",
    ]),
    detail: Schema.String,
    retryAt: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.provider} failed in ${this.operation}: ${this.detail}`;
  }
}

/**
 * Where a deployment listing is addressed from. `cwd` is a checkout whose credentials serve the
 * read; `host` is where the provider is served from (`github.com`, a GHE install); `scope` is
 * the repository path the deployments belong to.
 */
export interface DeploymentScopeTarget {
  readonly cwd: string;
  readonly host: string;
  readonly scope: string;
}

/** A deployment as the provider sees it, before the service attaches project context. */
export type TrackerDeploymentSummary = Omit<DeploymentSummary, "provider" | "host" | "repository">;

export interface TrackerDeploymentPage {
  readonly items: ReadonlyArray<TrackerDeploymentSummary>;
  /** Where the next slice starts, or null once the provider has nothing more. Opaque. */
  readonly nextCursor: string | null;
}

export interface DeploymentTrackerApi {
  readonly kind: SourceControlProviderKind;
  readonly listDeployments: (
    input: DeploymentScopeTarget & {
      readonly limit: number;
      /** A cursor this provider handed back from an earlier page. Absent asks for the first. */
      readonly cursor?: string | undefined;
    },
  ) => Effect.Effect<TrackerDeploymentPage, DeploymentTrackerError>;
}
