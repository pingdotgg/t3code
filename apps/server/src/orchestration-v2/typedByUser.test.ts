import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  GuestMessageId,
  MessageId,
  NOT_TYPED_MESSAGE_ID_PREFIX,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";

import { isTypedByUser } from "./typedByUser.ts";

type Message = Parameters<typeof isTypedByUser>[0];

const typed: Message = {
  id: MessageId.make("message:typed"),
  text: "Fix the login page",
  createdBy: "user",
  creationSource: "web",
};
const record = { version: 1 as const, contextId: ComposerContextId.make("chip"), label: "chip" };
const withRecord = (chip: ComposerContextRecord): Message => ({
  ...typed,
  context: { version: 1, records: [chip] },
});

it.each<[string, Message]>([
  ["on web", typed],
  ["on mobile", { ...typed, creationSource: "mobile" }],
  ["with a file mention", withRecord({ ...record, kind: "mention", path: "src/login.ts" })],
])("counts a message typed %s", (_name, message) => {
  assert.isTrue(isTypedByUser(message));
});

// regression: #24131 each of these reached Claude Code as if the user had typed all of it
it.each<[string, Message]>([
  ["an agent's message", { ...typed, createdBy: "agent" }],
  ["a queued message an agent edited", { ...typed, creationSource: "mcp" }],
  ["a message T3 sent", { ...typed, creationSource: "server" }],
  ["a scheduled message", { ...typed, scheduledTaskId: ScheduledTaskId.make("task:daily") }],
  [
    "a guest's message the owner sent",
    {
      ...typed,
      context: {
        version: 1,
        records: [],
        guest: { guestMessageId: GuestMessageId.make("guest:1"), name: "Sam", text: typed.text },
      },
    },
  ],
  [
    "a message an MCP app wrote",
    { ...typed, id: MessageId.make(`${NOT_TYPED_MESSAGE_ID_PREFIX}1`) },
  ],
  [
    "an answer that repeats the agent's question",
    { ...typed, id: MessageId.make("async-answer:request:1"), text: "Watch the page?\nYes" },
  ],
  [
    "a message with terminal output",
    withRecord({
      ...record,
      kind: "terminal",
      terminalId: "terminal:1",
      terminalLabel: "zsh",
      lineStart: 1,
      lineEnd: 1,
      text: "build failed",
    }),
  ],
  [
    "a message that quotes a reply",
    {
      ...typed,
      text: `Explain ${serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment:local"),
        threadId: ThreadId.make("thread:quoted"),
        messageId: MessageId.make("message:reply"),
        text: "the cache",
        start: 0,
        end: 9,
        prefix: "",
        suffix: "",
      })}`,
    },
  ],
])("does not count %s", (_name, message) => {
  assert.isFalse(isTypedByUser(message));
});
