import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type WebsiteActionApproval,
  type WebsiteCallerContext,
  WebsiteCompanyId,
} from "@t3tools/contracts/websiteAccess";
import * as Effect from "effect/Effect";

import * as WebsiteAccessService from "../../../t4/websiteAccess/WebsiteAccessService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { WebsiteAccessToolkit } from "./tools.ts";

const mapServiceError = (error: WebsiteAccessService.WebsiteAccessError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "storage_error" || error.reason === "execution_error"
        ? "orchestration_error"
        : error.reason === "unauthorized"
          ? "capability_denied"
          : "invalid_request",
    message: error.message,
  });

const resolveCallerContext = Effect.fn("mcp.websiteAccess.resolveCallerContext")(function* (
  requestedCompanyId: WebsiteCompanyId | undefined,
): Effect.fn.Return<
  WebsiteCallerContext,
  OrchestratorMcpFailure,
  Effect.Services<ReturnType<typeof loadCaller>>
> {
  const caller = yield* loadCaller();
  if (caller.caller !== undefined && caller.scope.thread !== undefined) {
    const threadCompanyId = WebsiteCompanyId.make(caller.caller.projectId);
    if (requestedCompanyId !== undefined && requestedCompanyId !== threadCompanyId) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "A thread can only access website grants in its own company.",
      });
    }
    const agentId = caller.caller.bot ?? caller.scope.thread.providerInstanceId;
    return {
      agentId,
      companyId: threadCompanyId,
      threadId: caller.scope.thread.threadId,
    };
  }
  const client = caller.scope.client;
  const agentId = client?.label ?? client?.sessionId ?? "external-mcp-client";
  return {
    agentId,
    ...(requestedCompanyId === undefined ? {} : { companyId: requestedCompanyId }),
  };
});

export const layer = McpToolAccess.toLayer(WebsiteAccessToolkit, {
  t4_website_list_grants: McpToolAccess.readsPrivate((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCallerContext(input.companyId);
      const service = yield* WebsiteAccessService.WebsiteAccessService;
      const grants = yield* service
        .listGrantsForCaller(caller)
        .pipe(Effect.mapError(mapServiceError));
      return { grants };
    }),
  ),
  t4_website_act: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCallerContext(input.companyId);
      const service = yield* WebsiteAccessService.WebsiteAccessService;
      return yield* service
        .act({
          grantId: input.grantId,
          caller,
          action: input.action,
          ...(input.approval === undefined ? {} : { approval: input.approval }),
        })
        .pipe(Effect.mapError(mapServiceError));
    }),
  ),
  t4_website_recipe_list: McpToolAccess.readsPrivate((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCallerContext(input.companyId);
      const service = yield* WebsiteAccessService.WebsiteAccessService;
      const recipes = yield* service
        .listRecipes({
          caller,
          ...(input.grantId === undefined ? {} : { grantId: input.grantId }),
          ...(input.origin === undefined ? {} : { origin: input.origin }),
        })
        .pipe(Effect.mapError(mapServiceError));
      return { recipes };
    }),
  ),
  t4_website_recipe_save: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCallerContext(input.companyId);
      const service = yield* WebsiteAccessService.WebsiteAccessService;
      return yield* service
        .saveRecipe({
          caller,
          ...(input.recipeId === undefined ? {} : { recipeId: input.recipeId }),
          grantId: input.grantId,
          name: input.name,
          description: input.description,
          steps: input.steps,
        })
        .pipe(Effect.mapError(mapServiceError));
    }),
  ),
  t4_website_recipe_run: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCallerContext(input.companyId);
      const service = yield* WebsiteAccessService.WebsiteAccessService;
      const approvals: Record<number, WebsiteActionApproval> | undefined =
        input.approvals === undefined
          ? undefined
          : Object.fromEntries(
              input.approvals.map((entry) => [
                entry.stepIndex,
                { payloadHash: entry.payloadHash, approvalToken: entry.approvalToken },
              ]),
            );
      return yield* service
        .runRecipe({
          caller,
          recipeId: input.recipeId,
          ...(input.variables === undefined ? {} : { variables: input.variables }),
          ...(approvals === undefined ? {} : { approvals }),
        })
        .pipe(Effect.mapError(mapServiceError));
    }),
  ),
});
