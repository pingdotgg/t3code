import { OrchestratorMcpFailure, McpCapabilityUnavailableError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
const shared = {
  failure: Schema.Union([OrchestratorMcpFailure, McpCapabilityUnavailableError]),
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext],
};
const status = Tool.make("github_status", {
  ...shared,
  description:
    "Read active GitHub identity and authentication status. In a team workspace authentication belongs to the acting member. Follow the setup hint when disconnected.",
  parameters: Schema.Struct({ host: Schema.optionalKey(Schema.String) }),
  success: Schema.Struct({
    connected: Schema.Boolean,
    authMethod: Schema.NullOr(Schema.String),
    authorKind: Schema.String,
    login: Schema.NullOr(Schema.String),
    name: Schema.NullOr(Schema.String),
    email: Schema.NullOr(Schema.String),
    host: Schema.NullOr(Schema.String),
    needsReconnect: Schema.Boolean,
    hint: Schema.NullOr(Schema.String),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const search = Tool.make("github_search", {
  ...shared,
  description:
    "Search GitHub issues and pull requests using the active GitHub account. Defaults to this thread's repository; qualify query with repo:, org:, or user: for wider searches.",
  parameters: Schema.Struct({
    query: Schema.NonEmptyString,
    kind: Schema.optionalKey(Schema.Literals(["all", "issue", "pr"])),
    state: Schema.optionalKey(Schema.Literals(["all", "open", "closed"])),
    repository: Schema.optionalKey(Schema.NonEmptyString),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    page: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  success: Schema.Struct({
    totalCount: Schema.Number,
    results: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["issue", "pr"]),
        number: Schema.Number,
        repository: Schema.String,
        title: Schema.String,
        state: Schema.String,
        author: Schema.NullOr(Schema.String),
        labels: Schema.Array(Schema.String),
        url: Schema.String,
        updatedAt: Schema.String,
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
export const TeamGitHubToolkit = Toolkit.make(status, search);
