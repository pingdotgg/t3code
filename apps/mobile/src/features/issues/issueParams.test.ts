import { expect, it } from "vite-plus/test";

import { isSelectedIssueRow, selectedIssueKeyOf } from "./issueParams";

const row = { environmentId: "e", projectId: "p", host: "github.com", scope: "o/r", key: "7" };
const link = { environmentId: "e", projectId: "p", scope: "o/r", issueKey: "7" };

it("selects the listed row a hostless issue link names", () => {
  const hostless = selectedIssueKeyOf(link);
  expect(isSelectedIssueRow(hostless, row)).toBe(true);
  expect(isSelectedIssueRow(hostless, { ...row, host: "ghe.example.com" })).toBe(true);
  expect(isSelectedIssueRow(hostless, { ...row, projectId: "other" })).toBe(false);
});

it("keeps an explicit host exact", () => {
  const selected = selectedIssueKeyOf({ ...link, host: "GitHub.com" });
  expect(isSelectedIssueRow(selected, row)).toBe(true);
  expect(isSelectedIssueRow(selected, { ...row, host: "ghe.example.com" })).toBe(false);
});
