import { describe, expect, it } from "@effect/vitest";

import { claudeCommandRecord, claudeTranscriptUserText } from "./ClaudeCommandTranscript.ts";

describe("claudeCommandRecord", () => {
  it.each([
    {
      text: "<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>opus</command-args>",
      expected: "/model opus",
    },
    {
      text: "<command-message>review-pr</command-message>\n<command-name>/review-pr</command-name>\n<command-args>PR 12</command-args>",
      expected: "$review-pr PR 12",
    },
  ])("classifies $expected as a prompt", ({ text, expected }) => {
    expect(claudeCommandRecord(text)).toEqual({ kind: "prompt", text: expected });
    expect(claudeTranscriptUserText(text)).toBe(expected);
  });

  it.each([
    {
      name: "stdout with surrounding whitespace",
      text: "\n <local-command-stdout>  Set model to `Opus 5.5` and saved as your default for new sessions\n</local-command-stdout>\t",
      expected: "Set model to `Opus 5.5` and saved as your default for new sessions",
    },
    {
      name: "the stdout placeholder",
      text: "<local-command-stdout>(no content)</local-command-stdout>",
      expected: "",
    },
    {
      name: "the stdout placeholder with whitespace",
      text: "<local-command-stdout>\n (no content) \t</local-command-stdout>",
      expected: "",
    },
    {
      name: "empty stdout",
      text: "<local-command-stdout></local-command-stdout>",
      expected: "",
    },
    {
      name: "stdout with a longer lookalike",
      text: "<local-command-stdout>(no content) yet</local-command-stdout>",
      expected: "(no content) yet",
    },
    {
      name: "multiline stderr",
      text: "<local-command-stderr>Could not set model\nto opus</local-command-stderr>",
      expected: "Could not set model\nto opus",
    },
    {
      name: "the stderr placeholder",
      text: "<local-command-stderr>(no content)</local-command-stderr>",
      expected: "",
    },
  ])("classifies $name as output and preserves its source for import", ({ text, expected }) => {
    expect(claudeCommandRecord(text)).toEqual({ kind: "output", text: expected });
    expect(claudeTranscriptUserText(text)).toBe(text);
  });

  it.each([
    ["plain text", "  Explain this record.\n"],
    ["empty text", ""],
    ["whitespace alone", " \t\n"],
    ["a partial output element", "<local-command-stdout>(no content)"],
    ["mismatched output tags", "<local-command-stdout>(no content)</local-command-stderr>"],
    ["output followed by prose", "<local-command-stdout>(no content)</local-command-stdout> here"],
    ["prose before output", "Example: <local-command-stdout>(no content)</local-command-stdout>"],
    [
      "two stdout elements",
      "<local-command-stdout>(no content)</local-command-stdout><local-command-stdout>next</local-command-stdout>",
    ],
    [
      "a prompt followed by output",
      "<command-name>/model</command-name>\n<local-command-stdout>(no content)</local-command-stdout>",
    ],
    [
      "output followed by a prompt",
      "<local-command-stdout>(no content)</local-command-stdout>\n<command-name>/model</command-name>",
    ],
  ])("leaves %s untouched", (_, text) => {
    expect(claudeCommandRecord(text)).toBeNull();
    expect(claudeTranscriptUserText(text)).toBe(text);
  });
});
