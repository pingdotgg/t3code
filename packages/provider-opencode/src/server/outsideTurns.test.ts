import { assert, it } from "@effect/vitest";
import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { readMessagesAfterUserMessage } from "./outsideTurns.ts";

const user = (id: string, text: string, created: number) => ({
  info: { id, role: "user", time: { created } },
  parts: [{ type: "text", text }],
});
const reply = (
  id: string,
  text: string,
  created: number,
  extra: { readonly completed?: number; readonly finish?: string; readonly error?: unknown } = {},
) => ({
  info: {
    id,
    role: "assistant",
    time: { created, ...(extra.completed === undefined ? {} : { completed: extra.completed }) },
    ...(extra.finish === undefined ? {} : { finish: extra.finish }),
    ...(extra.error === undefined ? {} : { error: extra.error }),
  },
  parts: [{ type: "text", text }],
});

const session = [
  user("msg_t3", "ALPHA", 1),
  reply("msg_a1", "APPLE", 2, { completed: 6, finish: "stop" }),
  // Sent from T3 while APPLE was still being written.
  user("msg_steer", "also this", 4),
  reply("msg_a2", "steered", 7, { completed: 8, finish: "stop" }),
  user("msg_failed", "broken model", 10),
  reply("msg_f1", "", 11, { completed: 12, error: { name: "ProviderAuthError" } }),
  user("msg_outside", "BRAVO", 20),
  {
    ...reply("msg_b1", "running a tool", 21, { completed: 22, finish: "tool-calls" }),
    parts: [
      { type: "text", text: "running a tool" },
      {
        type: "tool",
        id: "prt_bash",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "ls" },
          output: "README.md",
          metadata: { exit: 0 },
          title: "ls",
          time: { start: 21, end: 22 },
        },
      },
    ],
  },
  reply("msg_b2", "BANANA", 23, { completed: 24, finish: "stop" }),
  user("msg_running", "still going", 30),
  reply("msg_r1", "", 31),
];

const client = {
  session: { messages: () => Promise.resolve({ data: session }) },
} as unknown as OpencodeClient;

const read = (afterUserMessageId: string) =>
  readMessagesAfterUserMessage(client, {
    appThreadId: ThreadId.make("thread-outside"),
    sessionId: "ses",
    afterUserMessageId,
  });

it.effect("reads exchanges that completed outside T3 after its user message in OpenCode 1.x", () =>
  Effect.gen(function* () {
    const messages = yield* read("msg_t3");
    assert.deepEqual(
      messages.map((entry) =>
        "item" in entry
          ? [
              entry.item.type,
              entry.item.type === "command_execution" ? entry.item.output : "",
              entry.nativeTurnId,
            ]
          : [entry.role, entry.text, entry.nativeTurnId],
      ),
      [
        ["user", "BRAVO", "msg_outside"],
        ["assistant", "running a tool", "msg_outside"],
        ["command_execution", "README.md", "msg_outside"],
        ["assistant", "BANANA", "msg_outside"],
      ],
    );
    assert.deepEqual(yield* read("msg_rewound"), []);
  }),
);
