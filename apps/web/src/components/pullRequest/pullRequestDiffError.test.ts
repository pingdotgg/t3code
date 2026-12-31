import { PullRequestOperationError } from "@t3tools/contracts/pullRequest";
import { describe, expect, it } from "vite-plus/test";

import { describePullRequestDiffError } from "./pullRequestDiffError";

describe("describePullRequestDiffError", () => {
  it("explains the rate limit in a pull request operation error", () => {
    const error = new PullRequestOperationError({
      operation: "diff",
      detail: "github requests to github.com are paused until the rate limit resets.",
    }).message;
    const result = describePullRequestDiffError(error, "GitHub", "pr");

    expect(result.title).toBe("GitHub rate limit reached");
    expect(result.description).toContain("after the limit resets");
    expect(result.description).not.toContain("PullRequestOperationError");
  });
});
