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

  it("leaves credit to the writer's instructions and defaults to each harness's trailer once", () => {
    const { prompt } = buildCommitMessagePrompt({
      ...input,
      producedBy: [
        { model: "claude-opus-5-5", harness: "Claude", coAuthor: "Claude <noreply@anthropic.com>" },
        {
          model: "claude-haiku-5-5",
          harness: "Claude",
          coAuthor: "Claude <noreply@anthropic.com>",
        },
        { model: "grok-5", harness: "Grok Build" },
      ],
    });

    expect(prompt).toContain("Where they prohibit crediting agents or co-authors, add no credit.");
    expect(prompt.split("  Co-authored-by: Claude <noreply@anthropic.com>\n")).toHaveLength(2);
    expect(prompt).toContain('- model "claude-haiku-5-5", harness Claude\n');
    expect(prompt).toContain('- model "grok-5", harness Grok Build\n');
    expect(prompt).not.toContain("Co-authored-by: Grok");
  });

  it("asks for no credit when no run changed a file", () => {
    const { prompt } = buildCommitMessagePrompt({ ...input, producedBy: [] });

    expect(prompt).not.toContain("Co-authored-by");
    expect(prompt).not.toContain("Implementation metadata");
    expect(prompt).not.toContain("trailers");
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
