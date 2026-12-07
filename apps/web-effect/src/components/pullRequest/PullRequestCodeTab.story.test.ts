import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { Story } from "effect/ui/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import * as Effect from "effect/Effect";

import {
  LoadPullRequestDiff,
  PullRequestCodeTab,
  PullRequestCodeTabEvents,
  PullRequestCodeTabMessage,
  newestCommitsFirst,
} from "./PullRequestCodeTab.ts";
import { PullRequestDetailPanelMessage } from "./pullRequestDetailSchema.ts";
import { ReviewThreadId } from "./pullRequestWrites.ts";

it("what a conversation card under a line sends goes to the panel that holds its state", () => {
  const s = Story.start(PullRequestCodeTab, {
    reference: {
      environmentId: EnvironmentId.make("memory"),
      projectId: ProjectId.make("proj-1"),
      host: "github.com",
      repository: "pingdotgg/t3code",
      number: 142,
    },
    theme: "dark",
    headSha: null,
    commits: [],
    reviewThreads: [],
    pendingComments: [],
    canInlineComment: true,
    canRangeComment: false,
    canMarkViewed: false,
  });
  s.keepPending(LoadPullRequestDiff);
  const reply = PullRequestDetailPanelMessage.PressedReply({
    threadId: ReviewThreadId.make("rt-1"),
  });
  s.send(PullRequestCodeTabMessage.ForwardedToPanel({ message: reply })).emitted(
    PullRequestCodeTabEvents.ForwardedToPanel({ message: reply }),
  );
});

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,1 +1,2 @@",
  " const a = 1;",
  "+const b = 2;",
  "",
].join("\n");

it.effect(
  "a line comment adds to the review on Cmd/Ctrl+Enter, not with Shift or Alt, as apps/web (#49976)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PullRequestCodeTab, {
        reference: {
          environmentId: EnvironmentId.make("memory"),
          projectId: ProjectId.make("proj-1"),
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 142,
        },
        theme: "dark",
        headSha: null,
        commits: [],
        reviewThreads: [],
        pendingComments: [],
        canInlineComment: true,
        canRangeComment: false,
        canMarkViewed: false,
      });
      s.resolve(
        LoadPullRequestDiff,
        PullRequestCodeTabMessage.SucceededLoadDiff({
          commit: null,
          patch: PATCH,
          truncated: false,
          nextCursor: null,
          append: false,
        }),
      );
      s.click(HtmlLocator.role("button", { name: "Comment on a line of src/a.ts" }));
      s.type(HtmlLocator.label("Line number"), "2");
      const field = HtmlLocator.label("Comment on lines src/a.ts");
      s.type(field, "Check this")
        .keydown(field, "Enter", { meta: true, shift: true })
        .expectIgnored()
        .keydown(field, "Enter", { ctrl: true, alt: true })
        .expectIgnored()
        .keydown(field, "Enter", { meta: true })
        .emitted(
          PullRequestCodeTabEvents.AddedPendingComment({
            comment: {
              id: "a.ts, line 2:0:10",
              label: "a.ts, line 2",
              draft: {
                path: "src/a.ts",
                position: { kind: "added", newLine: 2 },
                body: "Check this",
              },
            },
          }),
        );
    }),
);
it("lists GitHub commits newest first even when they share a timestamp", () => {
  const at = "2026-11-26T00:00:00Z";
  const commits = ["first", "second", "third"].map((oid) => ({
    oid,
    messageHeadline: oid,
    committedDate: at,
  }));
  assert.deepStrictEqual(
    newestCommitsFirst({ commits, provider: SourceControlProviderKind.make("github") }).map(
      (commit) => commit.oid,
    ),
    ["third", "second", "first"],
  );
});
