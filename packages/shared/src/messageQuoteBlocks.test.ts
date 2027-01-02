import { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { ResponseContextRecord } from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { serializeAssistantCitation } from "./assistantCitations.ts";
import { splitMessageQuoteBlocks } from "./messageQuoteBlocks.ts";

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

const plain = (text: string) => ({ kind: "text", text, markdown: text });

describe("splitMessageQuoteBlocks", () => {
  it("lifts quotes and replies out of the text in order", () => {
    const text = [
      "[Reviewer finished](t3-context://v1/response/ctx_reply) check this",
      serializeAssistantCitation(citation),
      "and that",
    ].join(" ");

    expect(splitMessageQuoteBlocks(text, [reply])).toEqual([
      { kind: "reply", record: reply },
      plain("check this"),
      { kind: "quote", citation },
      plain("and that"),
    ]);
  });

  it.each([
    ["inside code", (quote: string) => `\`${quote}\`\n\n\`\`\`md\n${quote}\n\`\`\``],
    ["inside bold or italic", (quote: string) => `**before ${quote} after** and *${quote}*`],
    ["partway through a blockquote line", (quote: string) => `> before ${quote} after`],
    ["in a list item", (quote: string) => `- ${quote} after\n- next`],
    ["in a table", (quote: string) => `${quote} | b\n--- | ---\nc | d`],
  ])("leaves a quote written %s as text", (_, write) => {
    const text = write(serializeAssistantCitation(citation));

    expect(splitMessageQuoteBlocks(text, [reply])).toEqual([plain(text)]);
  });

  it("resolves references in every fragment as the whole message does", () => {
    const quote = serializeAssistantCitation(citation);
    const text = `[r]: https://first.example\n\n${quote}\n\n[docs][r]\n\n[r]: https://second.example`;
    const definitions = "[r]: https://first.example\n[r]: https://second.example";
    const last = "[docs][r]\n\n[r]: https://second.example";

    expect(splitMessageQuoteBlocks(text, [reply]).slice(1)).toEqual([
      { kind: "quote", citation },
      { kind: "text", text: last, markdown: `${definitions}\n\n${last}` },
    ]);
  });

  it("lifts a quote on its own line below a list", () => {
    const text = `- one\n- two\n${serializeAssistantCitation(citation)} like this`;

    expect(splitMessageQuoteBlocks(text, [reply])).toEqual([
      plain("- one\n- two"),
      { kind: "quote", citation },
      plain("like this"),
    ]);
  });

  it("keeps the indentation of a code block after a quote", () => {
    const text = `${serializeAssistantCitation(citation)}\n\n    const x = 1;\n`;

    expect(splitMessageQuoteBlocks(text, [reply])).toEqual([
      { kind: "quote", citation },
      plain("    const x = 1;"),
    ]);
  });

  it("leaves other context links and unknown replies in the text", () => {
    const text =
      "see [notes.md](t3-context://v1/mention/ctx_m) and [gone](t3-context://v1/response/x)";

    expect(splitMessageQuoteBlocks(text, [reply])).toEqual([plain(text)]);
  });
});
