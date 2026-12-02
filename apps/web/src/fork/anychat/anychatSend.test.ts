import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerHandleRef } from "../../composerHandleContext";
import { terminalContextReference } from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import { anychatMessageText, anychatSendBlock } from "./anychatSend";

type SendContext = ReturnType<NonNullable<ComposerHandleRef["current"]>["getSendContext"]>;

const textOnly = {
  images: [],
  files: [],
  terminalContexts: [],
  previewAnnotations: [],
  reviewComments: [],
  threadContexts: [],
  environmentContexts: [],
  multipleModelSelections: null,
} as unknown as SendContext;

const terminal: TerminalContextDraft = {
  id: "terminal-context-1",
  threadId: ThreadId.make("thread-1"),
  createdAt: "2026-12-02T00:00:00.000Z",
  terminalId: "terminal-1",
  terminalLabel: "Terminal 1",
  lineStart: 3,
  lineEnd: 4,
  text: "$ vp test\n2 failed",
};

describe("anychatSendBlock", () => {
  const block = (
    sendContext: Partial<SendContext>,
    extra: { reply?: boolean; draft?: boolean } = {},
  ) =>
    anychatSendBlock({
      sendContext: { ...textOnly, ...sendContext },
      hasReply: extra.reply ?? false,
      hasAnnotation: false,
      draft: extra.draft ?? false,
    });

  it("lets text and terminal selections through", () => {
    expect(block({})).toBeNull();
    expect(block({ terminalContexts: [terminal] })).toBeNull();
  });

  it.each([
    ["an image", { images: [{}] }],
    ["a file", { files: [{}] }],
    ["a preview annotation", { previewAnnotations: [{}] }],
    ["a review comment", { reviewComments: [{}] }],
    ["a thread", { threadContexts: [{}] }],
    ["an environment", { environmentContexts: [{}] }],
  ])("refuses %s", (_name, context) => {
    expect(block(context as Partial<SendContext>)).toMatch(/text only/);
  });

  it("refuses a reply and a direct preview annotation", () => {
    expect(block({}, { reply: true })).toMatch(/text only/);
    expect(
      anychatSendBlock({
        sendContext: textOnly,
        hasReply: false,
        hasAnnotation: true,
        draft: true,
      }),
    ).toMatch(/text only/);
  });

  it("refuses several models, pointing a draft at Classic thread", () => {
    const models = { multipleModelSelections: [{}, {}] } as unknown as Partial<SendContext>;
    expect(block(models, { draft: true })).toMatch(/Classic thread/);
    expect(block(models)).not.toMatch(/Classic thread/);
  });
});

describe("anychatMessageText", () => {
  it("turns terminal selections into code blocks", () => {
    const reference = formatInlineContextReference(terminalContextReference(terminal));
    expect(anychatMessageText(`Why does this fail? ${reference}`, [terminal])).toBe(
      "Why does this fail? \n```\n$ vp test\n2 failed\n```",
    );
  });

  it("drops a reference whose terminal text is gone", () => {
    const reference = formatInlineContextReference(terminalContextReference(terminal));
    expect(anychatMessageText(`Look ${reference}`, [{ ...terminal, text: "" }])).toBe("Look");
  });

  it("quotes cited text with its comment", () => {
    const citation = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("m1"),
      text: "Ship it on Friday.\nThen watch.",
      comment: "Why Friday?",
      start: 0,
      end: 30,
      prefix: "",
      suffix: "",
    });
    expect(anychatMessageText(`${citation} Is that safe?`, [])).toBe(
      "> Ship it on Friday.\n> Then watch.\nWhy Friday?\n Is that safe?",
    );
  });
});
