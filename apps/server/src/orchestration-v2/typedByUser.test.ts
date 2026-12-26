import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  GuestMessageId,
  MessageId,
  NOT_TYPED_MESSAGE_ID_PREFIX,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";

import { isTypedByUser } from "./typedByUser.ts";

type Message = Parameters<typeof isTypedByUser>[0];

const typed: Message = {
  id: MessageId.make("message:typed"),
  text: "Fix the login page",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
};
const record = { version: 1 as const, contextId: ComposerContextId.make("chip"), label: "chip" };
const withRecord = (chip: ComposerContextRecord): Message => ({
  ...typed,
  context: { version: 1, records: [chip] },
});
const typedWithMention: Message = {
  ...withRecord({ ...record, kind: "mention", path: "src/login.ts" }),
  creationSource: "mobile",
};

// regression: #24131 each of these reached Claude Code as if the user had typed all of it
it.each<[string, Message]>([
  ["an agent's message", { ...typed, createdBy: "agent" }],
  ["a queued message an agent edited", { ...typed, creationSource: "mcp" }],
  ["a message T3 sent", { ...typed, creationSource: "server" }],
  [
    "an answer that repeats the agent's question",
    { ...typed, id: MessageId.make("async-answer:request:1") },
  ],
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
  [
    "a captured window, whose text goes into the prompt",
    {
      ...typed,
      attachments: [
        {
          type: "image",
          id: ChatAttachmentId.make("capture"),
          name: "window.png",
          mimeType: "image/png",
          sizeBytes: 1,
          source: {
            kind: "snap-shot",
            capturedAt: "2026-12-24T00:00:00.000Z",
            appName: "Browser",
            windowTitle: "Inbox",
          },
        },
      ],
    },
  ],
])("does not count %s as typed by the user", (_name, message) => {
  assert.isTrue(isTypedByUser(typedWithMention));
  assert.isFalse(isTypedByUser(message));
});
