import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts";

import { recordCodexSteers } from "./CodexSteerReceipts.ts";

it("only the replacement prompt's own receipt consumes its pending steers, once", () => {
  const messageId = MessageId.make("replacement");
  const carriedSteerMessageIds = [MessageId.make("one"), MessageId.make("two")];
  const turn = {
    subagent: null,
    input: {
      threadId: ThreadId.make("thread"),
      runId: RunId.make("run"),
      message: {
        messageId,
        carriedSteerMessageIds,
        text: "one\n\ntwo\n\nreplace",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
    },
  } as const;
  assert.deepEqual(recordCodexSteers({ ...turn, subagent: {} }, messageId), []);
  assert.deepEqual(recordCodexSteers(turn, "another-message"), []);
  assert.deepEqual(recordCodexSteers(turn, null), []);
  assert.deepEqual(
    recordCodexSteers(turn, messageId).map((event) => [event.messageId, event.status]),
    [
      ["one", "completed"],
      ["two", "completed"],
    ],
  );
  assert.deepEqual(recordCodexSteers(turn, messageId), []);
});
