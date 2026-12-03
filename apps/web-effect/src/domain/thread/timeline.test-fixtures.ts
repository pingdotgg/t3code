import { ThreadId } from "@t3tools/contracts";

import * as Projection from "../../services/ThreadProjection.test-fixtures.ts";

// One finished turn (a user message, two commands and the answer) and one queued message.
export const { at } = Projection;
export const threadId = ThreadId.make("thread-1");

export const item = (ordinal: number, fields: Projection.TurnItemFields) =>
  Projection.item(threadId, ordinal, fields);
export const run = (
  id: string,
  ordinal: number,
  status: Parameters<typeof Projection.run>[3],
  userMessageId: string,
  fields?: Parameters<typeof Projection.run>[5],
) => Projection.run(threadId, id, ordinal, status, userMessageId, fields);
export const message = (id: string, runId: string, text: string) =>
  Projection.userMessage(threadId, id, runId, text);

export const projection = Projection.projection(threadId, {
  runs: [run("run-1", 1, "completed", "msg-user"), run("run-2", 2, "queued", "msg-queued")],
  messages: [
    message("msg-user", "run-1", "Add a clamp helper"),
    message("msg-queued", "run-2", "Then write the tests"),
  ],
  checkpointScopes: [Projection.checkpointScope(threadId, "scope-root")],
  checkpoints: [Projection.checkpoint(threadId, "cp-start", "scope-root")],
  visibleTurnItems: [
    item(0, {
      id: "user-1",
      type: "user_message",
      messageId: "msg-user",
      inputIntent: "turn_start",
      text: "Add a clamp helper",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    }),
    item(1, {
      id: "cmd-1",
      type: "command_execution",
      input: "ls src",
      output: "math.ts",
      exitCode: 0,
    }),
    item(2, {
      id: "cmd-2",
      type: "command_execution",
      input: "cat src/math.ts",
      output: "",
      exitCode: 0,
    }),
    item(3, {
      id: "answer-1",
      type: "assistant_message",
      messageId: "msg-answer",
      text: "Added clamp to src/math.ts.",
      streaming: false,
    }),
  ],
  updatedAt: at(12),
});
