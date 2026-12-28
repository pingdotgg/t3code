import * as Schema from "effect/Schema";
import { isOpenUiFenceLanguage } from "../../packages/openui/src/blocks.ts";
import { hubOpenUiProgramProblems } from "../../packages/openui/src/check.ts";

/**
 * Rich-answer checks, for a thread whose server has the Rich answers Labs setting on or off.
 * `block`: the answer is one plain sentence, then one fenced `openui-lang` block that parses
 * cleanly against The Hub's library. `plain`: no such block anywhere in the agent's text.
 */
export const OpenUiExpect = Schema.Struct({ answer: Schema.Literals(["block", "plain"]) });
export type OpenUiExpect = typeof OpenUiExpect.Type;

const FENCE = /^[ \t]*```([^\n`]*)\n([\s\S]*?)\n?^[ \t]*```[ \t]*$/gm;

const openUiBlocks = (text: string) =>
  [...text.matchAll(FENCE)].flatMap((match) =>
    isOpenUiFenceLanguage(match[1] ?? "") ? [{ at: match.index, program: match[2] ?? "" }] : [],
  );

/** One line of plain prose that ends in at most one sentence mark and opens no markdown structure. */
const isOnePlainSentence = (lead: string) =>
  lead !== "" &&
  !lead.includes("\n") &&
  !/^(?:[#>|*+-]|\d+[.)]\s)/.test(lead) &&
  (lead.match(/[.!?]+(?=\s|$)/g) ?? []).length <= 1;

export const gradeOpenUi = (
  expect: OpenUiExpect | undefined,
  /** Everything the agent said, including text before a tool call. */
  text: string,
  /** The last response's text once the turn ended; undefined while it has not. */
  finalText: string | undefined,
): ReadonlyArray<{ readonly check: string; readonly pass: boolean }> => {
  if (expect === undefined) return [];
  if (expect.answer === "plain")
    return [{ check: "openUi.plain", pass: openUiBlocks(text).length === 0 }];
  const blocks = openUiBlocks(finalText ?? "");
  const [block] = blocks;
  return [
    { check: "openUi.oneBlock", pass: finalText !== undefined && blocks.length === 1 },
    {
      check: "openUi.leadSentence",
      pass:
        finalText !== undefined &&
        block !== undefined &&
        isOnePlainSentence(finalText.slice(0, block.at).trim()),
    },
    {
      check: "openUi.parses",
      pass: block !== undefined && hubOpenUiProgramProblems(block.program).length === 0,
    },
  ];
};
