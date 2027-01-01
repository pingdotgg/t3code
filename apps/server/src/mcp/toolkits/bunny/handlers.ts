import type { BunnyError } from "@t3tools/contracts/bunny";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as BunnyService from "../../../bunny/BunnyService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BunnyToolkit } from "./tools.ts";

const toFailure = (error: BunnyError) =>
  new OrchestratorMcpFailure({
    code: error.code === "capability_denied" ? "capability_denied" : "invalid_request",
    message: error.message,
  });

const requireChief = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.bunnyRole !== "chief") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only Bunny Chief may call bunny_* coordinator tools.",
    });
  }
  const maybeBunny = yield* Effect.serviceOption(BunnyService.BunnyService);
  if (Option.isNone(maybeBunny)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Bunny service is not available on this server.",
    });
  }
  return maybeBunny.value;
});

export const layer = McpToolAccess.toLayer(BunnyToolkit, {
  bunny_space_upsert: McpToolAccess.actsAsCaller((input) =>
    requireChief.pipe(
      Effect.flatMap((bunny) => bunny.upsertSpace(input).pipe(Effect.mapError(toFailure))),
    ),
  ),
  bunny_working_state_update: McpToolAccess.actsAsCaller((input) =>
    requireChief.pipe(
      Effect.flatMap((bunny) =>
        (input.resolveId !== undefined
          ? bunny.resolveWorkingState(input.resolveId)
          : bunny.upsertWorkingState({
              kind: input.kind,
              ...(input.spaceId === undefined ? {} : { spaceId: input.spaceId }),
              content: input.content,
              ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
              ...(input.supersedesId === undefined ? {} : { supersedesId: input.supersedesId }),
            })
        ).pipe(Effect.mapError(toFailure)),
      ),
    ),
  ),
  bunny_task_create: McpToolAccess.actsAsCaller((input) =>
    requireChief.pipe(
      Effect.flatMap((bunny) => bunny.createTask(input).pipe(Effect.mapError(toFailure))),
    ),
  ),
  bunny_task_send: McpToolAccess.actsAsCaller((input) =>
    requireChief.pipe(
      Effect.flatMap((bunny) => bunny.sendTask(input).pipe(Effect.mapError(toFailure))),
    ),
  ),
  bunny_task_stop: McpToolAccess.actsAsCaller((input) =>
    requireChief.pipe(
      Effect.flatMap((bunny) => bunny.stopTask(input).pipe(Effect.mapError(toFailure))),
    ),
  ),
  bunny_task_inspect: McpToolAccess.actsAsCaller((input) =>
    requireChief.pipe(
      Effect.flatMap((bunny) => bunny.inspectTask(input.taskId).pipe(Effect.mapError(toFailure))),
    ),
  ),
  bunny_claim_submit: McpToolAccess.actsAsCaller((input) =>
    requireChief.pipe(
      Effect.flatMap((bunny) => bunny.submitClaim(input).pipe(Effect.mapError(toFailure))),
    ),
  ),
});
