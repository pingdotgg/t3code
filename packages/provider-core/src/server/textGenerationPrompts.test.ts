import { buildCommitMessagePrompt, buildCommitPlanPrompt } from "./textGenerationPrompts.ts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { buildPrContentPrompt } from "./textGenerationPrompts.ts";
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
describe("buildCommitMessagePrompt", () => {
  it("excludes the current branch from commit and branch name generation", () => {
    const input = {
      branch: "fix/unrelated-wallet-bootstrap",
      stagedSummary: "M\tsrc/customer-events.ts",
      stagedPatch: "-class OldCustomerEvent {}\n+class CustomerEvent {}",
    };
    for (const includeBranch of [false, true]) {
      const { prompt } = buildCommitMessagePrompt({ ...input, includeBranch });

      expect(prompt).not.toContain(input.branch);
      expect(prompt).not.toContain("Branch:");
      expect(prompt).toContain(input.stagedSummary);
      expect(prompt).toContain(input.stagedPatch);
    }
  });
});

describe("buildCommitPlanPrompt", () => {
  it("requires an exact, ordered partition of change-unit IDs", () => {
    const result = buildCommitPlanPrompt({
      branch: "feature/split",
      changeUnitSummary: "H001\tsrc/a.ts\t@@ -1 +1 @@\nH002\tsrc/a.test.ts\twhole-file change",
      annotatedPatch: "### H001 — src/a.ts\n@@ -1 +1 @@\n-old\n+new",
    });

    expect(result.prompt).toContain("use every ID from Available change units exactly once");
    expect(result.prompt).toContain(
      "order prerequisite commits before commits that depend on them",
    );
    expect(result.prompt).toContain("H002\tsrc/a.test.ts");
    expect(result.prompt).not.toContain("feature/split");
    expect(result.prompt).not.toContain("Branch:");
    const decode = Schema.decodeUnknownSync(result.outputSchema);
    expect(() =>
      decode({
        commits: [{ subject: "Update behavior", body: "", hunkIds: ["H001"] }],
        assignments: { H001: 0 },
      }),
    ).toThrow();
  });
});
