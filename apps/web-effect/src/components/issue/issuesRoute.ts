import * as Route from "effect/ui/Route";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueInvolvement,
  IssueListSort,
  IssueListState,
  IssueTrackerKind,
} from "@t3tools/contracts/issue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// Schema-only, so routes.ts can import it without pulling the page into the entry chunk.

/** apps/web's `/issues` search, under its names: the list's filters and the open issue. */
export const IssuesRouteDef = Route.make("/issues", {
  search: {
    status: IssueListState.pipe(Schema.withDecodingDefaultKey(Effect.succeed("open" as const))),
    who: IssueInvolvement.pipe(Schema.withDecodingDefaultKey(Effect.succeed("all" as const))),
    order: IssueListSort.pipe(Schema.withDecodingDefaultKey(Effect.succeed("updated" as const))),
    q: Schema.optional(Schema.String),
    host: Schema.optional(Schema.String),
    /** Each label must be on the issue; apps/web keeps at most 20. */
    label: Schema.optional(Schema.Array(Schema.String)),
    assignee: Schema.optional(Schema.String),
    projectId: Schema.optional(ProjectId),
    hideProjects: Schema.optional(Schema.Array(ProjectId)),
    selectedEnvironmentId: Schema.optional(EnvironmentId),
    selectedProjectId: Schema.optional(ProjectId),
    selectedHost: Schema.optional(Schema.String),
    tracker: Schema.optional(IssueTrackerKind),
    scope: Schema.optional(Schema.String),
    key: Schema.optional(Schema.String),
  },
});

export const IssuesRoutes = Route.union({ Issues: IssuesRouteDef });
export type IssuesRoute = typeof IssuesRoutes.Type;
export type IssuesSearch = IssuesRoute["search"];
