import { assert, it } from "@effect/vitest";

import { outsideMessages, type SessionMessage } from "./outsideExchanges.ts";

const user = (id: string, createdAt: number, own = false): SessionMessage => ({
  id,
  role: "user",
  text: id,
  createdAt,
  own,
});
const reply = (
  id: string,
  createdAt: number,
  completedAt: number,
  extra: Partial<SessionMessage> = {},
): SessionMessage => ({ id, role: "assistant", text: id, createdAt, completedAt, ...extra });
const texts = (messages: ReadonlyArray<SessionMessage>, after: string) =>
  outsideMessages(messages, after).map((message) => message.text);

it("leaves out T3's own later prompts and what answers them", () => {
  const session = [
    user("msg_t3_turn_1", 1, true),
    reply("a1", 2, 3),
    user("msg_outside", 4),
    reply("a2", 5, 6),
    user("msg_t3_turn_2", 7, true),
    reply("a3", 8, 9),
  ];
  assert.deepStrictEqual(texts(session, "msg_t3_turn_1"), ["msg_outside", "a2"]);
});

it("leaves out an exchange that failed, and everything when the turn is not in the session", () => {
  const session = [
    user("msg_t3", 1),
    reply("a1", 2, 3),
    user("msg_stopped", 4),
    reply("a2", 5, 6, { failed: true }),
    user("msg_done", 7),
    reply("a3", 8, 9),
  ];
  assert.deepStrictEqual(texts(session, "msg_t3"), ["msg_done", "a3"]);
  assert.deepStrictEqual(texts(session, "msg_gone"), []);
});
