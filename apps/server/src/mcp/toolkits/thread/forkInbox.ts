import {
  CommandId,
  canonicalJsonDigest,
  ForkInboxQuestion,
  ForkInboxUpdate,
  forkInboxRequestId,
  OrchestratorMcpFailure,
  RuntimeRequestId,
  type ForkInboxCommand,
} from "@t3tools/contracts";

import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { dispatchFailure, newCommandId, readThread } from "../../threadAccess.ts";

const common = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};
const ask = Schema.Struct({
  questions: Schema.Array(ForkInboxQuestion).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  clientRequestId: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  ),
});
export const inboxTools = [
  Tool.make("t3_ask_user", {
    ...common,
    parameters: ask,
    description:
      "Ask independent async questions in this thread and the user's Inbox. Give each its own Markdown context and recommendation. Use empty options for free text. For a human task, ask for confirmation of completion. For T3 provider sign-in, supply the exact signInInstanceId with empty options. The user starts the built-in flow on demand. Never include a login URL, code or token. Reuse clientRequestId only for retries. Never request credentials or permission approvals here.",
    success: Schema.Struct({ requestIds: Schema.Array(RuntimeRequestId), note: Schema.String }),
  })
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("t3_list_requests", {
    ...common,
    parameters: Schema.Struct({ requestId: Schema.optional(RuntimeRequestId) }),
    description: "List this thread's open t3_ask_user decisions and revisions.",
    success: Schema.Struct({
      requests: Schema.Array(
        Schema.Struct({
          requestId: RuntimeRequestId,
          revision: Schema.Number,
          question: Schema.String,
        }),
      ),
    }),
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("t3_update_request", {
    ...common,
    parameters: ForkInboxUpdate,
    description:
      "Revise an open decision in this thread with replacement, or withdraw an obsolete one with withdrawReason. Use the latest revision. New requests start at 1.",
    success: Schema.Struct({ requestId: RuntimeRequestId, open: Schema.Boolean }),
  })
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
] as const;

const record = Effect.fn("ForkInbox.recordForCaller")(function* (
  change: ForkInboxCommand["change"],
  key?: string,
) {
  const { threads, scope, projection } = yield* readThread();
  if (!scope.thread || scope.thread.threadId !== projection.thread.id)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "A calling thread is required.",
    });
  const threadId = projection.thread.id;
  const commandId = key
    ? CommandId.make("fork:ask:" + canonicalJsonDigest([threadId, key, change]))
    : yield* newCommandId();
  yield* threads
    .dispatch({
      type: "fork.inbox.record",
      threadId,
      commandId,
      session: scope.thread.providerSessionId,
      change,
    })
    .pipe(Effect.mapError(dispatchFailure));
  return commandId;
});

export const inboxHandlers = {
  t3_ask_user: McpToolAccess.actsAsCaller((input: typeof ask.Type) =>
    Effect.gen(function* () {
      const id = yield* record({ type: "ask", questions: input.questions }, input.clientRequestId);
      return {
        requestIds: input.questions.map((_, index) => forkInboxRequestId(id, index)),
        note: "Posted. Answers arrive as messages. Continue independent work. Silence is not consent.",
      };
    }),
  ),
  t3_list_requests: McpToolAccess.actsAsCaller(
    (input: { readonly requestId?: RuntimeRequestId | undefined }) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(undefined, ["turnItems", "runtimeRequests"]);
        const open = new Set(
          projection.runtimeRequests.filter((r) => r.status === "pending").map((r) => r.id),
        );
        return {
          requests: projection.turnItems.flatMap((item) => {
            if (
              item.type !== "user_input_request" ||
              !open.has(item.requestId) ||
              (input.requestId && input.requestId !== item.requestId)
            )
              return [];
            const q = item.questions[0];
            return q?.forkRevision
              ? [{ requestId: item.requestId, revision: q.forkRevision, question: q.question }]
              : [];
          }),
        };
      }),
  ),
  t3_update_request: McpToolAccess.actsAsCaller((input: typeof ForkInboxUpdate.Type) =>
    Effect.gen(function* () {
      yield* record({ ...input, type: "update" });
      return { requestId: input.requestId, open: input.replacement !== undefined };
    }),
  ),
};
