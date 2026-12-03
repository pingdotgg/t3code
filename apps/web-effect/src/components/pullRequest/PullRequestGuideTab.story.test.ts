import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { Story } from "effect/ui/testing";

import {
  LoadGuide,
  PullRequestGuideTab,
  PullRequestGuideTabEvents,
  PullRequestGuideTabMessage,
} from "./PullRequestGuideTab.ts";

const reference = {
  environmentId: EnvironmentId.make("memory"),
  projectId: ProjectId.make("proj-1"),
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 142,
};

const file = {
  path: "src/routes.ts",
  previousPath: null,
  changeType: "modified",
  additions: 1,
  deletions: 0,
  diffStr: ["@@ -1,2 +1,3 @@", " const a = 1;", "+const b = 2;", " const c = 3;"].join("\n"),
};

it("a comment on an excerpt's lines joins the pending review at the file's position", () => {
  const s = Story.start(PullRequestGuideTab, {
    reference,
    theme: "dark",
    headSha: "abc",
    title: "Routes",
    url: "https://github.com/pingdotgg/t3code/pull/142",
    canInlineComment: true,
    pendingCount: 0,
  });
  s.keepPending(LoadGuide);
  s.send(PullRequestGuideTabMessage.SucceededLoadGuideDiff({ files: [file], nextCursor: null }));
  s.send(
    PullRequestGuideTabMessage.PressedExcerptGutter({
      excerpt: "0:0",
      path: file.path,
      side: "right",
      start: 2,
      end: 2,
    }),
  );
  s.send(PullRequestGuideTabMessage.UpdatedDraftBody({ value: "Why b?" }));
  s.send(PullRequestGuideTabMessage.PressedAddToReview()).emitted(
    PullRequestGuideTabEvents.AddedPendingComment({
      comment: {
        id: "routes.ts, line 2:0:6",
        label: "routes.ts, line 2",
        draft: { path: file.path, position: { kind: "added", newLine: 2 }, body: "Why b?" },
      },
    }),
  );
  assert.isNull(s.model.draft);
});
