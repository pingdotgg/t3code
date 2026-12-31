import * as AI from "@alchemy.run/ai";
import * as Schema from "effect/Schema";

/** Find issues and pull requests on the repository that mention some words. */
export class SearchIssues extends AI.Tool<SearchIssues>()("search_issues", {
  description:
    "Search this repository's issues and pull requests. Use it to find duplicates or related work.",
  parameters: Schema.Struct({ query: Schema.String }),
  success: Schema.Struct({
    issues: Schema.Array(
      Schema.Struct({ number: Schema.Number, title: Schema.String, state: Schema.String }),
    ),
  }),
}) {}
