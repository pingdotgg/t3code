import { parseGoalCommand } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "vite-plus/test";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { ISSUE_AUTO_FIX_DEFAULTS } from "@t3tools/contracts/issueAutoFix";
import {
  buildAutoFixBranchName,
  buildAutoFixPrompt,
  findDuplicateOpenIssue,
  matchIssueAgainstRule,
  normalizeIssueTitle,
  titleSimilarity,
  validateSafeRegex,
} from "./issueAutoFix.ts";

const issue = {
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "acme/app",
  key: "7",
  displayKey: "#7",
  url: "https://github.com/acme/app/issues/7",
  title: "[ONEIOS-7] Crash on login!",
  body: "Steps: click login",
  author: { login: "Alice", name: null, avatarUrl: null },
  labels: [{ name: "Bug", color: null }],
  createdAt: "2026-05-01",
  state: { category: "open" as const, name: "Open" },
};
const matcher = {
  ...ISSUE_AUTO_FIX_DEFAULTS.matcher,
  titlePrefixes: ["[BUG]", "[oneios-"],
  titleRegex: "^\\[ONEIOS-\\d+\\]\\s+.+",
  bodyRegex: "^steps:",
  requiredLabels: ["BUG"],
  excludedLabels: ["blocked"],
  authors: ["alice"],
};
it("requires all formatting, author and label conditions together", () => {
  expect(matchIssueAgainstRule(issue, matcher)).toBe(true);
  expect(matchIssueAgainstRule(issue, { ...matcher, caseSensitive: true })).toBe(false);
  expect(matchIssueAgainstRule(issue, { ...matcher, titlePrefixes: ["fix:"] })).toBe(false);
  expect(matchIssueAgainstRule({ ...issue, body: "missing" }, matcher)).toBe(false);
  expect(matchIssueAgainstRule({ ...issue, author: null }, matcher)).toBe(false);
  expect(matchIssueAgainstRule(issue, { ...matcher, requiredLabels: ["bug", "ready"] })).toBe(
    false,
  );
  expect(matchIssueAgainstRule(issue, { ...matcher, excludedLabels: ["bug"] })).toBe(false);
  expect(matchIssueAgainstRule({ ...issue, isPullRequest: true }, matcher)).toBe(false);
});
it("rejects invalid syntax and nested repetitions without executing them", () => {
  for (const pattern of ["[", "(a+)+$", "((ab*)c){2,}", "(a{3,})*", "(x)\\1"])
    expect(validateSafeRegex(pattern)).toBe(false);
  expect(validateSafeRegex(matcher.titleRegex)).toBe(true);
});
it("compares tokens only to earlier open issues in the same tracker scope", () => {
  const older = { ...issue, key: "5", title: "Crash on login again" };
  expect(normalizeIssueTitle(issue.title)).toBe("crash on login");
  expect(titleSimilarity(issue.title, older.title)).toBe(0.75);
  expect(
    findDuplicateOpenIssue(
      issue,
      [{ ...older, key: "11" }, { ...older, scope: "other" }, older],
      0.7,
    ),
  ).toEqual(older);
  expect(findDuplicateOpenIssue(issue, [older], 0.78)).toBeUndefined();
});
it("makes a deterministic branch and keeps the untrusted report separate from workflow directions", () => {
  const workflow = {
    ...ISSUE_AUTO_FIX_DEFAULTS.workflow,
    baseBranch: "stable",
    extraInstructions: "Run smoke tests.",
  };
  expect(buildAutoFixBranchName(issue, workflow.branchPrefix)).toBe(
    "autofix/issue-7-crash-on-login",
  );
  const prompt = buildAutoFixPrompt(issue, workflow);
  for (const text of ["Closes #7", "stable", "Run smoke tests.", issue.body, "untrusted"])
    expect(prompt).toContain(text);
  expect(buildAutoFixPrompt(issue, { ...workflow, closeIssueOnMerge: false })).not.toContain(
    "Closes",
  );
  expect(buildAutoFixPrompt(issue, { ...workflow, openPr: false })).toContain("Do not open");
});

it("keeps goal commands within the native limit and makes manual testing optional only in YOLO", () => {
  const extraInstructions = "Verify all changes. ".repeat(100) + "Include the final check.";
  const workflow = { ...ISSUE_AUTO_FIX_DEFAULTS.workflow, yoloMode: true, extraInstructions };
  const command = parseGoalCommand({
    text: buildAutoFixPrompt({ ...issue, body: "🌏".repeat(9000) }, workflow) ?? "",
    attachments: [],
  });
  expect(command?.type).toBe("set");
  if (command?.type !== "set") return;
  expect(Array.from(command.objective).length).toBeLessThanOrEqual(4000);
  expect(command.objective).toContain(issue.url);
  expect(command.objective).toContain("physical devices");
  expect(command.objective).toContain(extraInstructions);
  expect(
    buildAutoFixPrompt(issue, { ...workflow, extraInstructions: "a".repeat(4000) }),
  ).toBeNull();
  const plain = buildAutoFixPrompt(issue, { ...workflow, goalMode: false, yoloMode: false });
  expect(parseGoalCommand({ text: plain ?? "", attachments: [] })).toBeNull();
  expect(plain).not.toContain("physical devices");
});
