import { assert, it } from "@effect/vitest";
import type { OpenCodeClient } from "@opencode/client/effect";
import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { readMessagesAfterPrompt } from "./outsideTurns.ts";

const at = DateTime.makeUnsafe("2026-12-17T00:00:00.000Z");
const user = (id: string, text: string) => ({ id, type: "user", text, time: { created: at } });
const reply = (id: string, text: string) => ({
  id,
  type: "assistant",
  content: [{ type: "text", text }],
  time: { created: at },
});
const idle = (id: string, outcome = "succeeded") => ({
  id,
  type: "idle",
  outcome,
  time: { created: at },
});

// Oldest first, as OpenCode 2 stores them.
const session = [
  user("msg_t3_turn_ses:1", "ALPHA"),
  reply("msg_a1", "APPLE"),
  idle("msg_i1"),
  user("msg_failed", "broken model"),
  idle("msg_i2", "failed"),
  user("msg_outside", "BRAVO"),
  {
    ...reply("msg_b1", "thinking"),
    content: [
      { type: "text", text: "thinking" },
      {
        type: "tool",
        id: "prt_bash",
        name: "bash",
        state: {
          status: "completed",
          input: { command: "ls" },
          content: [{ type: "text", text: "README.md" }],
          metadata: { exit: 0 },
        },
      },
    ],
  },
  reply("msg_b2", "BANANA"),
  idle("msg_i3"),
  user("msg_t3_steer_ses:x", "steer from T3"),
  reply("msg_s1", "steered"),
  idle("msg_i4"),
  user("msg_running", "still going"),
];

const client = {
  message: {
    list: (input: { readonly cursor?: string; readonly limit: number }) => {
      const newest = session.toReversed();
      const start = input.cursor === undefined ? 0 : Number(input.cursor);
      const data = newest.slice(start, start + 4);
      const next = start + 4 < newest.length ? String(start + 4) : undefined;
      return Effect.succeed({ data, cursor: next === undefined ? {} : { next } });
    },
  },
} as unknown as OpenCodeClient;

const read = (afterPromptId: string) =>
  readMessagesAfterPrompt(client, {
    appThreadId: ThreadId.make("thread-outside"),
    sessionId: "ses",
    afterPromptId,
  });

it.effect("reads exchanges that completed outside T3 after its prompt, across pages", () =>
  Effect.gen(function* () {
    const messages = yield* read("msg_t3_turn_ses:1");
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
        ["assistant", "thinking", "msg_outside"],
        ["command_execution", "README.md", "msg_outside"],
        ["assistant", "BANANA", "msg_outside"],
      ],
    );
    assert.equal(
      new Set(messages.map((entry) => ("item" in entry ? entry.item.id : entry.id))).size,
      4,
    );
    assert.deepEqual(yield* read("msg_t3_turn_ses:rewound"), []);
  }),
);
