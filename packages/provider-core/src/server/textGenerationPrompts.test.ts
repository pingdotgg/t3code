import { describe, expect, it } from "vite-plus/test";

import { buildPrContentPrompt, buildThreadTitlePrompt } from "./textGenerationPrompts.ts";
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

describe("buildThreadTitlePrompt", () => {
  it("asks for a topic group only when there are candidates, with every key required", () => {
    const plain = buildThreadTitlePrompt({ message: "Fix the Android keyboard" });
    expect(plain.prompt).not.toContain("groupId");
    const topic = buildThreadTitlePrompt({
      message: "Fix the Android keyboard",
      topicGroups: [{ id: "mobile", name: "Mobile app", examples: ["iOS share sheet"] }],
    });
    expect(topic.prompt).toContain('Candidates: [{"id":"mobile","name":"Mobile app"');
    expect(Object.keys(topic.outputSchema.fields)).toEqual(["title", "groupId", "needsRefinement"]);
  });

  it("drops example titles before whole candidates, and never cuts a record", () => {
    const topicGroups = Array.from({ length: 20 }, (_, index) => ({
      id: `group-${index}`,
      name: `Group ${index}`,
      examples: Array.from({ length: index === 0 ? 1 : 5 }, () => "x".repeat(100)),
    }));
    const { prompt } = buildThreadTitlePrompt({ message: "Fix it", topicGroups });
    const candidates = JSON.parse(prompt.split("Candidates: ")[1]!);
    expect(candidates.map((group: { id: string }) => group.id)).toEqual(
      topicGroups.map((group) => group.id),
    );
    expect(candidates[0].examples).toHaveLength(1);
    expect(JSON.stringify(candidates).length).toBeLessThanOrEqual(4_000);
  });
});
