import type {
  ComposerContextRecord,
  IssueDetail,
  IssueTrackerConnectionList,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  attachedLaunchIssue,
  draftIssueOf,
  issueLinkInput,
  pipelineWorkspaceStrategy,
  readLaunchProjectChoice,
  resolveIssueLaunchProject,
  resolveLaunchProject,
  writeLaunchProjectChoice,
} from "./launch.ts";

const detail = {
  tracker: "linear",
  host: "linear.app",
  scope: "ENG",
  key: "ENG-7",
  displayKey: "ENG-7",
  title: "Handshake",
  url: "https://linear.app/acme/issue/ENG-7",
  projectId: "project-1",
  branchName: "eng/eng-7",
} as unknown as IssueDetail;

describe("issue launch", () => {
  it("links only while the issue chip is still attached", () => {
    const launch = draftIssueOf(detail, "eng/eng-7");
    const legacy = { kind: "linear-issue", issueId: "ENG-7" } as unknown as ComposerContextRecord;
    const chip = { kind: "issue", key: "ENG-7" } as unknown as ComposerContextRecord;
    expect(attachedLaunchIssue(launch, [chip])).toBe(launch);
    expect(attachedLaunchIssue(launch, [legacy])).toBe(launch);
    expect(attachedLaunchIssue(launch, [])).toBeNull();
    expect(attachedLaunchIssue(null, [chip])).toBeNull();
  });

  it("links the thread through its own project, defaulting to the issue's", () => {
    const issue = draftIssueOf(detail, "eng/eng-7");
    const threadId = "thread-1" as ThreadId;
    expect(issueLinkInput({ issue, threadId })).toEqual({
      threadId,
      tracker: "linear",
      host: "linear.app",
      scope: "ENG",
      key: "ENG-7",
      projectId: "project-1",
      url: "https://linear.app/acme/issue/ENG-7",
      displayKey: "ENG-7",
      title: "Handshake",
      source: "manual",
    });
    expect(issueLinkInput({ issue, threadId, projectId: "other" as never }).projectId).toBe(
      "other",
    );
  });

  it("starts a pipeline worktree on the issue's branch", () => {
    expect(
      pipelineWorkspaceStrategy({ workspace: "worktree", baseRef: "main", branchName: "eng/x" }),
    ).toEqual({ type: "worktree", baseRef: "main", branch: "eng/x", freeBranchName: true });
    expect(
      pipelineWorkspaceStrategy({ workspace: "worktree", baseRef: null, branchName: "" }),
    ).toEqual({ type: "worktree", baseRef: "HEAD" });
    expect(
      pipelineWorkspaceStrategy({ workspace: "local", baseRef: "main", branchName: "eng/x" }),
    ).toEqual({ type: "root" });
  });

  it("starts in the bound project, else a remembered one that still exists, else asks", () => {
    const [web, api] = ["web", "api"] as ProjectId[];
    const available = [web!, api!];
    expect(resolveLaunchProject({ bound: [api!], remembered: web, available })).toEqual({
      projectId: api,
      bound: true,
    });
    expect(
      resolveLaunchProject({ bound: ["gone" as ProjectId], remembered: web, available }),
    ).toEqual({ projectId: web, bound: false });
    expect(resolveLaunchProject({ bound: [], remembered: "gone", available })).toEqual({
      projectId: null,
      bound: false,
    });
  });

  it("finds a project bound with any account, else a git host issue's own project", () => {
    const [web, api] = ["web", "api"] as ProjectId[];
    const connections = {
      trackers: [],
      bindings: { [web!]: { tracker: "jira", scope: "OPS" } },
      accountBindings: { [api!]: { tracker: "jira", accountId: "second", scope: "PROJ" } },
    } as unknown as IssueTrackerConnectionList;
    const resolve = (tracker: string, scope: string, projectId: ProjectId) =>
      resolveIssueLaunchProject({
        detail: { tracker, scope, projectId } as IssueDetail,
        connections,
        remembered: null,
        available: [web!, api!],
      });
    expect(resolve("jira", "proj", web!)).toEqual({ projectId: api, bound: true });
    expect(resolve("github", "acme/api", api!)).toEqual({ projectId: api, bound: true });
    expect(resolve("jira", "OTHER", web!)).toEqual({ projectId: null, bound: false });
  });

  it("carries a launch project picked under the old storage key over", () => {
    const store = new Map([["t3code:linear:launch-projects:v1", JSON.stringify({ team: "web" })]]);
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    };
    expect(readLaunchProjectChoice(storage, "team")).toBe("web");
    writeLaunchProjectChoice(storage, "other", "api" as ProjectId);
    expect(JSON.parse(store.get("t3code:issue-launch:launch-projects:v1")!)).toEqual({
      team: "web",
      other: "api",
    });
  });
});
