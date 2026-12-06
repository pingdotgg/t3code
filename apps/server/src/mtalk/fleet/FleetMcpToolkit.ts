import {
  EnvironmentId,
  FleetEnsureRepoResult,
  FleetListReposResult,
  FleetSearchResult,
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as FleetService from "./FleetService.ts";

const sharedDeps = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const requireFleetService = Effect.serviceOption(FleetService.FleetService).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "mTalk fleet service is not running on this server.",
          }),
        ),
      onSome: Effect.succeed,
    }),
  ),
);

const FleetSearchTool = Tool.make("mtalk_fleet_search", {
  description:
    "Search threads across this Mac and mirrored linked Macs (titles, user/assistant messages, tool-call commands/paths, settled and archived threads). Returns snippet, machine label, reachable status, and lastSyncedAt even when a peer Mac is asleep.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    query: TrimmedNonEmptyString,
    limit: Schema.optionalKey(NonNegativeInt),
    targetEnvironmentId: Schema.optionalKey(EnvironmentId),
    includeArchived: Schema.optionalKey(Schema.Boolean),
    includeLocal: Schema.optionalKey(Schema.Boolean),
  }),
  success: FleetSearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDeps,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const FleetReposTool = Tool.make("mtalk_fleet_repos", {
  description:
    "List the Fleet Repo Catalog (canonical owner/repo entries, default clone root, and which fleet Macs currently have each repo cloned).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: FleetListReposResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDeps,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const FleetEnsureRepoTool = Tool.make("mtalk_fleet_ensure_repo", {
  description:
    "Ensure a repository from the Fleet Repo Catalog is cloned and registered as a project on this environment (or a linked environment via environmentId). If missing, clones it into the machine's configured defaultCloneRoot or repo override path.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    repository: TrimmedNonEmptyString,
    remoteUrl: Schema.optionalKey(TrimmedNonEmptyString),
    destinationPath: Schema.optionalKey(TrimmedNonEmptyString),
    title: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  success: FleetEnsureRepoResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDeps,
}).annotate(Tool.Destructive, true);

export const FleetToolkit = Toolkit.make(FleetSearchTool, FleetReposTool, FleetEnsureRepoTool);

export const handlersLayer = McpToolAccess.toLayer(FleetToolkit, {
  mtalk_fleet_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const fleet = yield* requireFleetService;
      return yield* fleet
        .search({
          query: input.query,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.targetEnvironmentId !== undefined
            ? { environmentId: input.targetEnvironmentId }
            : {}),
          ...(input.includeArchived !== undefined
            ? { includeArchived: input.includeArchived }
            : {}),
          ...(input.includeLocal !== undefined ? { includeLocal: input.includeLocal } : {}),
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: err.message }),
          ),
        );
    }),
  ),
  mtalk_fleet_repos: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const fleet = yield* requireFleetService;
      return yield* fleet
        .listRepos()
        .pipe(
          Effect.mapError(
            (err) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: err.message }),
          ),
        );
    }),
  ),
  mtalk_fleet_ensure_repo: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      yield* check;
      const fleet = yield* requireFleetService;
      return yield* fleet
        .ensureRepo({
          repository: input.repository,
          ...(input.remoteUrl !== undefined ? { remoteUrl: input.remoteUrl } : {}),
          ...(input.destinationPath !== undefined
            ? { destinationPath: input.destinationPath }
            : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
        })
        .pipe(
          Effect.mapError(
            (err) => new OrchestratorMcpFailure({ code: "invalid_request", message: err.message }),
          ),
        );
    }),
  ),
});
