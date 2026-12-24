import * as Route from "effect/ui/Route";
import { PullRequestInvolvement, PullRequestListState } from "@t3tools/contracts/pullRequest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// Schema-only, so routes.ts can import it without pulling the page into the entry chunk.

const withDefault = <S extends Schema.Top & { readonly Type: string }>(
  schema: S,
  value: S["Type"],
) => schema.pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)));

export const PullRequestListSort = Schema.Literals([
  "ready",
  "blocked",
  "updated",
  "newest",
  "oldest",
  "largest",
  "smallest",
]);
export type PullRequestListSort = typeof PullRequestListSort.Type;

export const DraftFilter = Schema.Literals(["all", "only", "hide"]);
export const ReviewFilter = Schema.Literals([
  "all",
  "approved",
  "changes-requested",
  "review-required",
  "none",
]);
export const ChecksFilter = Schema.Literals(["all", "passing", "failing"]);

/** apps/web's `/pull-requests` search: the list's filters and the open pull request. */
export const PullRequestsRouteDef = Route.make("/pull-requests", {
  search: {
    state: withDefault(PullRequestListState, "open"),
    involvement: withDefault(PullRequestInvolvement, "all"),
    sort: withDefault(PullRequestListSort, "ready"),
    draft: withDefault(DraftFilter, "all"),
    review: withDefault(ReviewFilter, "all"),
    checks: withDefault(ChecksFilter, "all"),
    author: Schema.optional(Schema.String),
    /** Each label must be on the pull request; apps/web keeps at most 10. */
    labels: Schema.optional(Schema.Array(Schema.String)),
    q: Schema.optional(Schema.String),
    projectId: Schema.optional(ProjectId),
    host: Schema.optional(Schema.String),
    environmentId: Schema.optional(EnvironmentId),
    repository: Schema.optional(Schema.String),
    number: Schema.optional(Schema.Number),
    selectedEnvironmentId: Schema.optional(EnvironmentId),
    selectedProjectId: Schema.optional(ProjectId),
    selectedHost: Schema.optional(Schema.String),
  },
});

export const PullRequestsRoutes = Route.union({ PullRequests: PullRequestsRouteDef });
export type PullRequestsRoute = typeof PullRequestsRoutes.Type;
export type PullRequestsSearch = PullRequestsRoute["search"];
