import {
  A2uiSurfaceError,
  CommandId,
  MessageId,
  type A2uiSubmitActionInput,
  type A2uiSubmitActionResult,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { A2uiSurfaces, a2uiDeliveredActionText } from "./A2uiSurfaces.ts";

/**
 * A user's action on a surface. The waiting tool call takes it when there is one; otherwise it
 * becomes the user's next message, queued behind a running turn.
 */
export const submitA2uiAction = Effect.fn("A2uiActions.submit")(function* (
  input: A2uiSubmitActionInput,
) {
  const surfaces = yield* A2uiSurfaces;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const claim = yield* surfaces.claim(input);
  if (claim.outcome !== "submitted")
    return { outcome: claim.outcome } satisfies A2uiSubmitActionResult;
  if (claim.delivery === "tool_result") {
    return { outcome: "submitted", delivery: "tool_result" } satisfies A2uiSubmitActionResult;
  }
  const deliveryFailed = (cause: unknown) =>
    new A2uiSurfaceError({ threadId: input.threadId, reason: "delivery-failed", cause });
  yield* Effect.gen(function* () {
    const { thread } = yield* threadManagement.getThreadRecords(input.threadId, []);
    const id = `a2ui-action:${yield* random.uuidV4()}`;
    yield* threadManagement.sendToThread({
      projectId: thread.projectId,
      commandId: CommandId.make(id),
      threadId: input.threadId,
      messageId: MessageId.make(id),
      text: a2uiDeliveredActionText(claim.delivered),
      attachments: [],
      mode: "queue",
      createdBy: "user",
      creationSource: input.creationSource,
    });
  }).pipe(
    Effect.onError(() => claim.release),
    Effect.mapError(deliveryFailed),
  );
  return { outcome: "submitted", delivery: "message" } satisfies A2uiSubmitActionResult;
});
