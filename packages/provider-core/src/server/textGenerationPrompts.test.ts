import { describe, expect, it } from "vite-plus/test";

import { buildCommitMessagePrompt, buildPrContentPrompt } from "./textGenerationPrompts.ts";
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

describe("buildCommitMessagePrompt", () => {
  const input = { branch: "main", stagedSummary: "M a.ts", stagedPatch: "diff" };

  it("names the producers without asking for credit the instructions did not request", () => {
    const { prompt } = buildCommitMessagePrompt({
      ...input,
      producedBy: [{ model: "claude-opus-5-5", harness: "Claude" }, { model: "grok-5" }],
    });

    expect(prompt).toContain('- model "claude-opus-5-5", harness Claude\n');
    expect(prompt).toContain('- model "grok-5", harness unknown\n');
    expect(prompt).toContain("If such credit is prohibited or no such request exists, add none.");
    expect(prompt).not.toContain("Co-authored-by");
  });

  it("says nothing about credit when no run changed the committed files", () => {
    const { prompt } = buildCommitMessagePrompt({ ...input, producedBy: [] });

    expect(prompt).toBe(buildCommitMessagePrompt(input).prompt);
    expect(prompt).not.toContain("Implementation metadata");
    expect(prompt).not.toContain("credit");
  });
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
