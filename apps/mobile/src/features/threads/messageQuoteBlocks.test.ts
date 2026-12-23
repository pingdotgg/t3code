import { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { ResponseContextRecord } from "@t3tools/contracts/composerContext";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { splitMessageQuoteBlocks } from "./messageQuoteBlocks";

const citation = Schema.decodeSync(AssistantCitation)({
  version: 1,
  environmentId: "environment-1",
  threadId: "thread-1",
  messageId: "message-1",
  text: "the sheet slides up",
  start: 10,
  end: 29,
  prefix: "Keyboard: ",
  suffix: " and stays",
  comment: "nice",
});

const reply = Schema.decodeSync(ResponseContextRecord)({
  version: 1,
  contextId: "ctx_reply",
  kind: "response",
  label: "Reviewer finished",
  citation: { ...citation, comment: undefined },
  itemId: "turn-item-1",
});

describe("splitMessageQuoteBlocks", () => {
  it("lifts quotes and replies out of the text in order", () => {
    const text = [
      "[Reviewer finished](t3-context://v1/response/ctx_reply) check this",
      serializeAssistantCitation(citation),
      "and that",
    ].join(" ");

    expect(splitMessageQuoteBlocks(text, [reply])).toEqual([
      { kind: "reply", record: reply },
      { kind: "text", text: " check this" },
      { kind: "quote", citation },
      { kind: "text", text: " and that" },
    ]);
  });

  it.each([
    ["inside code", (quote: string) => `\`${quote}\`\n\n\`\`\`md\n${quote}\n\`\`\``],
    ["inside bold or italic", (quote: string) => `**before ${quote} after** and *${quote}*`],
  ])("leaves a quote written %s as text", (_, write) => {
    const text = write(serializeAssistantCitation(citation));

    expect(splitMessageQuoteBlocks(text, [reply])).toEqual([{ kind: "text", text }]);
  });

  it("gives every fragment the message's reference definitions", () => {
    const text = `[docs][ref]\n\n${serializeAssistantCitation(citation)}\n\n[ref]: https://example.com`;

    expect(splitMessageQuoteBlocks(text, [reply])).toEqual([
      { kind: "text", text: "[ref]: https://example.com\n\n[docs][ref]" },
      { kind: "quote", citation },
      { kind: "text", text: "[ref]: https://example.com\n\n[ref]: https://example.com" },
    ]);
  });

  it("keeps the indentation of a code block after a quote", () => {
    const text = `${serializeAssistantCitation(citation)}\n\n    const x = 1;\n`;

    expect(splitMessageQuoteBlocks(text, [reply])).toEqual([
      { kind: "quote", citation },
      { kind: "text", text: "    const x = 1;" },
    ]);
  });

  it("leaves other context links and unknown replies in the text", () => {
    const text =
      "see [notes.md](t3-context://v1/mention/ctx_m) and [gone](t3-context://v1/response/x)";

    expect(splitMessageQuoteBlocks(text, [reply])).toEqual([{ kind: "text", text }]);
  });
});
