import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as Locator from "effect/ui/testing/Locator";
import * as Story from "effect/ui/testing/Story";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Effect from "effect/Effect";

import { patchReviewComment } from "../../lib/pierreDiff.ts";
import {
  BuildGuideLineComment,
  LoadGuide,
  LoadGuideDiff,
  PullRequestGuideTab,
  PullRequestGuideTabEvents,
  PullRequestGuideTabMessage,
} from "./PullRequestGuideTab.ts";
import { ReadGuideProgress } from "./guideTour.ts";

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

it("lines selected in an excerpt can be asked about, even without the right to comment, as apps/web", () => {
  const s = Story.start(PullRequestGuideTab, {
    reference,
    theme: "dark",
    headSha: "abc",
    title: "Routes",
    url: "https://github.com/pingdotgg/t3code/pull/142",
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
  s.send(PullRequestGuideTabMessage.UpdatedDraftBody({ value: " Why b? " }));
  s.send(PullRequestGuideTabMessage.PressedAskAgent());
  assert.isNull(s.model.draft);
  assert.deepStrictEqual(s.pending.at(-1)?.command.args, {
    path: file.path,
    patch: file.diffStr,
    side: "right",
    start: 2,
    end: 2,
    request: "Why b?",
  });
  const comment = {
    id: "pull-request-guide:src/routes.ts:additions:2:additions:2",
    sectionId: "pull-request-guide:src/routes.ts",
    sectionTitle: "Review guide",
    filePath: file.path,
    startIndex: 1,
    endIndex: 1,
    rangeLabel: "L2",
    text: "Why b?",
    diff: "+const b = 2;",
  };
  s.resolve(
    BuildGuideLineComment,
    PullRequestGuideTabMessage.SucceededBuildLineComment({ comment, request: "Why b?" }),
  ).emitted(PullRequestGuideTabEvents.RequestedAskAboutLines({ comment, request: "Why b?" }));
});

it.effect("the asked-about lines quote the excerpt's diff", () =>
  Effect.gen(function* () {
    const comment = yield* patchReviewComment({
      id: "lines",
      sectionId: "pull-request-guide:src/routes.ts",
      sectionTitle: "Review guide",
      filePath: file.path,
      patch: file.diffStr,
      range: { start: 2, side: "additions", end: 2, endSide: "additions" },
      text: "Why b?",
    });
    assert.include(comment?.diff ?? "", "const b = 2;");
  }),
);

it.effect(
  "an open guide file row shows its whole path and its note on a line of its own, as apps/web (#50544)",
  () =>
    Effect.gen(function* () {
      const path = "apps/web-effect/src/components/pullRequest/a-long-file-name.ts";
      const s = yield* HtmlScene.make(PullRequestGuideTab, {
        reference,
        theme: "dark",
        headSha: "abc",
        title: "Routes",
        url: "https://github.com/pingdotgg/t3code/pull/142",
        canInlineComment: true,
        pendingCount: 0,
      });
      s.resolve(
        LoadGuide,
        PullRequestGuideTabMessage.SucceededLoadGuide({
          result: {
            currentHeadSha: "abc",
            run: null,
            guide: {
              headSha: "abc",
              generatedAt: "2026-12-01T00:00:00.000Z",
              modelSelection: {
                instanceId: ProviderInstanceId.make("devReplay"),
                model: "showcase",
              },
              stops: [
                {
                  title: "Wire it",
                  summary: "One layer.",
                  attention: null,
                  excerpts: [],
                  files: [{ path, note: "Renamed the export" }],
                  notes: [],
                  questions: [],
                },
              ],
            },
          },
        }),
      );
      s.resolve(
        LoadGuideDiff,
        PullRequestGuideTabMessage.SucceededLoadGuideDiff({ files: [], nextCursor: null }),
      ).resolve(ReadGuideProgress, null);
      const row = HtmlLocator.role("button", { name: new RegExp(path) });
      s.expect(row).toHaveAttribute("aria-expanded", "false");
      s.expect(Locator.text("apps/web-effect/", { exact: true })).toBeAbsent();
      s.click(row);
      s.expect(row).toHaveAttribute("aria-expanded", "true");
      // The wrapped path draws one segment per directory, as apps/web's TooltipPath.
      s.expect(Locator.text("apps/", { exact: true })).toExist();
      s.expect(Locator.text("Renamed the export", { exact: true })).toHaveAttribute(
        "class",
        /\bbasis-full\b/,
      );
    }),
);
