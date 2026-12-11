import { type CrossReviewError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CrossReview from "../../../crossReview/CrossReviewService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readThread } from "../../threadAccess.ts";
import { CrossReviewToolkit } from "./tools.ts";

const refused = (error: CrossReviewError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.problem });

export const layer = McpToolAccess.toLayer(CrossReviewToolkit, {
  t3_cross_review: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId);
        const service = yield* CrossReview.CrossReviewService;
        return {
          loops: yield* service.listThread(projection.thread.id).pipe(Effect.mapError(refused)),
        };
      }),
    ),
    McpToolAccess.writesOwnerWork("start or stop cross-reviews", (input) =>
      Effect.gen(function* () {
        const service = yield* CrossReview.CrossReviewService;
        if (input.action === "stop") {
          if (input.loopId === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "This action needs `loopId`.",
            });
          }
          return {
            loops: [yield* service.stop({ loopId: input.loopId }).pipe(Effect.mapError(refused))],
          };
        }
        const { projection } = yield* readThread(input.threadId);
        const loop = yield* service
          .start({
            threadId: projection.thread.id,
            ...(input.reviewers === undefined ? {} : { reviewers: input.reviewers }),
            ...(input.includeImplementer === undefined
              ? {}
              : { includeImplementer: input.includeImplementer }),
            ...(input.maxRounds === undefined ? {} : { maxRounds: input.maxRounds }),
            ...(input.askEachStep === undefined ? {} : { askEachStep: input.askEachStep }),
            ...(input.implementerSelection === undefined
              ? {}
              : { implementerSelection: input.implementerSelection }),
            ...(input.scope === undefined ? {} : { scope: input.scope }),
            ...(input.focus === undefined ? {} : { focus: input.focus }),
          })
          .pipe(Effect.mapError(refused));
        return { loops: [loop] };
      }),
    ),
  ),
});
