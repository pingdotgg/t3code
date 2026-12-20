import {
  isDelegatedAppThread,
  OrchestratorMcpFailure,
  type ProjectMemorySource,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as CoordinatorRolloverService from "../../../orchestration-v2/CoordinatorRolloverService.ts";
import * as ProjectContextService from "../../../project/ProjectContextService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  type Caller,
  readCaller,
  resolveProjectId,
  threadNotFound,
  unavailable,
} from "../../threadAccess.ts";
import { ProjectContextToolkit } from "./tools.ts";

function deriveMemoryActor(caller: Caller): ProjectMemorySource {
  if (caller.caller !== undefined) {
    const thread = caller.caller;
    const isCoordinator =
      thread.title.trim().toLowerCase().startsWith("[coordinator]") ||
      /coordinator/i.test(thread.modelSelection.instanceId);
    const kind: ProjectMemorySource["kind"] = isCoordinator
      ? "coordinator"
      : isDelegatedAppThread(thread)
        ? "subagent"
        : "mcp";
    const label = thread.title.trim().slice(0, 160);
    return {
      kind,
      ...(label.length > 0 ? { label } : {}),
      threadId: thread.id,
      environmentId: caller.scope.environmentId,
    };
  }
  const client = caller.scope.client;
  const senderThread = client?.senderThread;
  const clientLabel = (senderThread?.title ?? client?.label)?.trim().slice(0, 160);
  return {
    kind: client?.linked === true ? "subagent" : "mcp",
    ...(clientLabel && clientLabel.length > 0 ? { label: clientLabel } : {}),
    ...(senderThread === undefined ? {} : { threadId: senderThread.threadId }),
    environmentId: senderThread?.environmentId ?? caller.scope.environmentId,
  };
}

function mapContextError(error: ProjectContextService.ProjectContextServiceError) {
  if (
    error._tag === "ProjectContextNotFoundError" ||
    error._tag === "ProjectContextValidationError"
  ) {
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message: error.message,
    });
  }
  return unavailable();
}

export const layer = McpToolAccess.toLayer(ProjectContextToolkit, {
  t3_project_memory_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const caller = yield* readCaller();
      const projectId = yield* resolveProjectId(caller, input.projectId);
      const projectContext = yield* ProjectContextService.ProjectContextService;
      const memories = yield* projectContext
        .listMemories({
          projectId,
          ...(input.category === undefined ? {} : { category: input.category }),
          ...(input.includeArchived === undefined
            ? {}
            : { includeArchived: input.includeArchived }),
        })
        .pipe(Effect.mapError(mapContextError));
      return { projectId, memories };
    }),
  ),
  t3_project_memory_upsert: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const caller = yield* readCaller();
        const projectId = yield* resolveProjectId(caller, input.projectId);
        const projectContext = yield* ProjectContextService.ProjectContextService;
        return yield* projectContext
          .upsertMemory({
            projectId,
            ...(input.memoryId === undefined ? {} : { memoryId: input.memoryId }),
            category: input.category,
            title: input.title,
            content: input.content,
            ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
            actor: deriveMemoryActor(caller),
          })
          .pipe(Effect.mapError(mapContextError));
      }),
    { linkedCallers: "allowed" },
  ),
  t3_project_context_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const memoryIds = input.memoryIds ?? [];
      const libraryItemIds = input.libraryItemIds ?? [];
      if (
        memoryIds.length === 0 &&
        libraryItemIds.length === 0 &&
        input.includeInstructions !== true
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Pass at least one memoryId, libraryItemId, or includeInstructions: true to read project context.",
        });
      }
      const caller = yield* readCaller();
      const projectId = yield* resolveProjectId(caller, input.projectId);
      const projectContext = yield* ProjectContextService.ProjectContextService;
      return yield* projectContext
        .readContextItems({
          projectId,
          memoryIds,
          libraryItemIds,
          ...(input.includeInstructions === undefined
            ? {}
            : { includeInstructions: input.includeInstructions }),
        })
        .pipe(Effect.mapError(mapContextError));
    }),
  ),
  t3_project_library_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const caller = yield* readCaller();
      const projectId = yield* resolveProjectId(caller, input.projectId);
      const projectContext = yield* ProjectContextService.ProjectContextService;
      const items = yield* projectContext
        .listLibraryItems({
          projectId,
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.includeArchived === undefined
            ? {}
            : { includeArchived: input.includeArchived }),
        })
        .pipe(Effect.mapError(mapContextError));
      return { projectId, items };
    }),
  ),
  t3_project_library_register: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const caller = yield* readCaller();
        const projectId = yield* resolveProjectId(caller, input.projectId);
        const projectContext = yield* ProjectContextService.ProjectContextService;
        const senderThread = caller.scope.client?.senderThread;
        const artifactEnvironmentId =
          input.artifactEnvironmentId ?? senderThread?.environmentId ?? caller.scope.environmentId;
        const threadId = input.threadId ?? senderThread?.threadId ?? caller.caller?.id ?? null;
        return yield* projectContext
          .addLibraryItem({
            projectId,
            kind: input.kind,
            origin: "agent_registered",
            title: input.title,
            summary: input.summary ?? null,
            filePath: input.filePath ?? null,
            url: input.url ?? null,
            environmentId: artifactEnvironmentId,
            threadId,
          })
          .pipe(Effect.mapError(mapContextError));
      }),
    { linkedCallers: "allowed" },
  ),
  t3_coordinator_context_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const caller = yield* readCaller();
      const targetThreadId = input.threadId ?? caller.caller?.id;
      if (targetThreadId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass threadId: this MCP client is not running inside a T3 thread.",
        });
      }
      const rollover = yield* Effect.serviceOption(
        CoordinatorRolloverService.CoordinatorRolloverService,
      );
      if (Option.isNone(rollover)) {
        return yield* unavailable();
      }
      return yield* rollover.value.getStatus(targetThreadId).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            }),
        ),
      );
    }),
  ),
  t3_coordinator_rollover: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const caller = yield* readCaller();
        const targetThreadId = input.threadId ?? caller.caller?.id;
        if (targetThreadId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "target_required",
            message: "Pass threadId: this MCP client is not running inside a T3 thread.",
          });
        }
        if (targetThreadId !== caller.caller?.id) {
          const target = yield* caller.threads
            .getThreadShell(targetThreadId)
            .pipe(Effect.mapError(unavailable));
          if (target === null || target.deletedAt !== null) {
            return yield* threadNotFound(
              caller.threads,
              caller.scope,
              targetThreadId,
              "The thread was not found.",
            );
          }
        }
        const rollover = yield* Effect.serviceOption(
          CoordinatorRolloverService.CoordinatorRolloverService,
        );
        if (Option.isNone(rollover)) {
          return yield* unavailable();
        }
        return yield* rollover.value
          .triggerRollover({
            threadId: targetThreadId,
            ...(input.armed === undefined ? {} : { armed: input.armed }),
            ...(input.refreshSummary === undefined ? {} : { refreshSummary: input.refreshSummary }),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
            ),
          );
      }),
  ),
});
