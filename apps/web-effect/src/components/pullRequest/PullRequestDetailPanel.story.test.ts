import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Story from "effect/ui/testing/Story";
import * as Component from "effect/ui/Component";
import * as Effect from "effect/Effect";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";

import { hostedPullRequest } from "../../../testkit/fixtures/SourceControl.ts";
import { askOf, PullRequestDetailPanel } from "./PullRequestDetailPanel.ts";
import { explainPullRequestHandoff } from "./pullRequestHandoff.ts";
import { ReadPullRequestReviewDraft } from "./pullRequestReviewDrafts.ts";
import { RememberTimelineGroups, timelineKey } from "./pullRequestTimelineMemory.ts";
import { PullRequestWrite, WritePullRequest } from "./pullRequestWrites.ts";
import {
  PullRequestDetailPanelEvents,
  PullRequestDetailPanelMessage,
} from "./pullRequestDetailSchema.ts";

const reference = {
  environmentId: EnvironmentId.make("memory"),
  projectId: ProjectId.make("proj-1"),
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 142,
};

it("a panel opened on Guide reads the activity only once another tab opens, as apps/web", () => {
  const s = Story.start(PullRequestDetailPanel, { reference, theme: "dark", initialTab: "guide" });
  const readsActivity = () =>
    s.queryInfo.find((query) => query.name === "activity")?.args !== undefined;
  s.keepPending(ReadPullRequestReviewDraft)
    .keepPending("detail")
    .keepPending("stack")
    .keepPending("linked")
    .keepPending("guides")
    .keepPending("config")
    .keepPending("cached");
  assert.strictEqual(s.model.tab, "guide");
  assert.isFalse(readsActivity());
  s.send(PullRequestDetailPanelMessage.SelectedTab({ tab: "summary" })).emitted(
    PullRequestDetailPanelEvents.ChangedTab({ tab: "summary" }),
  );
  assert.isTrue(readsActivity());
  s.keepPending("activity");
  // Back on Guide, the read stays, as apps/web's mounted Summary keeps it.
  s.send(PullRequestDetailPanelMessage.SelectedTab({ tab: "guide" }));
  assert.isTrue(readsActivity());
});

it("an ask goes into the composer beside the panel, else into a new draft, as apps/web", () => {
  const detail = { projectId: ProjectId.make("proj-1") };
  const handoff = explainPullRequestHandoff({
    number: 142,
    title: "Fix the sidebar",
    url: "https://github.com/pingdotgg/t3code/pull/142",
    headBranch: "fix/sidebar",
    baseBranch: "main",
    state: "open",
    isDraft: false,
  });
  const props = { reference, theme: "dark" } as const;
  assert.deepStrictEqual(
    askOf({ ...props, besideComposer: true }, detail, handoff, true),
    PullRequestDetailPanelEvents.RequestedAddToComposer({ handoff }),
  );
  const draft = (keepGuide: boolean) =>
    PullRequestDetailPanelEvents.RequestedLaunchThread({
      project: { environmentId: reference.environmentId, projectId: detail.projectId },
      prompt: "Explain this pull request.",
      draft: {
        ...(keepGuide ? { pullRequest: reference } : {}),
        reviewComments: handoff.reviewComments,
      },
    });
  // Only a Guide ask keeps the pull request beside its draft.
  assert.deepStrictEqual(askOf(props, detail, handoff, false), draft(false));
  assert.deepStrictEqual(askOf(props, detail, handoff, true), draft(true));
});

it.effect(
  "the Timeline's open conversations stay open after a thread switch, as apps/web (#50688)",
  () =>
    Effect.gen(function* () {
      const switched = { ...reference, number: 50688 };
      const open = () =>
        Story.start(PullRequestDetailPanel, {
          reference: switched,
          theme: "dark",
          initialTab: "timeline",
        })
          .keepPending(ReadPullRequestReviewDraft)
          .keepPending("detail")
          .keepPending("stack")
          .keepPending("linked")
          .keepPending("guides")
          .keepPending("config")
          .keepPending("cached")
          .keepPending("activity");
      const first = open().send(
        PullRequestDetailPanelMessage.ToggledTimelineGroup({ key: "comments:1" }),
      );
      // The memory outlives the panel, so the saved state is kept as the app keeps it.
      const remember = RememberTimelineGroups.make({
        key: timelineKey(switched),
        open: ["comments:1"],
      });
      first.resolve(remember, Component.noop);
      yield* remember.effect;
      assert.deepStrictEqual(open().model.openTimelineGroups, ["comments:1"]);
    }),
);

it("a link into the pull request opens the tab its anchor names, as apps/web's revealUrl", () => {
  const url = "https://github.com/pingdotgg/t3code/pull/142";
  const commit = "a".repeat(40);
  const s = Story.start(PullRequestDetailPanel, {
    reference,
    theme: "dark",
    revealRequest: { seq: 1, url: `${url}#issuecomment-7` },
  })
    .keepPending(ReadPullRequestReviewDraft)
    .keepPending("detail")
    .keepPending("stack")
    .keepPending("linked")
    .keepPending("guides")
    .keepPending("config")
    .keepPending("cached")
    .keepPending("activity");
  assert.strictEqual(s.model.tab, "timeline");
  assert.deepStrictEqual(s.model.revealLink, {
    seq: 1,
    url: `${url}#issuecomment-7`,
    shown: false,
  });
  // The comment scrolled into view: its run stays open, and later renders leave the scroll be.
  s.send(PullRequestDetailPanelMessage.RevealedLink({ seq: 1, group: "g:7" }));
  assert.isTrue(s.model.revealLink?.shown);
  assert.include(s.model.openTimelineGroups, "g:7");
  s.keepPending(RememberTimelineGroups);

  s.send(
    PullRequestDetailPanelMessage.ReceivedRevealLink({
      seq: 2,
      url: `${url}/commits/${commit}#diff-${"b".repeat(64)}`,
    }),
  ).emitted(PullRequestDetailPanelEvents.ChangedTab({ tab: "code" }));
  assert.strictEqual(s.model.codeCommit, commit);

  s.send(
    PullRequestDetailPanelMessage.ReceivedRevealLink({ seq: 3, url: `${url}/checks` }),
  ).emitted(PullRequestDetailPanelEvents.ChangedTab({ tab: "summary" }));
  assert.strictEqual(s.model.tab, "summary");
  // The Checks section opens, and scrolls into view once it renders.
  assert.notInclude(s.model.collapsedSections, "checks");
  assert.isFalse(s.model.revealLink?.shown);

  // An artifacts link names a tab only; a pull request without one shows Summary instead.
  s.send(
    PullRequestDetailPanelMessage.ReceivedRevealLink({ seq: 4, url: `${url}/artifacts` }),
  ).emitted(PullRequestDetailPanelEvents.ChangedTab({ tab: "artifacts" }));
  assert.isTrue(s.model.revealLink?.shown);
});

it("a title save leaves the description and comment editors opened meanwhile open, as apps/web (#68068)", () => {
  const s = Story.start(PullRequestDetailPanel, { reference, theme: "dark", initialTab: "summary" })
    .keepPending(ReadPullRequestReviewDraft)
    .keepPending("detail")
    .keepPending("stack")
    .keepPending("linked")
    .keepPending("guides")
    .keepPending("config")
    .keepPending("cached")
    .keepPending("activity");
  s.send(PullRequestDetailPanelMessage.PressedEditTitle())
    .resolve(HtmlCommand.Focus, { found: true })
    .send(PullRequestDetailPanelMessage.UpdatedTitleDraft({ value: "Fix the sidebar" }))
    .send(PullRequestDetailPanelMessage.PressedSaveTitle())
    .resolve(HtmlCommand.Focus, { found: true });
  // While the title saves, the description and a comment open for editing.
  s.send(PullRequestDetailPanelMessage.PressedEditBody()).send(
    PullRequestDetailPanelMessage.PressedEditComment({ commentId: "c-1", body: "First" }),
  );
  s.resolve(
    WritePullRequest,
    PullRequestDetailPanelMessage.SucceededWritePullRequest({
      write: PullRequestWrite.Update({ title: "Fix the sidebar", body: null }),
    }),
  );
  assert.strictEqual(s.model.editingBody, "");
  assert.strictEqual(s.model.editingCommentId, "c-1");
  // Another comment's save leaves this one's editor open too.
  s.send(
    PullRequestDetailPanelMessage.SucceededWritePullRequest({
      write: PullRequestWrite.UpdateComment({ commentId: "c-2", kind: "issue-comment", body: "x" }),
    }),
  );
  assert.strictEqual(s.model.editingCommentId, "c-1");
});

it("a stack that turns ineligible or stale while its merge confirm is open keeps the merge unsent, as apps/web", () => {
  const { detail } = hostedPullRequest(142);
  const layer = (number: number, isDraft: boolean) => ({
    number,
    title: `Layer ${number}`,
    isDraft,
    headSha: `sha${number}`,
    headBranch: `layer-${number}`,
    state: "open" as const,
  });
  const stack = (draftBelow: boolean) => ({
    id: "stack-1",
    number: 7,
    url: "https://github.com/pingdotgg/t3code/stacks/7",
    base: "main",
    layers: [layer(138, draftBelow), layer(142, false)],
  });
  const s = Story.start(PullRequestDetailPanel, { reference, theme: "dark", initialTab: "summary" })
    .keepPending(ReadPullRequestReviewDraft)
    .keepPending("config")
    .keepPending("activity")
    .loaded("cached", null)
    .loaded("stack", stack(false))
    .loaded("linked", [])
    .loaded("guides", false)
    .loaded("detail", detail)
    // The read goes up to the list, as apps/web's does.
    .emitted(
      PullRequestDetailPanelEvents.Changed({
        state: "open",
        isDraft: false,
        title: detail.title,
        observed: {
          state: "open",
          mergeability: "mergeable",
          headBranch: "feat/effect-ui",
          baseBranch: "main",
          updatedAt: detail.updatedAt,
        },
        unreportedCheck: false,
      }),
    )
    .keepPending("baseRefs");
  s.send(PullRequestDetailPanelMessage.PressedStackAction({ action: "merge" }));
  assert.strictEqual(s.model.stackConfirm, "merge");
  // The layer below turned back into a draft while the dialog was open.
  s.loaded("stack", stack(true)).send(PullRequestDetailPanelMessage.ConfirmedStackAction());
  assert.strictEqual(s.model.stackConfirm, "merge");
  assert.isNull(s.model.pending);
  // An eligible stack whose read went back to waiting is stale, and refuses too.
  s.loaded("stack", stack(false), { waiting: true }).send(
    PullRequestDetailPanelMessage.ConfirmedStackAction(),
  );
  assert.strictEqual(s.model.stackConfirm, "merge");
  assert.isNull(s.model.pending);
});
