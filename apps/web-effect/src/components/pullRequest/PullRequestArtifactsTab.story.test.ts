import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { assert, it } from "@effect/vitest";
import * as Story from "effect/ui/testing/Story";

import {
  LoadArtifactHtml,
  LoadArtifacts,
  PullRequestArtifactsTab,
  PullRequestArtifactsTabMessage as Message,
} from "./PullRequestArtifactsTab.ts";

const reference = {
  environmentId: EnvironmentId.make("memory"),
  projectId: ProjectId.make("proj-1"),
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 142,
};

const props = {
  reference,
  headSha: "abc123",
  url: "https://github.com/pingdotgg/t3code/pull/142/artifacts",
  openLabel: "Open on GitHub",
  theme: "dark" as const,
  detail: {
    provider: SourceControlProviderKind.make("github"),
    url: "https://github.com/pingdotgg/t3code/pull/142",
  },
  refreshToken: 0,
};

const report = {
  number: 7,
  name: "report.html",
  author: "octocat",
  commitSha: "abc1234567",
  markdown: null,
  htmlUpdatedAt: "2026-12-01T00:00:00Z",
};

it("an HTML artifact reads its document on expand and runs only once Preview is picked, as apps/web (#56933)", () => {
  const s = Story.start(PullRequestArtifactsTab, props).expectExact(LoadArtifacts);
  assert.deepStrictEqual(s.current.pending[0]?.command.args, {
    reference,
    headSha: "abc123",
    page: 1,
  });
  s.resolve(
    LoadArtifacts,
    Message.LoadedArtifacts({ page: 1, artifacts: { items: [report], hasNextPage: true } }),
  );
  s.send(Message.ToggledItem({ number: 7 })).expectExact(LoadArtifactHtml);
  const key = "7:2026-12-01T00:00:00Z";
  s.resolve(LoadArtifactHtml, Message.LoadedHtml({ key, html: "<p>Hi</p>" }));
  assert.isFalse(s.model.html[key]?.preview);
  s.send(Message.ChangedHtmlMode({ key, preview: true }));
  assert.isTrue(s.model.html[key]?.preview);
  // The next page starts collapsed and reads that page.
  s.send(Message.PressedPage({ page: 2 })).expectExact(LoadArtifacts);
  assert.deepStrictEqual(s.current.pending[0]?.command.args, {
    reference,
    headSha: "abc123",
    page: 2,
  });
  assert.isNull(s.model.expanded);
  s.resolve(
    LoadArtifacts,
    Message.LoadedArtifacts({ page: 2, artifacts: { items: [], hasNextPage: false } }),
  );
});
