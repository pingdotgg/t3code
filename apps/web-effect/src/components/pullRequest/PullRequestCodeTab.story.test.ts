import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { Story } from "effect/ui/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";

import {
  LoadPullRequestDiff,
  PullRequestCodeTab,
  PullRequestCodeTabEvents,
  PullRequestCodeTabMessage,
  RememberCodePlace,
  codePlaceKey,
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

it.effect(
  "the Code tab comes back with its folds, folders and top file after a thread switch, as apps/web (#50688)",
  () =>
    Effect.gen(function* () {
      const props = {
        reference: {
          environmentId: EnvironmentId.make("memory"),
          projectId: ProjectId.make("proj-1"),
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 50688,
        },
        theme: "dark",
        headSha: null,
        commits: [],
        reviewThreads: [],
        pendingComments: [],
        canInlineComment: false,
        canRangeComment: false,
        canMarkViewed: false,
      } as const;
      const first = Story.start(PullRequestCodeTab, props).resolve(
        LoadPullRequestDiff,
        PullRequestCodeTabMessage.SucceededLoadDiff({
          commit: null,
          patch: PATCH,
          truncated: false,
          nextCursor: null,
          append: false,
        }),
      );
      // The memory outlives the panel, so each place the tab saves is kept as the app keeps it.
      const key = codePlaceKey(props.reference, null);
      const keep = (place: {
        readonly folds: Readonly<Record<string, "folded" | "expanded">>;
        readonly foldedFolders: ReadonlyArray<string>;
        readonly topPath: string | null;
      }) => {
        const command = RememberCodePlace.make({ key, place: { foldAll: null, ...place } });
        first.expectExact(command).resolve(command, Component.noop);
        return command.effect;
      };
      first.send(PullRequestCodeTabMessage.ToggledFile({ path: "src/a.ts" }));
      const fold = first.current.model.folds["src/a.ts"];
      assert.isDefined(fold);
      const folds = { "src/a.ts": fold };
      yield* keep({ folds, foldedFolders: [], topPath: null });
      first.send(PullRequestCodeTabMessage.ToggledFolder({ path: "src" }));
      yield* keep({ folds, foldedFolders: ["src"], topPath: null });
      first.send(PullRequestCodeTabMessage.ScrolledFiles({ first: 0, scrolling: false }));
      yield* keep({ folds, foldedFolders: ["src"], topPath: "src/a.ts" });

      const again = Story.start(PullRequestCodeTab, props).keepPending(LoadPullRequestDiff).current
        .model;
      assert.deepStrictEqual(
        { folds: again.folds, foldedFolders: again.foldedFolders, restoreTop: again.restoreTop },
        { folds, foldedFolders: ["src"], restoreTop: "src/a.ts" },
      );
    }),
);
