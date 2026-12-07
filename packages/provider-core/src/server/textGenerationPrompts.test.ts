import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts";

import { buildKnowledgeCandidatesPrompt, buildPrContentPrompt } from "./textGenerationPrompts.ts";
import { normalizeCliError } from "./textGenerationUtils.ts";

describe("normalizeCliError", () => {
  it("does not expose CLI failure details in the public error message", () => {
    const result = normalizeCliError(
      "codex",
      "generateCommitMessage",
      new Error("request failed with access_token=secret-token"),
      "Failed to generate a commit message",
    );

    expect(result.detail).toBe("Failed to generate a commit message");
    expect(result.message).not.toContain("secret-token");
  });
});

it("preserves each run boundary and terminal outcome in family review prompts", () => {
  const { prompt } = buildKnowledgeCandidatesPrompt({
    runOutcome: "completed",
    messages: [
      {
        ref: "M1",
        role: "user",
        text: "Keep the API stable.",
        threadId: "root",
        runId: "run-a",
        runOutcome: "interrupted",
      },
      {
        ref: "M2",
        role: "assistant",
        text: "Checked compatibility.",
        threadId: "child",
        runId: "run-b",
        runOutcome: "completed",
      },
      {
        ref: "M3",
        role: "user",
        text: "I propose making the experimental schema permanent.",
        provenance: {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("coordinator"),
        },
      },
    ],
  });
  expect(prompt).toContain("[M1] user (T1/R1, interrupted):\nKeep the API stable.");
  expect(prompt).toContain("[M2] assistant (T2/R2, completed):\nChecked compatibility.");
  expect(prompt).toContain('[M3] agent (thread "coordinator")');
  expect(prompt).not.toContain("[M3] user");
});

describe("buildPrContentPrompt", () => {
  const change = {
    baseBranch: "main",
    headBranch: "feature/subtract",
    commitSummary: "Add subtract helper",
    diffSummary: "math.ts | 4 ++++",
    diffPatch: "+export function subtract(a: number, b: number) {",
  };
  const requiredHeadings =
    "body must be markdown and include headings '## Summary' and '## Testing'";

  it("lets custom instructions replace the default body format", () => {
    const { prompt } = buildPrContentPrompt({
      ...change,
      policy: {
        kind: "custom",
        inferRepositoryConventions: false,
        changeRequestInstructions:
          "Always leave the PR/MR description completely empty. Do not include headings, summaries, testing notes, or attribution.",
      },
    });
    expect(prompt).toContain("Always leave the PR/MR description completely empty.");
    expect(prompt).not.toContain(requiredHeadings);
  });
});
