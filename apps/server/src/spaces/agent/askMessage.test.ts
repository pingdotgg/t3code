import { describe, expect, it } from "@effect/vitest";
import { agentAskMessage } from "./askMessage.ts";

const base = {
  pageTitle: "Roadmap",
  environmentId: "env_1",
  pageId: "page_1",
  prompt: "",
};
const EDIT =
  "Use the Spaces tools: read the target with t2_spaces_blocks_read, then change only what was asked with t2_spaces_blocks_apply. Do not create comments. When you are done, say in one or two sentences what you changed.";

describe("agentAskMessage", () => {
  it.each([
    {
      name: "improve on a block with a selection",
      input: {
        ...base,
        mode: "edit" as const,
        action: "improve" as const,
        blockId: "blk_intro",
        quote: "Kickoff is on Mondya",
      },
      expected: [
        'You were asked to work on the Spaces page "Roadmap".',
        "Improve the writing of the target. Keep its meaning, facts and formatting.",
        'Target: block blk_intro (selected text: "Kickoff is on Mondya")',
        EDIT,
        "environmentId: env_1 · pageId: page_1 · blockId: blk_intro",
      ],
    },
    {
      name: "translate with a prompt",
      input: {
        ...base,
        mode: "edit" as const,
        action: "translate" as const,
        language: "German",
        prompt: "  keep it formal ",
        blockId: "blk_intro",
      },
      expected: [
        'You were asked to work on the Spaces page "Roadmap".',
        "Translate the target into German. Keep its formatting.",
        "Request: keep it formal",
        "Target: block blk_intro",
        EDIT,
        "environmentId: env_1 · pageId: page_1 · blockId: blk_intro",
      ],
    },
    {
      name: "summarize a block",
      input: { ...base, mode: "edit" as const, action: "summarize" as const, blockId: "blk_intro" },
      expected: [
        'You were asked to work on the Spaces page "Roadmap".',
        "Add a short summary of the target as a new block right after it. Leave the target as it is.",
        "Target: block blk_intro",
        EDIT,
        "environmentId: env_1 · pageId: page_1 · blockId: blk_intro",
      ],
    },
    {
      name: "draft on the whole page",
      input: {
        ...base,
        mode: "edit" as const,
        action: "draft" as const,
        prompt: "A launch checklist for the mobile app",
      },
      expected: [
        'You were asked to work on the Spaces page "Roadmap".',
        "This page is new. Write its content for the request below. Keep the page title.",
        "Request: A launch checklist for the mobile app",
        "Target: the whole page",
        EDIT,
        "environmentId: env_1 · pageId: page_1",
      ],
    },
    {
      name: "a question in message mode",
      input: {
        ...base,
        mode: "message" as const,
        prompt: "What is the kickoff day?",
        blockId: "blk_intro",
      },
      expected: [
        'You were asked to work on the Spaces page "Roadmap".',
        "Request: What is the kickoff day?",
        "Target: block blk_intro",
        "Answer here in the chat. Do not change the page.",
        "environmentId: env_1 · pageId: page_1 · blockId: blk_intro",
      ],
    },
    {
      name: "an untitled page",
      input: { ...base, pageTitle: "", mode: "message" as const, prompt: "Summarize it" },
      expected: [
        'You were asked to work on the Spaces page "Untitled page".',
        "Request: Summarize it",
        "Target: the whole page",
        "Answer here in the chat. Do not change the page.",
        "environmentId: env_1 · pageId: page_1",
      ],
    },
  ])("renders $name", ({ input, expected }) => {
    expect(agentAskMessage(input)).toBe(expected.join("\n"));
  });
});
