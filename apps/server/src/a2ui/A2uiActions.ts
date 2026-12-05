import {
  A2uiSurfaceError,
  CommandId,
  MessageId,
  type A2uiSubmitActionInput,
  type A2uiSubmitActionResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { A2uiSurfaces, a2uiDeliveredActionText } from "./A2uiSurfaces.ts";

/**
 * A user's action on a surface. The waiting tool call takes it when there is one; otherwise it
 * becomes the user's next message, queued behind a running turn. Runs whole once started, so a
 * dropped request cannot leave a claimed answer unsent.
 */
export const submitA2uiAction = (input: A2uiSubmitActionInput) =>
  Effect.uninterruptible(
    Effect.gen(function* () {
      const surfaces = yield* A2uiSurfaces;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const claim = yield* surfaces.claim(input);
      if (claim.outcome !== "submitted") {
        return { outcome: claim.outcome } satisfies A2uiSubmitActionResult;
      }
      if (claim.delivery === "tool_result") {
        return { outcome: "submitted", delivery: "tool_result" } satisfies A2uiSubmitActionResult;
      }
      const deliveryFailed = (cause: unknown) =>
        new A2uiSurfaceError({ threadId: input.threadId, reason: "delivery-failed", cause });
      // One id per submission: a send retried after its reply was lost replays, not repeats.
      const commandId = CommandId.make(claim.deliveryId);
      yield* Effect.gen(function* () {
        const { thread } = yield* threadManagement.getThreadRecords(input.threadId, []);
        yield* threadManagement.sendToThread({
          projectId: thread.projectId,
          commandId,
          threadId: input.threadId,
          messageId: MessageId.make(claim.deliveryId),
          text: a2uiDeliveredActionText(claim.delivered),
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: input.creationSource,
        });
      }).pipe(
        // The send can fail after its message is queued, while reading back the result.
        Effect.catchCause((cause) =>
          claim.settleFailedSend.pipe(
            Effect.flatMap((queued) => (queued ? Effect.void : Effect.failCause(cause))),
          ),
        ),
        Effect.mapError(deliveryFailed),
      );
      yield* claim.confirm;
      return { outcome: "submitted", delivery: "message" } satisfies A2uiSubmitActionResult;
    }),
  ).pipe(Effect.withSpan("A2uiActions.submit"));
