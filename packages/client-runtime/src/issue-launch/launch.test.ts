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
  buildIssueChatLaunchPlan,
  canLaunchFromIssue,
  draftIssueOf,
  issueLaunchSupport,
  issueLinkInput,
  pipelineRunIssue,
  pipelineWorkspaceStrategy,
  readLaunchProjectChoice,
  relatedIssueScope,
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
    const chip = {
      kind: "issue",
      tracker: "linear",
      host: "linear.app",
      scope: "ENG",
      key: "ENG-7",
    } as unknown as ComposerContextRecord;
    expect(attachedLaunchIssue(launch, [chip])).toBe(launch);
    expect(attachedLaunchIssue(launch, [legacy])).toBe(launch);
    expect(attachedLaunchIssue(launch, [])).toBeNull();
    expect(attachedLaunchIssue(null, [chip])).toBeNull();

    // A git host's key is only the number; the same number in another repository is not it.
    const github = { ...launch, tracker: "github", host: "github.com", scope: "acme/web" };
    const otherRepo = { ...chip, ...github, scope: "acme/api", key: "ENG-7" };
    expect(attachedLaunchIssue(github, [otherRepo as ComposerContextRecord])).toBeNull();
    expect(attachedLaunchIssue(github, [legacy])).toBeNull();
  });

  it("reads a related issue through its own team, or a git host issue's repository", () => {
    expect(
      [
        ["github", "acme/api", "ENG-12"],
        ["linear", "ENG", "OPS-3"],
        ["linear", "ENG", "not-a-key"],
      ].map(([tracker, scope, key]) =>
        relatedIssueScope({ tracker: tracker!, scope: scope! }, key!),
      ),
    ).toEqual(["acme/api", "OPS", "ENG"]);
  });

  it("launches as before on a server without issueLaunch", () => {
    const full = {
      ...detail,
      state: { category: "open", name: "Todo" },
      assignees: [],
      labels: [],
      comments: [],
      linkedPullRequests: [],
      body: "",
    } as unknown as IssueDetail;
    const plan = (support: ReturnType<typeof issueLaunchSupport>) =>
      buildIssueChatLaunchPlan({
        detail: full,
        workspace: "worktree",
        support,
        formatReference: () => "@ENG-7",
      });
    const old = plan(issueLaunchSupport(null));
    expect([old.record.kind, old.branchName, old.record.branchName]).toEqual([
      "linear-issue",
      "eng/eng-7",
      "eng/eng-7",
    ]);
    const current = plan(
      issueLaunchSupport({
        issueLaunch: true,
        settings: { issueBranchTemplates: { linear: "{key}" } },
      } as never),
    );
    expect([current.record.kind, current.branchName, current.record.branchName]).toEqual([
      "issue",
      "eng-7",
      "eng-7",
    ]);
    expect(pipelineRunIssue(full, "project-1" as ProjectId, { issueLaunch: false })).toBeNull();
    expect(canLaunchFromIssue({ tracker: "github" } as IssueDetail, { issueLaunch: false })).toBe(
      false,
    );
    expect(canLaunchFromIssue({ tracker: "linear" } as IssueDetail, { issueLaunch: false })).toBe(
      true,
    );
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
