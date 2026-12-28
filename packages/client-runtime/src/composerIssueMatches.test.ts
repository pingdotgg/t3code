import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  type IssueListEntry,
  type IssueListResult,
  type IssueTrackerKind,
} from "@t3tools/contracts/issue";
import { expect, it } from "vite-plus/test";
import {
  composerExactIssueRef,
  composerIssueItems,
  composerIssueListInput,
  isComposerIssueNotFound,
  mergeComposerForgeItems,
} from "./composerIssueMatches.ts";

const projectId = "media-player" as ProjectId;
const repository = "example/media-player";
const tracker = "github" as IssueTrackerKind;
const scope = { projectId, tracker, scope: repository, host: "github.com" };
const issue = (key: string, overrides: Partial<IssueListEntry> = {}): IssueListEntry => ({
  ...scope,
  projectTitle: "Media Player",
  key,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
  url: `https://github.com/${repository}/issues/${key}`,
  state: { category: "open", name: "Open" },
  author: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  createdAt: "2026-12-26T00:00:00Z",
  updatedAt: "2026-12-26T00:00:00Z",
  closedAt: null,
  ...overrides,
});
const list = (entries: IssueListEntry[]) =>
  ({
    entries,
    scopes: [scope],
    viewers: {},
    trackers: [],
    errors: [],
    nextCursors: {},
  }) satisfies IssueListResult;
const matches = (entries: IssueListEntry[], query: string, exact: IssueListEntry | null = null) =>
  composerIssueItems({ entries, projectId, repository, query, exact, issueLabel: "Issue" });

it("finds #60 even if the latest 100 issues do not contain it, without searching for 60 in text", () => {
  expect(composerIssueListInput(projectId, "60")).toEqual({ projectId, state: "all", limit: 100 });
  expect(composerExactIssueRef(list([issue("601")]), projectId, repository, "60")).toEqual({
    ...scope,
    key: "60",
  });
  expect(composerExactIssueRef(list([issue("60")]), projectId, repository, "60")).toBeNull();
  const items = matches([issue("601")], "60", issue("60"));
  expect(items.map((item) => item.label)).toEqual(["#60", "#601"]);
  expect(items[0]?.issue.url).toBe(`https://github.com/${repository}/issues/60`);
});

it("uses host text search and keeps scope, numeric prefix, type and identity distinct", () => {
  expect(composerIssueListInput(projectId, "  HDR playback ").query).toBe("HDR playback");
  expect(
    matches(
      [
        issue("60"),
        issue("60"),
        issue("61"),
        issue("609"),
        issue("60", { scope: "other/repo" }),
        issue("60", { projectId: "other" as ProjectId }),
        issue("60", { tracker: "linear" as IssueTrackerKind }),
      ],
      "60",
    ).map((item) => item.label),
  ).toEqual(["#60", "#609"]);
  const prs = [
    { label: "#600", type: "pull-request" as const },
    { label: "#602", type: "pull-request" as const },
  ];
  const items = matches([issue("601"), issue("60")], "60");
  expect(mergeComposerForgeItems(prs, items, "60").map((item) => [item.type, item.label])).toEqual([
    ["issue", "#60"],
    ["pull-request", "#600"],
    ["pull-request", "#602"],
    ["issue", "#601"],
  ]);
  expect(mergeComposerForgeItems(prs, [], "60")).toEqual(prs);
});

it("does not resolve ambiguous hosts or non-GitHub scopes as GitHub issues", () => {
  expect(
    composerExactIssueRef(
      {
        ...list([]),
        scopes: [
          { ...scope, host: "github.com" },
          { ...scope, host: "github.example.com" },
        ],
      },
      projectId,
      repository,
      "60",
    ),
  ).toBeNull();
  expect(
    composerExactIssueRef(
      { ...list([]), scopes: [{ ...scope, tracker: "linear" as IssueTrackerKind }] },
      projectId,
      repository,
      "60",
    ),
  ).toBeNull();
  expect(composerExactIssueRef(list([]), projectId, repository, "0")).toBeNull();
  expect(composerExactIssueRef(list([]), projectId, repository, "retry")).toBeNull();
  expect(
    matches([issue("60", { state: { category: "closed", name: "Closed" } })], "60"),
  ).toHaveLength(1);
});

it("normalizes a zero-padded numeric query for list matches, exact lookups and ranking", () => {
  expect(composerExactIssueRef(list([issue("601")]), projectId, repository, "060")).toEqual({
    ...scope,
    key: "60",
  });
  expect(composerExactIssueRef(list([issue("60")]), projectId, repository, "060")).toBeNull();
  const items = matches([issue("601"), issue("60"), issue("61")], "060");
  expect(items.map((item) => item.label)).toEqual(["#60", "#601"]);
  expect(
    mergeComposerForgeItems([{ label: "#600" }], items, "060").map((item) => item.label),
  ).toEqual(["#60", "#600", "#601"]);
  expect(matches([issue("601")], "060", issue("60")).map((item) => item.label)).toEqual([
    "#60",
    "#601",
  ]);
});

it("only treats a genuine missing-issue error as a no-match", () => {
  const operation = "getIssue";
  expect(
    isComposerIssueNotFound(
      new IssueOperationError({ operation, detail: "No issue", reason: "not-found" }),
    ),
  ).toBe(true);
  expect(
    isComposerIssueNotFound(
      new IssueOperationError({ operation, detail: "API temporarily unavailable" }),
    ),
  ).toBe(false);
  expect(
    isComposerIssueNotFound(
      new IssueOperationError({ operation, detail: "Too many requests", reason: "rate-limited" }),
    ),
  ).toBe(false);
  expect(isComposerIssueNotFound(new Error("not-found"))).toBe(false);
});
