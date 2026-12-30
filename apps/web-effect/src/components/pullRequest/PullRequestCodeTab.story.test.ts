import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { assert, it } from "@effect/vitest";
import * as Story from "effect/ui/testing/Story";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";

import { Toast } from "../../ui/index.ts";

import {
  BuildCodeLineComment,
  LoadPullRequestDiff,
  LoadWithheldFile,
  PullRequestCodeTab,
  PullRequestCodeTabEvents,
  PullRequestCodeTabMessage,
  RememberCodePlace,
  codePlaceKey,
  newestCommitsFirst,
} from "./PullRequestCodeTab.ts";
import { TrackCodeTop, type CodeTop } from "./codeViewTop.ts";
import { PullRequestDetailPanelMessage } from "./pullRequestDetailSchema.ts";
import { ReviewThreadId } from "./pullRequestWrites.ts";
import { RenderAnnotatedReviewDiff } from "../../lib/pierreDiff.ts";
import {
  PullRequestMarkdownTextarea,
  PullRequestMarkdownTextareaEvents,
} from "./PullRequestMarkdownTextarea.ts";
import { AppClock } from "../../lib/appClock.ts";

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
      s.shared(AppClock, "2026-12-03T12:00:00.000Z");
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
      s.expectMount(TrackCodeTop({ restore: null }));
      s.click(HtmlLocator.role("button", { name: "Comment on a line of src/a.ts" }));
      s.type(HtmlLocator.label("Line number"), "2");
      s.childEmit(
        PullRequestMarkdownTextarea,
        "line-draft",
        PullRequestMarkdownTextareaEvents.ChangedValue({ value: "Check this" }),
      )
        .childEmit(
          PullRequestMarkdownTextarea,
          "line-draft",
          PullRequestMarkdownTextareaEvents.PressedSend(),
        )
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
it.effect(
  "a selection of lines outside the diff says why it takes no comment, as apps/web (#50527)",
  () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestCodeTab, {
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
      s.shared(AppClock, "2026-12-03T12:00:00.000Z");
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
      const expanded = { path: "src/a.ts", side: "right", start: 9, end: 9 } as const;
      const draft = () => s.model.draft;
      // A gutter press on an expanded line ends a selection too, which alone explains it.
      s.send(PullRequestCodeTabMessage.PressedGutter(expanded));
      assert.isNull(draft());
      s.send(PullRequestCodeTabMessage.PressedGutter({ ...expanded, selected: true })).sent(
        Toast.Owner,
        Toast.add({
          id: "pull-request-unanchored-selection",
          variant: "info",
          title: "Comments must be anchored to a line within the diff.",
        }),
      );
      assert.isNull(draft());
      s.send(
        PullRequestCodeTabMessage.PressedGutter({ ...expanded, start: 2, end: 2, selected: true }),
      );
      assert.strictEqual(draft()?.end, 2);
    }),
);

it.effect(
  "an unsent line comment stays while whitespace changes show and hide, as apps/web (#68759)",
  () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestCodeTab, {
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
      s.shared(AppClock, "2026-12-03T12:00:00.000Z");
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
      s.send(
        PullRequestCodeTabMessage.PressedGutter({
          path: "src/a.ts",
          side: "right",
          start: 2,
          end: 2,
          selected: true,
        }),
      ).send(PullRequestCodeTabMessage.UpdatedDraftBody({ value: "Unsent review note" }));
      s.send(PullRequestCodeTabMessage.ToggledWhitespace())
        .send(PullRequestCodeTabMessage.ToggledWhitespace())
        .send(PullRequestCodeTabMessage.PickedDiffOption({ value: "whitespace", checked: true }));
      assert.strictEqual(s.model.draft?.body, "Unsent review note");
    }),
);

it.effect("selected lines go to the agent with the request, as apps/web's Add to agent", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestCodeTab, {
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
      // Without the right to comment, the lines can still be asked about.
      canInlineComment: false,
      canRangeComment: false,
      canMarkViewed: false,
    });
    s.shared(AppClock, "2026-12-03T12:00:00.000Z");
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
    s.send(
      PullRequestCodeTabMessage.PressedGutter({
        path: "src/a.ts",
        side: "right",
        start: 2,
        end: 2,
        selected: true,
      }),
    )
      .send(PullRequestCodeTabMessage.UpdatedDraftBody({ value: "Why this line?" }))
      .send(PullRequestCodeTabMessage.PressedAddToAgent())
      .expectExact(
        BuildCodeLineComment.make({
          number: 142,
          path: "src/a.ts",
          patch: PATCH,
          side: "right",
          start: 2,
          end: 2,
          request: "Why this line?",
        }),
      );
    const comment = {
      id: "pull-request-selection:src/a.ts:additions:2:additions:2",
      sectionId: "pull-request:142",
      sectionTitle: "PR #142 review",
      filePath: "src/a.ts",
      startIndex: 0,
      endIndex: 0,
      rangeLabel: "line 2",
      text: "Why this line?",
      diff: "+b",
    };
    s.resolve(
      BuildCodeLineComment,
      PullRequestCodeTabMessage.SucceededBuildLineComment({ comment, request: "Why this line?" }),
    ).emitted(
      PullRequestCodeTabEvents.RequestedAskAboutLines({ comment, request: "Why this line?" }),
    );
    assert.isNull(s.model.draft);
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
  // Another host's commits at one instant also list the later-listed one first, as apps/web.
  assert.deepStrictEqual(
    newestCommitsFirst({ commits, provider: SourceControlProviderKind.make("gitlab") }).map(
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
        readonly top: CodeTop | null;
      }) => {
        const command = RememberCodePlace.make({ key, place: { foldAll: null, ...place } });
        first.expectExact(command).resolve(command, Component.noop);
        return command.effect;
      };
      first.send(PullRequestCodeTabMessage.ToggledFile({ path: "src/a.ts" }));
      const fold = first.current.model.folds["src/a.ts"];
      assert.isDefined(fold);
      const folds = { "src/a.ts": fold };
      yield* keep({ folds, foldedFolders: [], top: null });
      first.send(PullRequestCodeTabMessage.ToggledFolder({ path: "src" }));
      yield* keep({ folds, foldedFolders: ["src"], top: null });
      const top = {
        path: "src/a.ts",
        offset: 40,
        line: { lineNumber: 2, side: "additions" },
      } as const;
      first.send(PullRequestCodeTabMessage.ScrolledFiles({ top }));
      yield* keep({ folds, foldedFolders: ["src"], top });

      const again = Story.start(PullRequestCodeTab, props).keepPending(LoadPullRequestDiff).current
        .model;
      assert.deepStrictEqual(
        { folds: again.folds, foldedFolders: again.foldedFolders, restoreTop: again.restoreTop },
        { folds, foldedFolders: ["src"], restoreTop: top },
      );
    }),
);

const filePatch = (path: string) =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,1 +1,2 @@",
    " const a = 1;",
    "+const b = 2;",
    "",
  ].join("\n");

it.effect(
  "the Code tab loads later diff pages until the file it left at the top is back, as apps/web (#50688)",
  () =>
    Effect.gen(function* () {
      const reference = {
        environmentId: EnvironmentId.make("memory"),
        projectId: ProjectId.make("proj-1"),
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 50689,
      };
      const top = {
        path: "src/c.ts",
        offset: 0,
        line: { lineNumber: 2, side: "additions" },
      } as const;
      yield* RememberCodePlace.make({
        key: codePlaceKey(reference, null),
        place: { foldAll: null, folds: {}, foldedFolders: [], top },
      }).effect;
      const page = (patch: string, cursor: string | null, nextCursor: string | null) => {
        const command = LoadPullRequestDiff.make({ reference, commit: null, cursor });
        const result = PullRequestCodeTabMessage.SucceededLoadDiff({
          commit: null,
          patch,
          truncated: false,
          nextCursor,
          append: cursor !== null,
        });
        return { command, result };
      };
      const first = page(filePatch("src/a.ts"), null, "p2");
      const second = page(filePatch("src/b.ts"), "p2", "p3");
      const third = page(filePatch("src/c.ts"), "p3", "p4");
      const s = Story.start(PullRequestCodeTab, {
        reference,
        theme: "dark",
        headSha: null,
        commits: [],
        reviewThreads: [],
        pendingComments: [],
        canInlineComment: false,
        canRangeComment: false,
        canMarkViewed: false,
      })
        .resolve(first.command, first.result)
        .resolve(second.command, second.result)
        .resolve(third.command, third.result);
      assert.deepStrictEqual(
        {
          files: s.current.model.files.map((file) => file.path),
          nextCursor: s.current.model.nextCursor,
          restoreTop: s.current.model.restoreTop,
          seekPath: s.current.model.seekPath,
          loadingMore: s.current.model.loadingMore,
        },
        {
          files: ["src/a.ts", "src/b.ts", "src/c.ts"],
          nextCursor: "p4",
          restoreTop: top,
          seekPath: null,
          loadingMore: false,
        },
      );
    }),
);

it.effect("a file too large for the diff loads on its own when asked, as apps/web (#37007)", () =>
  Effect.gen(function* () {
    const reference = {
      environmentId: EnvironmentId.make("memory"),
      projectId: ProjectId.make("proj-1"),
      host: "github.com",
      repository: "pingdotgg/t3code",
      number: 142,
    };
    const s = yield* HtmlScene.make(PullRequestCodeTab, {
      reference,
      theme: "dark",
      headSha: null,
      commits: [],
      reviewThreads: [],
      pendingComments: [],
      canInlineComment: false,
      canRangeComment: false,
      canMarkViewed: false,
    });
    s.shared(AppClock, "2026-12-03T12:00:00.000Z");
    s.resolve(
      LoadPullRequestDiff,
      PullRequestCodeTabMessage.SucceededLoadDiff({
        commit: null,
        patch: PATCH,
        truncated: true,
        nextCursor: null,
        append: false,
        omitted: [{ path: "src/big.json", additions: 9000, deletions: 3 }],
        withheldReadable: true,
      }),
    );
    const big = HtmlLocator.role("region", { name: "src/big.json" });
    const loaded = PATCH.replaceAll("src/a.ts", "src/big.json");
    s.expectMount(TrackCodeTop({ restore: null }))
      .click(Locator.inside(big, HtmlLocator.role("button", { name: "Expand diff" })))
      .resolve(RememberCodePlace, Component.noop)
      .expect(big)
      .toHaveText(/Diff too large to display\./)
      .click(HtmlLocator.role("button", { name: "Load diff" }))
      .expectExact(LoadWithheldFile.make({ reference, commit: null, path: "src/big.json" }))
      .expect(HtmlLocator.role("button", { name: "Loading..." }))
      .toBeDisabled()
      .resolve(
        LoadWithheldFile,
        PullRequestCodeTabMessage.SucceededLoadWithheld({
          commit: null,
          path: "src/big.json",
          patch: loaded,
        }),
      )
      .expect(Locator.text("Diff too large to display.", { exact: false }))
      .toBeAbsent()
      // Its own diff renders in place of the notice.
      .expectMount(
        RenderAnnotatedReviewDiff({
          fileName: "src/big.json",
          diffStr: loaded,
          theme: "dark",
          diffStyle: "unified",
          wrap: true,
          commentable: true,
          contents: { ...reference, commit: null, previousPath: null },
          annotations: [],
        }),
      );
  }),
);

it.effect(
  "a refresh reads the diff again and the withheld file the reader loaded with it, as apps/web (#37007)",
  () =>
    Effect.gen(function* () {
      const reference = {
        environmentId: EnvironmentId.make("memory"),
        projectId: ProjectId.make("proj-1"),
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 142,
      };
      const props = {
        reference,
        theme: "dark" as const,
        headSha: null,
        commits: [],
        reviewThreads: [],
        pendingComments: [],
        canInlineComment: false,
        canRangeComment: false,
        canMarkViewed: false,
      };
      const page = PullRequestCodeTabMessage.SucceededLoadDiff({
        commit: null,
        patch: PATCH,
        truncated: true,
        nextCursor: null,
        append: false,
        omitted: [{ path: "src/big.json", additions: 9000, deletions: 3 }],
        withheldReadable: true,
      });
      const loaded = PATCH.replaceAll("src/a.ts", "src/big.json");
      const s = yield* Story.make(PullRequestCodeTab, props);
      s.shared(AppClock, "2026-12-03T12:00:00.000Z");
      s.resolve(LoadPullRequestDiff, page)
        .send(PullRequestCodeTabMessage.PressedLoadWithheld({ path: "src/big.json" }))
        .resolve(
          LoadWithheldFile,
          PullRequestCodeTabMessage.SucceededLoadWithheld({
            commit: null,
            path: "src/big.json",
            patch: loaded,
          }),
        )
        .props((current) => ({ ...current, refreshToken: 1 }))
        .subscription("refresh:1", PullRequestCodeTabMessage.ReceivedRefresh({ token: 1 }))
        .resolve(LoadPullRequestDiff, page)
        .expectExact(LoadWithheldFile.make({ reference, commit: null, path: "src/big.json" }));
      // The loaded diff stays while it is read again.
      assert.match(
        s.model.files.find((file) => file.path === "src/big.json")?.patch ?? "",
        /^@@ /m,
      );
      s.resolve(
        LoadWithheldFile,
        PullRequestCodeTabMessage.SucceededLoadWithheld({
          commit: null,
          path: "src/big.json",
          patch: "",
        }),
      );
      assert.strictEqual(s.model.withheldStatus?.["src/big.json"], "empty");
      assert.strictEqual(s.model.files.find((file) => file.path === "src/big.json")?.patch, "");
    }),
);

it.effect(
  "a withheld file turned into a symlink loads both its deletion and its link, each in its own entry, as apps/web (#68507)",
  () =>
    Effect.gen(function* () {
      const reference = {
        environmentId: EnvironmentId.make("memory"),
        projectId: ProjectId.make("proj-1"),
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 142,
      };
      const s = yield* Story.make(PullRequestCodeTab, {
        reference,
        theme: "dark",
        headSha: null,
        commits: [],
        reviewThreads: [],
        pendingComments: [],
        canInlineComment: false,
        canRangeComment: false,
        canMarkViewed: false,
      });
      s.shared(AppClock, "2026-12-03T12:00:00.000Z");
      const gone = "diff --git a/big.ts b/big.ts\ndeleted file mode 100644\n";
      const link = "diff --git a/big.ts b/big.ts\nnew file mode 120000\n";
      const deletion = `${gone}--- a/big.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const big = 1;\n`;
      const creation = `${link}--- /dev/null\n+++ b/big.ts\n@@ -0,0 +1 @@\n+target.ts\n`;
      s.resolve(
        LoadPullRequestDiff,
        PullRequestCodeTabMessage.SucceededLoadDiff({
          commit: null,
          patch: gone + link,
          truncated: true,
          nextCursor: null,
          append: false,
          omitted: [{ path: "big.ts", additions: 1, deletions: 1 }],
          withheldReadable: true,
        }),
      )
        .send(PullRequestCodeTabMessage.PressedLoadWithheld({ path: "big.ts" }))
        .resolve(
          LoadWithheldFile,
          PullRequestCodeTabMessage.SucceededLoadWithheld({
            commit: null,
            path: "big.ts",
            patch: deletion + creation,
          }),
        );
      assert.deepStrictEqual(
        s.model.files.map((file) => [file.changeType, file.patch]),
        [
          ["deleted", deletion],
          ["added", creation],
        ],
      );
      assert.isUndefined(s.model.withheldStatus?.["big.ts"]);
    }),
);
