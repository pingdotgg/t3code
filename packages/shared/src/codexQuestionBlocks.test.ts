import { describe, expect, it } from "vite-plus/test";

import { blankCodexQuestionFences } from "./codexQuestionBlocks.ts";
import { readAloudText } from "./readAloud.ts";
import { searchableMessageSegments } from "./threadFindText.ts";

const OPENER = ":::question_for_user{recommend=1}";
const QUESTION = "### How often?\n\n1. **Weekly**\n   _Every Friday._\n\n2. **Monthly**";
const blank = " ".repeat(OPENER.length);

describe("blankCodexQuestionFences", () => {
  it("blanks both lines of the block that ends a reply and keeps its length", () => {
    expect(blankCodexQuestionFences(`${OPENER}\n\n${QUESTION}\n\n:::`)).toBe(
      `${blank}\n\n${QUESTION}\n\n   `,
    );
    expect(blankCodexQuestionFences(`I recommend weekly.\n${OPENER}\r\n${QUESTION}\n:::\n\n`)).toBe(
      `I recommend weekly.\n${blank} \n${QUESTION}\n   \n\n`,
    );
    expect(blankCodexQuestionFences(`:::question_for_user\n${QUESTION}\n:::`)).toBe(
      `${" ".repeat(20)}\n${QUESTION}\n   `,
    );
  });

  it.each([
    `${OPENER}\n\n${QUESTION}`,
    `${OPENER}\n\n${QUESTION}\n\n:::\n\nLet me know.`,
    `${QUESTION}\n\n:::`,
    `Write ${OPENER}\n\n${QUESTION}\n\n:::`,
    `${OPENER} now\n\n${QUESTION}\n\n:::`,
    `:::question_for_users\n\n${QUESTION}\n\n:::`,
    `${OPENER}\n\n${QUESTION}\n\n:::\n\n:::note\n\nMore.\n\n:::`,
    `\`\`\`md\n${OPENER}\n\n${QUESTION}\n\n:::`,
    `${OPENER}\n\n${QUESTION}\n\n::::`,
    ":::",
    "",
  ])("leaves %j as written", (markdown) => {
    expect(blankCodexQuestionFences(markdown)).toBe(markdown);
  });

  it("blanks a block after a closed code fence", () => {
    const reply = `\`\`\`ts\nconst a = 1;\n\`\`\`\n\n${OPENER}\n\n${QUESTION}\n\n:::`;
    expect(blankCodexQuestionFences(reply)).not.toContain(":::");
  });

  it("is neither read aloud nor found in a reply", () => {
    const text = `${OPENER}\n\nHow often?\n\n:::`;
    expect(readAloudText(text, true)).toBe("How often?");
    expect(searchableMessageSegments({ role: "assistant", text, streaming: false })).toEqual([
      "How often?",
    ]);
    expect(searchableMessageSegments({ role: "user", text, streaming: false })?.join("")).toContain(
      OPENER,
    );
  });
});
