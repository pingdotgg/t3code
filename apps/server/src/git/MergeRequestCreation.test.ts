import { describe, expect, it } from "vite-plus/test";
import {
  buildMergeRequestCreationBody,
  stripMergeRequestCreationActions,
} from "./MergeRequestCreation.ts";

describe("MR creation rules", () => {
  it.each([
    {
      subjects: ["fix: Correct behavior", "feat: Add behavior"],
      label: "Feature",
      branch: "codex/issue-123",
    },
    {
      subjects: ["feat(api)!: Replace behavior", "docs: Explain behavior"],
      label: "Feature",
      branch: "codex/issue-123",
    },
    {
      subjects: ["fix(api): Correct behavior", "fix!: Reject invalid input"],
      label: "Bug",
      branch: "codex/issue-123",
    },
    {
      subjects: ["fix: Correct behavior", "chore: Update dependency"],
      label: null,
      branch: "codex/issue-123",
    },
    { subjects: [], label: null, branch: "feature/ordinary" },
  ])("selects native actions for $subjects", ({ subjects, label, branch }) => {
    const body = buildMergeRequestCreationBody({
      body: "Description\n\n/assign @ai-choice",
      branch,
      subjects,
      rules: {
        copyIssueMetadata: true,
        closeIssueFromBranch: true,
        always: {
          commands: ["/assign @maintainer", "/assign @maintainer"],
          labels: ["priority::normal"],
        },
        feature: {
          commands: ["/request_review @feature-reviewer"],
          labels: ["dev::Feature", "priority::normal"],
        },
        bugfix: { commands: ["/request_review @bug-reviewer"], labels: ["dev::Bug"] },
      },
    });
    expect(body).toContain(
      branch === "codex/issue-123"
        ? "Description\n\nFixes #123\n/copy_metadata #123\n/assign @maintainer"
        : "Description\n\n/assign @maintainer",
    );
    expect(body.match(/\/assign @maintainer/g)).toHaveLength(1);
    expect(body.match(/priority::normal/g)).toHaveLength(1);
    expect(body).not.toContain("ai-choice");
    if (label) {
      expect(body).toContain(`~"dev::${label}"`);
      expect(body).toContain(
        `/request_review @${label === "Feature" ? "feature" : "bug"}-reviewer`,
      );
    } else {
      expect(body).not.toContain("dev::");
      expect(body).not.toContain("/request_review");
    }
  });

  it("strips generated quick actions while preserving literal examples in fenced code", () => {
    const body =
      "Description\n\n```text\n/assign @example\n```\n/label ~ai-choice\n~~~text\n/request_review @example\n~~~\n/assign @ai-choice\nFixes #999\n\n`/label` is a command.";
    expect(stripMergeRequestCreationActions(body)).toBe(
      "Description\n\n```text\n/assign @example\n```\n~~~text\n/request_review @example\n~~~\n\n`/label` is a command.",
    );
  });
});
