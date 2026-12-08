import { expect, it } from "vite-plus/test";
import {
  ProjectId,
  SourceControlProviderKind,
  type ThreadPullRequestLink,
  type PullRequestSummary,
} from "@t3tools/contracts";
import { overlayWorkstreamPr } from "./prSnapshot";
it("keeps merged PRs final and retains saved optional fields absent from a newer summary", () => {
  const link: ThreadPullRequestLink = {
    host: "github.com",
    repository: "acme/app",
    number: 1,
    url: "https://github.com/acme/app/pull/1",
    source: "created",
    linkedAt: "2026-12-07T10:00:00Z",
    stack: null,
    snapshot: {
      state: "merged",
      title: "Feature",
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-12-07T11:00:00Z",
      syncedAt: "2026-12-07T11:01:00Z",
      checksState: "passing",
    },
  };
  const summary: PullRequestSummary = {
    provider: SourceControlProviderKind.make("github"),
    projectId: ProjectId.make("project"),
    repository: "acme/app",
    number: 1,
    title: "Feature",
    url: link.url,
    state: "open",
    headBranch: "feature",
    baseBranch: "main",
    updatedAt: "2026-12-07T10:00:00Z",
    observedAt: Date.parse("2026-12-07T12:00:00Z"),
  };
  expect(overlayWorkstreamPr(link, summary)).toBe(link);
  const incoming = { ...summary, state: "merged" as const, updatedAt: "2026-12-07T12:00:00Z" };
  expect(overlayWorkstreamPr(link, incoming).snapshot?.checksState).toBe("passing");
  expect(overlayWorkstreamPr(link, incoming).snapshot?.state).toBe("merged");
});
