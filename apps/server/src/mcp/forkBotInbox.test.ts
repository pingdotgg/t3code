import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  FORK_BOT_INBOX_MAX_MESSAGES,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
  ThreadId,
  forkBotInbox,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { forkBotInboxSend } from "./forkBotInbox.ts";

const NOW = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");

const send = (target: Partial<OrchestrationV2AppThread>, text = "From the CFO: see Chase") => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const threads = {
    dispatch: (command: OrchestrationV2ServerCommand) =>
      Effect.sync(() => {
        dispatched.push(command);
        return { sequence: 1, storedEvents: [] } as never;
      }),
  };
  return forkBotInboxSend(threads, {
    target: { id: ThreadId.make("budget"), botId: "budget", ...target } as OrchestrationV2AppThread,
    senderThreadId: ThreadId.make("cfo"),
    commandId: CommandId.make("command:1"),
    messageId: MessageId.make("message:1"),
    text,
    link: undefined,
  }).pipe(
    Effect.result,
    Effect.map((result) => ({ result, dispatched })),
  );
};

describe("forkBotInboxSend", () => {
  it.effect("leaves the message in a bot thread's inbox without starting a run", () =>
    Effect.gen(function* () {
      const { result, dispatched } = yield* send({});
      assert.deepStrictEqual(result._tag === "Success" && result.success, {
        threadId: ThreadId.make("budget"),
        messageId: MessageId.make("message:1"),
        delivery: "inbox",
      });
      assert.deepStrictEqual(dispatched, [
        {
          type: "thread.bot.inbox",
          commandId: CommandId.make("command:1"),
          threadId: ThreadId.make("budget"),
          add: { messageId: "message:1", text: "From the CFO: see Chase", senderThreadId: "cfo" },
        },
      ]);
    }),
  );

  it.effect("refuses a thread with no bot, a long message, and a full inbox", () =>
    Effect.gen(function* () {
      const reasons = [
        yield* send({ botId: null }),
        yield* send({}, "x".repeat(8_001)),
        yield* send({
          botInbox: Array.from({ length: FORK_BOT_INBOX_MAX_MESSAGES }, (_, index) => ({
            messageId: `message:old-${index}`,
            text: "old",
            sentAt: "2026-12-01T10:00:00.000Z",
          })),
        }),
      ].map(({ result, dispatched }) => {
        assert.deepStrictEqual(dispatched, []);
        return result._tag === "Failure" ? result.failure.message : "sent";
      });
      assert.match(reasons[0]!, /Only a bot thread has an inbox/);
      assert.match(reasons[1]!, /at most 8000 characters/);
      assert.match(reasons[2]!, /already holds 20 messages/);
    }),
  );
});

describe("forkBotInbox", () => {
  it("adds a message once, stamped, and drops the ones a run took", () => {
    const add = { messageId: "message:1", text: "hi" };
    const once = forkBotInbox(undefined, { add }, NOW);
    assert.deepStrictEqual(once, [{ ...add, sentAt: "2026-12-01T12:00:00.000Z" }]);
    assert.deepStrictEqual(forkBotInbox(once, { add: { ...add, text: "again" } }, NOW), once);
    assert.deepStrictEqual(forkBotInbox(once, { delivered: ["message:1"] }, NOW), []);
  });
});
