import { MessageId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  findVoiceModeReply,
  findVoiceModeSpeech,
  voiceModeSentences,
  type VoiceModeThread,
} from "./reply.ts";

const USER = MessageId.make("user-1");
const RUN = RunId.make("run-1");
const assistant = (id: string, text: string, streaming = false) => ({
  id: MessageId.make(id),
  role: "assistant" as const,
  runId: RUN,
  text,
  streaming,
});
const thread = (
  status: VoiceModeThread["runs"][number]["status"],
  messages: VoiceModeThread["messages"],
  turnItems: VoiceModeThread["turnItems"] = [],
): VoiceModeThread => ({
  runs: [{ id: RUN, userMessageId: USER, status }],
  messages: [
    { id: USER, role: "user", runId: RUN, text: "Rerun it", streaming: false },
    ...messages,
  ],
  turnItems,
});

describe("findVoiceModeReply", () => {
  it.each([
    ["the run is still working", thread("waiting", [assistant("a", "Need approval")]), "pending"],
    [
      "its last message still streams",
      thread("completed", [assistant("a", "Do", true)]),
      "pending",
    ],
    ["the run was cancelled", thread("cancelled", [assistant("a", "Partial")]), "none"],
    [
      "only commentary and async notes were written",
      thread(
        "completed",
        [assistant("a", "Looking"), assistant("b", "Background done")],
        [
          { type: "assistant_message", messageId: MessageId.make("a"), phase: "commentary" },
          { type: "assistant_message", messageId: MessageId.make("b"), delivery: "async" },
        ],
      ),
      "none",
    ],
  ])("has no reply to read when %s", (_, value, kind) => {
    expect(findVoiceModeReply(value, USER).kind).toBe(kind);
  });

  it("reads the run's last message when its provider marks no final answer", () => {
    expect(
      findVoiceModeReply(
        thread("completed", [assistant("a", "First"), assistant("b", "Last")]),
        USER,
      ),
    ).toEqual({ kind: "reply", messageId: MessageId.make("b"), text: "Last" });
  });
});

describe("findVoiceModeSpeech", () => {
  const items: VoiceModeThread["turnItems"] = [
    { type: "assistant_message", messageId: MessageId.make("note"), phase: "commentary" },
    { type: "command_execution" },
    { type: "assistant_message", messageId: MessageId.make("bg"), delivery: "async" },
    { type: "assistant_message", messageId: MessageId.make("answer"), phase: "final_answer" },
  ];

  it("reads progress while working, skipping stale updates once the answer starts", () => {
    const running: VoiceModeThread = {
      ...thread(
        "running",
        [
          assistant("note", "Checking."),
          assistant("unmarked", "Let me look."),
          assistant("bg", "Background done."),
          assistant("answer", "It fails", true),
        ],
        items,
      ),
      runs: [
        { id: RUN, userMessageId: USER, status: "running" },
        { id: RunId.make("run-9"), userMessageId: MessageId.make("user-9"), status: "running" },
      ],
    };
    expect(
      findVoiceModeSpeech({ ...running, messages: running.messages.slice(0, 3) }, USER),
    ).toEqual({
      kind: "streaming",
      parts: [{ messageId: MessageId.make("note"), text: "Checking.", settled: true }],
    });
    expect(findVoiceModeSpeech(running, USER)).toEqual({
      kind: "streaming",
      parts: [{ messageId: MessageId.make("answer"), text: "It fails", settled: false }],
    });
    expect(findVoiceModeSpeech(running, MessageId.make("user-9"))).toEqual({
      kind: "streaming",
      parts: [],
    });
  });

  it("adds the completed run's reply when its provider marked no answer", () => {
    expect(
      findVoiceModeSpeech(
        thread(
          "completed",
          [assistant("note", "Checking."), assistant("last", "It passes.")],
          items,
        ),
        USER,
      ),
    ).toEqual({
      kind: "complete",
      parts: [{ messageId: MessageId.make("last"), text: "It passes.", settled: true }],
    });
    expect(findVoiceModeSpeech(thread("failed", [assistant("answer", "It")], items), USER)).toEqual(
      { kind: "none" },
    );
  });
});

describe("voiceModeSentences", () => {
  const said = (markdown: string, settled: boolean) =>
    voiceModeSentences(markdown, settled).map(({ start, end }) => markdown.slice(start, end));

  it("holds back the sentence still being written until text follows it or the message settles", () => {
    expect(said("The login test", false)).toEqual([]);
    expect(said("The login test failed. It expect", false)).toEqual(["The login test failed."]);
    expect(said("The login test failed. It expected.", true)).toEqual([
      "The login test failed.",
      "It expected.",
    ]);
  });

  it("skips code, keeps the markup around a sentence, and reads a block closed by what follows it", () => {
    const markdown = "Run this:\n\n```sh\nnpm test\n```\n\nThen **check the logs.** Done";
    expect(said(markdown.slice(0, markdown.indexOf("npm")), false)).toEqual(["Run this:"]);
    expect(said(markdown, false)).toEqual(["Run this:", "Then **check the logs.**"]);
    expect(said(markdown, true)).toEqual(["Run this:", "Then **check the logs.**", "Done"]);
  });

  it("waits for a block whose lines may still become a table", () => {
    expect(said("| Name | Status |\n|--", false)).toEqual([]);
    expect(said("| Name | Status |\n| --- | --- |\n| login | failed |\n\nSo", false)).toEqual([
      "Name | Status",
      "login | failed",
    ]);
  });
});
