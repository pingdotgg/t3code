import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  compileResolvedKeybindingsConfig,
  isMacPlatform,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { CLEAN_MAIN_CHECKOUT, project, pullRequest, thread } from "../testkit/FakeServer.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import {
  actor,
  initialMemoryPullRequests,
  memoryReviewGuide,
} from "../testkit/fixtures/SourceControl.ts";
import {
  makePlayApp,
  type PlayHost,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";

const GITLAB = SourceControlProviderKind.make("gitlab");

/** The draft's checks as a run reports them: one failed, one waiting on a maintainer, one running. */
const draftChecks: PullRequestDetail["checks"] = [
  { name: "lint", status: "success", description: null, url: null },
  { name: "unit-tests", status: "failure", description: null, url: "https://ci.example/runs/1" },
  { name: "e2e", status: "pending", description: null, url: null },
  {
    name: "deploy",
    status: "action-required",
    description: null,
    url: "https://github.com/o/r/actions/runs/9",
  },
];
const hosted = () =>
  initialMemoryPullRequests().map((pr) =>
    pr.entry.number === 138 ? { ...pr, detail: { ...pr.detail, checks: draftChecks } } : pr,
  );

/** The pull requests page, over a host holding a two-layer stack: the bottom open, the top a draft. */
const pullRequestsApp = ({
  answers,
  ...options
}: {
  readonly approvalAdvisory?: boolean;
  readonly holdActivity?: boolean;
  readonly answers?: NonNullable<PlayHost["answers"]>;
} = {}) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/pull-requests",
      primary: {
        ...(answers === undefined ? {} : { answers }),
        shell: {
          threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
        },
        pullRequests: { hosted: hosted(), ...options },
        // Review guides are on, as Settings turns them on.
        serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, reviewGuidesEnabled: true } },
      },
    }),
    TestGlobalEvents.layer,
  );

const row = (number: number) => HtmlLocator.role("button", { name: new RegExp(`^#${number} `) });

it.effect(
  "a pull request's conversations take replies, resolve and collapse, and its review submits",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(HtmlLocator.role("heading", { name: "Authored" })).toExist();
      yield* play.expect(HtmlLocator.role("heading", { name: "Review requested" })).toExist();
      // Nothing opens until a row is picked.
      yield* play.expect(Locator.text("Looks super clean!", { exact: false })).toBeAbsent();
      yield* play.click(row(142));
      yield* play.expect(Locator.text("Looks super clean!", { exact: false })).toExist();
      yield* play
        .expect(Locator.text("Should this use the shared services layer?", { exact: false }))
        .toExist();
      // The Summary tab's checks line opens the checks, as apps/web.
      yield* play.click(HtmlLocator.role("button", { name: "Checks: All checks have passed" }));
      yield* play.expect(Locator.attr("data-check-status", "success")).toHaveCount(2);

      yield* play.click(HtmlLocator.role("button", { name: "Reply" }));
      yield* play.type(HtmlLocator.label("Reply to this conversation"), "Done, thanks");
      yield* play.click(HtmlLocator.role("button", { name: "Reply" }));
      yield* play.expect(Locator.text("Reply posted", { exact: false })).toExist();
      yield* play.expect(Locator.text("Done, thanks", { exact: false })).toExist();

      // Resolved, the conversation collapses to one line of its text, as apps/web.
      yield* play.click(HtmlLocator.role("button", { name: "Resolve" }));
      yield* play.expect(Locator.text("Conversation resolved", { exact: false })).toExist();
      yield* play.click(HtmlLocator.label("Filter comments"));
      yield* play.click(Locator.attr("aria-label", "Resolved or dismissed"));
      const preview = HtmlLocator.role("button", {
        name: "Should this use the shared services layer?",
      });
      yield* play.expect(preview).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Unresolve" })).toBeAbsent();
      yield* play.click(preview);
      yield* play.expect(HtmlLocator.role("button", { name: "Unresolve" })).toExist();

      // The composer is a popover; its content sits in a dialog the test host never opens.
      yield* play.click(HtmlLocator.role("button", { name: "Comment on pull request" }));
      yield* play.click(
        Locator.inside(
          Locator.attr("aria-label", "Composer mode"),
          Locator.text("Review", { exact: false }),
        ),
      );
      yield* play.change(Locator.attr("aria-label", "Review verdict"), "approve");
      yield* play.click(Locator.text("Submit review", { exact: false }));
      yield* play.expect(Locator.text("Review submitted", { exact: false })).toExist();

      // It is its stack's bottom layer, so the stack owns its merge, as in apps/web.
      yield* play.expect(HtmlLocator.role("button", { name: "Squash and merge" })).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Merge stack" }));
      yield* play.expect(Locator.text("Merge 1 pull request?", { exact: false })).toExist();
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-popup"),
          Locator.text("Merge stack", { exact: false }),
        ),
      );
      yield* play.expect(Locator.text("Stack merge request completed", { exact: false })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Code" }));
      yield* play.expect(Locator.text("apps/web-effect/src/routes.ts", { exact: false })).toExist();
      // apps/web's single column: the file tree opens from the toolbar, beside the diff.
      yield* play.click(HtmlLocator.role("button", { name: "Show file tree" }));
      yield* play.expect(HtmlLocator.label("Pull request #142 files")).toExist();

      // Filters live in radio submenus, as in apps/web.
      yield* play.click(HtmlLocator.role("button", { name: "Filters" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Draft" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "Drafts only" }));
      yield* play
        .expect(Locator.text("fix(server): retry flaky provider handshakes", { exact: false }))
        .toExist();
      yield* play.expect(row(142)).toBeAbsent();
    }).pipe(Effect.provide(pullRequestsApp())),
);

it.effect(
  "a review reply stays open and unsent on a held or modified key, and a bare Escape closes it on the pull request, as apps/web (#69013)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(row(142));
      yield* play.click(HtmlLocator.role("button", { name: "Reply" }));
      const reply = HtmlLocator.label("Reply to this conversation");
      yield* play.type(reply, "Draft");
      yield* play.focus(reply);
      const send = isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true };
      // Unclaimed, Shift+Escape would reach the page and leave the pull request.
      for (const [key, details] of [
        ["Escape", { repeat: true }],
        ["Escape", { shift: true }],
        ["Enter", { ...send, repeat: true }],
      ] as const) {
        yield* play.press(key, details);
        yield* play.expect(reply).toHaveValue("Draft");
      }
      yield* play.expect(Locator.text("Reply posted", { exact: false })).toBeAbsent();

      yield* play.press("Escape");
      yield* play.expect(reply).toBeAbsent();
      yield* play.expect(Locator.text("Looks super clean!", { exact: false })).toExist();
    }).pipe(Effect.provide(pullRequestsApp())),
);

it.effect(
  "Pull requests closes only on a plain Escape outside a dialog, as apps/web (#69362)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const onPullRequests = () => router.location().url.startsWith("/pull-requests");
      yield* play.click(row(142));
      yield* play.click(HtmlLocator.role("button", { name: "Merge stack" }));
      yield* play.expect(Locator.text("Merge 1 pull request?", { exact: false })).toExist();
      // The dialog's own Escape, even one it leaves unhandled, never reaches the page. The test
      // host never opens the dialog as a modal, so the press says so as the browser's would.
      yield* play.press("Escape", { modal: true });
      yield* play.expectIgnored();
      assert.isTrue(onPullRequests());
      yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
      yield* play.expect(Locator.text("Merge 1 pull request?", { exact: false })).toBeAbsent();

      // Shift and Alt are the page's own modes, so it hears those presses, only not as leaving.
      for (const details of [{ shift: true }, { alt: true }]) {
        yield* play.press("Escape", details);
        assert.isTrue(onPullRequests());
      }
      for (const details of [{ ctrl: true }, { meta: true }]) {
        yield* play.press("Escape", details);
        yield* play.expectIgnored();
        assert.isTrue(onPullRequests());
      }
      yield* play.press("Escape");
      assert.isFalse(onPullRequests());
    }).pipe(Effect.provide(pullRequestsApp())),
);

it.effect(
  "a pull request's comments react, edit and page in place; its guide tours to the review; it checks out into a new thread",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(row(142));
      yield* play.expect(Locator.text("Looks super clean!", { exact: false })).toExist();

      // theo's comment is the only top-level article with reactions.
      const reviewThread = Locator.attr("data-slot", "review-thread");
      yield* play.click(
        Locator.inside(
          Locator.and(Locator.tag("article"), Locator.not(reviewThread)),
          HtmlLocator.role("button", { name: "Add a reaction" }),
        ),
      );
      yield* play.click(HtmlLocator.role("button", { name: "heart" }));
      yield* play.expect(Locator.text("Reaction added", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "heart, 1" })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "1 more reply" }));
      yield* play
        .expect(Locator.text("It does, through AppServicesLive.", { exact: false }))
        .toExist();
      // A thread's comments edit and react in place, as apps/web's.
      const reply = Locator.attr("data-thread-comment", "rtc-older-1");
      yield* play.click(
        Locator.inside(reply, HtmlLocator.role("button", { name: "Edit comment" })),
      );
      // A blank comment can't be saved, as apps/web's editor says.
      const save = Locator.inside(reply, HtmlLocator.role("button", { name: "Save" }));
      yield* play.type(Locator.inside(reply, HtmlLocator.label("Edit comment")), "   ");
      yield* play.expect(save).toHaveAttribute("disabled");
      yield* play.type(
        Locator.inside(reply, HtmlLocator.label("Edit comment")),
        " Also in main.ts.",
      );
      yield* play.click(save);
      yield* play.expect(Locator.text("Comment saved", { exact: false })).toExist();

      // The guide is a tour whose last stop finishes the review, and resumes where it was.
      yield* play.click(HtmlLocator.role("button", { name: "Guide" }));
      yield* play.click(HtmlLocator.role("button", { name: "Write guide" }));
      yield* play
        .expect(Locator.text("Wire the shared services layer", { exact: false }))
        .toExist();
      yield* play.expect(Locator.text("0 of 1 read", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Finish review" }));
      yield* play.expect(Locator.text("1 of 1 read", { exact: false })).toExist();
      yield* play.expect(Locator.text("Submit review", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Summary" }));
      yield* play.expect(Locator.text("1 of 1 read", { exact: false })).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Guide" }));
      yield* play.expect(Locator.text("1 of 1 read", { exact: false })).toExist();

      // Checked out in its own worktree, it opens a new thread there.
      yield* play.click(HtmlLocator.role("button", { name: "Check out" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "In a separate worktree" }));
      yield* play
        .expect(HtmlLocator.role("button", { name: /^New thread, codething-mvp/ }))
        .toExist();
      const { primary } = yield* PlayServers;
      assert.deepStrictEqual(primary.commands.launches[0]?.workspaceStrategy, {
        type: "existing_worktree",
        worktreePath: "/workspace/codething-mvp/.t3/worktrees/pr-142",
        branch: "feat/effect-ui",
      });
    }).pipe(Effect.provide(pullRequestsApp())),
);

it.effect(
  "an opened pull request whose required check never reported stays running on its row across a refresh, as apps/web (#68893)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const status = Locator.inside(row(142), Locator.attr("data-pull-request-row-status"));
      // The host's rollup passes, which is all the list knows.
      yield* play.expect(status).toHaveText(/^Ready to merge/);
      yield* play.click(row(142));
      yield* play.expect(Locator.text("Looks super clean!", { exact: false })).toExist();
      yield* play.expect(status).toHaveText(/^Checks running/);
      yield* play.click(HtmlLocator.role("button", { name: "Refresh pull requests" }));
      yield* play.expect(status).toHaveText(/^Checks running/);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/pull-requests",
            primary: {
              pullRequests: {
                hosted: initialMemoryPullRequests().map((pr) =>
                  pr.entry.number === 142
                    ? {
                        ...pr,
                        detail: {
                          ...pr.detail,
                          checks: [
                            ...pr.detail.checks,
                            {
                              name: "lint",
                              status: "pending",
                              description: null,
                              url: null,
                              required: true,
                              unreported: true,
                            },
                          ],
                        },
                      }
                    : pr,
                ),
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "the list's rows open their checks (#53307), filter by query, author and labels, move by key, and a stack rebases from its popover",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const status = (number: number) =>
        Locator.inside(row(number), Locator.attr("data-pull-request-row-status"));
      yield* play.expect(status(142)).toHaveText(/^Ready to merge/);
      yield* play.expect(status(138)).toHaveText(/^Checks failing/);
      // A row's status words open its checks, read only once opened, leaving the row unpicked.
      yield* play.click(
        HtmlLocator.role("button", {
          name: /^Checks failing ?Checks: Some checks were not successful$/,
        }),
      );
      yield* play
        .expect(Locator.text("Some checks were not successful", { exact: false }))
        .toExist();
      // What needs attention and what runs come first; the passed ones wait behind Show all.
      yield* play
        .expect(Locator.attr("data-check-status", "failure"))
        .toHaveText(/^unit-testsFailedDetails$/);
      // A workflow run waiting on a maintainer says so.
      yield* play
        .expect(Locator.attr("data-check-status", "action-required"))
        .toHaveText(/^deployAwaiting approvalDetails$/);
      yield* play.expect(Locator.attr("data-check-status", "pending")).toHaveText(/^e2eRunning$/);
      yield* play.expect(Locator.attr("data-check-status", "success")).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Show all" }));
      yield* play.expect(Locator.attr("data-check-status", "success")).toHaveText(/^lintPassed$/);
      yield* play
        .expect(
          Locator.text("Retries the provider handshake twice before failing the session.", {
            exact: false,
          }),
        )
        .toBeAbsent();

      // The typed query filters the rows before the hosts answer.
      const search = HtmlLocator.label("Search pull requests");
      yield* play.type(search, "handshakes");
      yield* play.expect(row(138)).toExist();
      yield* play.expect(row(142)).toBeAbsent();
      yield* play.type(search, "");

      // The row's number opens its link menu, as apps/web.
      yield* play.click(row(142));
      yield* play.fire(
        Locator.inside(row(142), Locator.text("#142", { exact: false })),
        "contextmenu",
        {
          x: 10,
          y: 10,
        },
      );
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Open on GitHub" })).toExist();
      yield* play.click(HtmlLocator.role("menuitem", { name: "Copy link" }));
      yield* play.keydown(HtmlLocator.role("listbox", { name: "Pull requests" }), "j");
      yield* play.expect(Locator.text("pingdotgg/t3code#138", { exact: false })).toExist();

      // The draft top layer can't merge yet, and apps/web says why; the stack still rebases.
      yield* play.click(HtmlLocator.role("button", { name: "Stack 7, layer 2 of 2" }));
      yield* play
        .expect(
          Locator.text("Every layer being merged must be open and ready for review.", {
            exact: false,
          }),
        )
        .toExist();
      yield* play.click(Locator.text("Rebase stack", { exact: false }));
      yield* play.expect(Locator.text("Rebase 2 pull requests?", { exact: false })).toExist();
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-popup"),
          Locator.text("Rebase stack", { exact: false }),
        ),
      );
      yield* play.expect(Locator.text("Stack rebased", { exact: false })).toExist();
      // The popup is a top-layer dialog the test host never opens, so roles inside it are hidden.
      yield* play.click(HtmlLocator.role("button", { name: "Stack 7, layer 2 of 2" }));
      yield* play.click(Locator.attr("aria-label", "Open #142 from the stack"));
      yield* play.expect(Locator.text("pingdotgg/t3code#142", { exact: false })).toExist();

      // The author and label filters offer the loaded rows' values, and the host's labels.
      yield* play.click(HtmlLocator.role("button", { name: "Filters" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Labels" }));
      yield* play.expect(HtmlLocator.role("menuitemcheckbox", { name: "markdown" })).toExist();
      yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "bug" }));
      yield* play.expect(row(138)).toExist();
      yield* play.expect(row(142)).toBeAbsent();
      yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "bug" }));
      yield* play.expect(row(142)).toExist();
      yield* play.click(HtmlLocator.role("menuitem", { name: "Author" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "theo" }));
      yield* play.expect(row(138)).toExist();
      yield* play.expect(row(142)).toBeAbsent();
    }).pipe(Effect.provide(pullRequestsApp())),
);

const approveTwice = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.click(row(138));
  // A draft has no Approve until it is ready for review.
  yield* play.expect(HtmlLocator.role("button", { name: "Approve" })).toBeAbsent();
  yield* play.click(HtmlLocator.role("button", { name: "Ready for review" }));
  return play;
});

it.effect(
  "Summary shows placeholders, not Reviewers None and Comments (0), while activity loads (#59889)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(row(142));
      yield* play.expect(Locator.text("Comments (…)", { exact: false })).toExist();
      yield* play.expect(Locator.text("None", { exact: false })).toBeAbsent();
      yield* (yield* PlayServers).primary.pullRequests.releaseActivity;
      yield* play.expect(Locator.text("Comments (…)", { exact: false })).toBeAbsent();
      yield* play.expect(Locator.text("Comments (1)", { exact: false })).toExist();
    }).pipe(Effect.provide(pullRequestsApp({ holdActivity: true }))),
);

it.effect("a pull request approves from its header in two presses (#53235)", () =>
  Effect.gen(function* () {
    const play = yield* approveTwice;
    yield* play.click(HtmlLocator.role("button", { name: "Approve" }));
    yield* play.expect(Locator.text("Review submitted", { exact: false })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Confirm approve?" }));
    yield* play.expect(Locator.text("Review submitted", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("img", { name: "You approved" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Approve" })).toBeAbsent();
    // Without the host's review decision, the Timeline's counts add the current approvals.
    yield* play.click(HtmlLocator.role("button", { name: "Timeline" }));
    yield* play.expect(Locator.text("1 approval", { exact: false })).toExist();
  }).pipe(Effect.provide(pullRequestsApp())),
);

it.effect(
  "an approval the host no longer counts reads Previously approved, and its current approvers count without the full history (#36318)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(row(142));
      yield* play.expect(Locator.text("LGTM before the rebase", { exact: false })).toExist();
      yield* play.expect(Locator.text("Previously approved", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Timeline" }));
      yield* play.expect(Locator.text("Previously approved", { exact: false })).toExist();
      // Only bilal, whom the host lists as approving now; sasha's approval no longer counts.
      yield* play.expect(Locator.text("1 approval", { exact: false })).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/pull-requests",
            primary: {
              pullRequests: {
                hosted: hosted().map((pr) => {
                  if (pr.entry.number !== 142) return pr;
                  const { reviewDecision: _decision, ...detail } = pr.detail;
                  return {
                    ...pr,
                    detail,
                    activity: {
                      ...pr.activity,
                      comments: [
                        ...pr.activity.comments,
                        {
                          id: "r-sasha",
                          kind: "review",
                          author: actor("sasha"),
                          body: "LGTM before the rebase",
                          createdAt: "2026-11-26T00:20:00.000Z",
                          url: null,
                          path: null,
                          reviewState: "APPROVED",
                          approvalConfirmed: false,
                          canEdit: false,
                        },
                      ],
                      commentsTruncated: true,
                      currentApprovers: [actor("bilal")],
                    },
                  };
                }),
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "an approval without write access says it doesn't count toward required reviews (#54595)",
  () =>
    Effect.gen(function* () {
      const play = yield* approveTwice;
      yield* play
        .expect(HtmlLocator.role("button", { name: "Approve" }))
        .toHaveAttribute(
          "aria-description",
          "Without write access, your approval is visible but doesn't count toward required reviews.",
        );
      yield* play.click(HtmlLocator.role("button", { name: "Approve" }));
      yield* play.click(HtmlLocator.role("button", { name: "Confirm approve?" }));
      yield* play.expect(HtmlLocator.role("img", { name: "You approved" })).toExist();
    }).pipe(Effect.provide(pullRequestsApp({ approvalAdvisory: true }))),
);

it.effect(
  "an unsent comment survives leaving the pull request, and completes @ users and # pull requests from the host",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const comment = HtmlLocator.label("Pull request comment");
      yield* play.click(row(142));
      yield* play.click(HtmlLocator.role("button", { name: "Comment on pull request" }));
      yield* play.type(comment, "Half a thought");
      yield* play.click(row(138));
      yield* play.click(row(142));
      yield* play.click(HtmlLocator.role("button", { name: "Comment on pull request" }));
      yield* play.expect(comment).toHaveValue("Half a thought");

      const typed = (value: string, at = value.length) =>
        play.fire(comment, "input", {
          value,
          selectionStart: at,
          selectionEnd: at,
          composing: false,
          inputType: "insertText",
        });
      yield* typed("Thanks @th");
      yield* TestClock.adjust("200 millis");
      yield* play.expect(HtmlLocator.role("option", { name: /theo/ })).toExist();
      yield* play.keydown(comment, "Enter");
      yield* play.expect(comment).toHaveValue("Thanks @theo ");

      yield* typed("Thanks @theo, see #13");
      yield* TestClock.adjust("200 millis");
      yield* play.click(HtmlLocator.role("option", { name: /#138/ }));
      yield* play.expect(comment).toHaveValue("Thanks @theo, see #138 ");

      // A mention completes inside parentheses, and the list stays closed after it.
      const inParens = "Thanks @theo, see #138 (@th)";
      yield* typed(inParens, inParens.length - 1);
      yield* TestClock.adjust("200 millis");
      yield* play.keydown(comment, "Enter");
      yield* play.expect(comment).toHaveValue("Thanks @theo, see #138 (@theo)");
      yield* TestClock.adjust("200 millis");
      yield* play.expect(HtmlLocator.role("option", { name: /theo/ })).toBeAbsent();

      // Escape closes the list for the token being typed, without leaving the box.
      yield* typed("Thanks @theo, see #138 and @");
      yield* TestClock.adjust("200 millis");
      yield* play.expect(HtmlLocator.role("option", { name: /julius/ })).toExist();
      yield* play.keydown(comment, "Escape");
      yield* play.expect(HtmlLocator.role("option", { name: /julius/ })).toBeAbsent();
      yield* play.expect(comment).toExist();
    }).pipe(Effect.provide(pullRequestsApp())),
);

const buildBox = EnvironmentId.make("build-box");
/** This machine and the build box, each holding the same repository's stack. */
const twoMachines = (transport?: PlayHost["transport"]) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/pull-requests",
      primary: {
        shell: {
          threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
        },
        pullRequests: { hosted: hosted() },
      },
      saved: [
        {
          environmentId: buildBox,
          label: "Build box",
          pullRequests: { hosted: hosted() },
          ...(transport === undefined ? {} : { transport }),
        },
      ],
    }),
    TestGlobalEvents.layer,
  );

it.effect("a pull request's action goes to the machine that listed it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const servers = yield* PlayServers;
    yield* play.click(HtmlLocator.role("button", { name: "Filters" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Server" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Build box" }));
    yield* play.click(row(142));
    yield* play.click(HtmlLocator.role("button", { name: "More pull request actions" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Close/ }));
    // Closing asks once more, as apps/web's.
    yield* play.click(HtmlLocator.role("menuitem", { name: "Confirm close?" }));
    assert.strictEqual(servers.get(buildBox).pullRequests.hosted.get(142)?.entry.state, "closed");
    assert.strictEqual(servers.primary.pullRequests.hosted.get(142)?.entry.state, "open");
  }).pipe(Effect.provide(twoMachines())),
);

/** The build box's own repository and its one pull request, which this machine does not have. */
const infra = {
  canonicalKey: "github.com/pingdotgg/infra",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/pingdotgg/infra.git",
  },
  displayName: "infra",
};
const infraPullRequest = (() => {
  const [bottom] = hosted();
  const entry = {
    ...bottom!.entry,
    projectId: ProjectId.make("proj-box"),
    projectTitle: "infra",
    repository: "pingdotgg/infra",
    number: 7,
    title: "chore(infra): pin the runner image",
    url: "https://github.com/pingdotgg/infra/pull/7",
  };
  const { stack: _stack, ...unstacked } = entry;
  return { ...bottom!, entry: unstacked };
})();
const boxApp = (transport?: PlayHost["transport"]) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/local/thread-1",
      primary: {
        shell: {
          threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
        },
        pullRequests: { hosted: hosted() },
      },
      saved: [
        {
          environmentId: buildBox,
          label: "Build box",
          shell: {
            projects: [
              project({
                id: "proj-box",
                title: "infra",
                workspaceRoot: "/srv/infra",
                repositoryIdentity: infra,
              }),
            ],
            threads: [thread({ id: "box-1", projectId: "proj-box", title: "Tune the runners" })],
          },
          pullRequests: { hosted: [infraPullRequest] },
          ...(transport === undefined ? {} : { transport }),
        },
      ],
    }),
    TestGlobalEvents.layer,
  );

it.effect(
  "a machine whose list stops answering keeps its last pull requests under its failure",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      // Both machines are connected before the list opens.
      yield* play.expect(HtmlLocator.role("button", { name: /^Tune the runners/ })).toExist();
      yield* (yield* Router.Router).push(AppRoute.PullRequests());
      yield* play.expect(row(142)).toExist();
      yield* play.expect(row(7)).toExist();
      (yield* PlayServers).get(buildBox).pullRequests.failLists();
      yield* play.click(HtmlLocator.role("button", { name: "Refresh pull requests" }));
      yield* play
        .expect(Locator.text("Showing the last pull requests loaded", { exact: false }))
        .toExist();
      yield* play.expect(row(7)).toExist();
      yield* play.expect(row(142)).toExist();
    }).pipe(Effect.provide(boxApp())),
);

it.effect("a machine that connects after the list opened is listed without Refresh", () => {
  const connected = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* (yield* Router.Router).push(AppRoute.PullRequests());
    yield* play.expect(row(142)).toExist();
    yield* play.expect(row(7)).toBeAbsent();
    yield* Deferred.succeed(connected, undefined);
    yield* play.expect(row(7)).toExist();
    yield* play.expect(row(142)).toExist();
  }).pipe(Effect.provide(boxApp((host) => host.setDeferInitialConfig(connected))));
});

it.effect(
  "a pull request based on a branch other than the checkout's default marks its base stacked, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const tooltip = Locator.attr("data-slot", "tooltip-popup");
      const stackedIcon = HtmlLocator.role("img", { name: "Stacked pull request" });
      const base = (branch: string) =>
        HtmlLocator.role("button", { name: new RegExp(`^(Stacked pull request )?${branch}$`) });

      // The bottom layer targets main, the checkout's default branch.
      yield* play.click(row(142));
      yield* play.fire(base("main"), "focus", { focusVisible: true });
      yield* play.expect(tooltip).toHaveText("main");
      yield* play.expect(stackedIcon).toBeAbsent();

      // The top layer is based on the bottom layer's branch.
      yield* play.click(row(138));
      yield* play.expect(stackedIcon).toExist();
      yield* play.fire(base("feat/effect-ui"), "focus", { focusVisible: true });
      yield* play.expect(tooltip).toHaveText("Stacked on feat/effect-ui");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/pull-requests",
            primary: {
              pullRequests: {
                hosted: initialMemoryPullRequests().map((pr) =>
                  pr.entry.number === 138
                    ? {
                        ...pr,
                        entry: { ...pr.entry, baseBranch: "feat/effect-ui" },
                        detail: { ...pr.detail, baseBranch: "feat/effect-ui" },
                      }
                    : pr,
                ),
              },
              sourceControl: { vcs: CLEAN_MAIN_CHECKOUT },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a shortcut limited to an open right panel works on the Pull requests page, as apps/web (#64976)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      // With no pull request open there is no panel, so the key does nothing.
      yield* play.press("y", { meta: true, alt: true });
      yield* play.expectIgnored();
      yield* play.expect(Locator.attr("data-sidebar-state", "expanded")).toExist();
      yield* play.click(row(142));
      yield* play.expect(Locator.text("Looks super clean!", { exact: false })).toExist();
      yield* play.press("y", { meta: true, alt: true });
      yield* play.expect(Locator.attr("data-sidebar-state", "collapsed")).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/pull-requests",
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              pullRequests: { hosted: hosted() },
              serverConfig: {
                keybindings: [
                  ...DEFAULT_RESOLVED_KEYBINDINGS,
                  ...compileResolvedKeybindingsConfig([
                    { key: "mod+alt+y", command: "sidebar.toggle", when: "rightPanelOpen" },
                  ]),
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a list a host could not answer says so rather than that there are no pull requests, as apps/web (#64857)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Could not load pull requests")).toExist();
      yield* play
        .expect(Locator.text("codething-mvp: o/r could not be reached.", { exact: false }))
        .toExist();
      yield* play.expect(Locator.text("No pull requests")).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/pull-requests",
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              pullRequests: {
                hosted: [],
                listErrors: [
                  {
                    projectId: ProjectId.make("proj-1"),
                    projectTitle: "codething-mvp",
                    message: "o/r could not be reached.",
                  },
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a search a host refused says it could not finish rather than that nothing matches, as apps/web (#64080)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Could not finish searching for “zzz-none”")).toExist();
      yield* play
        .expect(
          Locator.text(
            "codething-mvp: o/r could not be read due to a rate limit. Try again later. 1 more project could not be searched.",
          ),
        )
        .toExist();
      yield* play.expect(Locator.text("Nothing matches “zzz-none”", { exact: false })).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/pull-requests?q=zzz-none",
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              pullRequests: {
                hosted: hosted(),
                searchErrors: [
                  {
                    projectId: ProjectId.make("proj-1"),
                    projectTitle: "codething-mvp",
                    message: "o/r could not be read due to a rate limit. Try again later.",
                  },
                  {
                    projectId: ProjectId.make("proj-2"),
                    projectTitle: "docs",
                    message: "o/docs could not be read.",
                  },
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a search with no match on the first page loads the next page, where the match shows, as apps/web (#64272)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Nothing matches “zebra”")).toExist();
      yield* play
        .expect(
          Locator.text(
            "Nothing loaded so far matches it. Load more pull requests to search older ones, or try fewer words.",
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Load more pull requests" }));
      yield* play.expect(row(97)).toExist();
      yield* play.expect(Locator.text("Nothing matches “zebra”")).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/pull-requests?q=zebra",
            primary: {
              // The first page holds the two hosted pull requests; the match is older.
              pullRequests: {
                hosted: hosted(),
                entries: [pullRequest({ number: 97, title: "Zebra-striped table rows" })],
                pageSize: 2,
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect("the comment order is remembered across pull requests, in apps/web's key (#62633)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(row(142));
    yield* play.click(HtmlLocator.role("button", { name: "Show oldest comments first" }));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Show newest comments first" }))
      .toExist();
    const { local } = yield* storedLocally;
    assert.strictEqual(local?.["t3code:pull-request-comment-order:v1"], '"oldest"');
    // Another pull request opens in the same order.
    yield* play.click(row(138));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Show newest comments first" }))
      .toExist();
  }).pipe(Effect.provide(pullRequestsApp())),
);

it.effect(
  "a guide that could not be written links to its model's setting on the PR's machine (#63777)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(row(142));
      yield* play.click(HtmlLocator.role("button", { name: "Guide" }));
      yield* play
        .expect(HtmlLocator.role("link", { name: "Settings → Source control & issues" }))
        .toHaveAttribute(
          "href",
          `/settings/source-control?machine=${encodeURIComponent(PRIMARY_ENVIRONMENT_ID)}#review-guides`,
        );
    }).pipe(
      Effect.provide(
        pullRequestsApp({
          answers: {
            [WS_METHODS.pullRequestsReviewGuide]: () =>
              Effect.succeed({
                guide: null,
                run: {
                  _tag: "Failed" as const,
                  headSha: "deadbeef142",
                  failedAt: "2026-01-01T00:00:00.000Z",
                  detail: "The model is unavailable.",
                },
                currentHeadSha: "deadbeef142",
              }),
          },
        }),
      ),
    ),
);

it.effect("a conversation's file location opens that file in the Code tab, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const path = "apps/web-effect/src/main.ts";
    yield* play.click(row(142));
    yield* play.click(HtmlLocator.role("button", { name: "Code" }));
    yield* play.click(HtmlLocator.role("button", { name: "Show file tree" }));
    const treeRow = Locator.and(Locator.attr("role", "treeitem"), Locator.attr("title", path));
    yield* play.expect(treeRow).toExist();
    const current = Locator.and(treeRow, Locator.attr("aria-current", "true"));
    yield* play.expect(current).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Summary" }));
    yield* play.click(HtmlLocator.role("button", { name: `Open ${path}:2 in Code` }));
    yield* play.expect(current).toExist();
  }).pipe(Effect.provide(pullRequestsApp())),
);

it.effect("the guide's Open in Code reveals the file it names, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const path = "apps/web-effect/src/main.ts";
    yield* play.click(row(142));
    yield* play.click(HtmlLocator.role("button", { name: "Code" }));
    yield* play.click(HtmlLocator.role("button", { name: "Show file tree" }));
    const current = Locator.and(
      Locator.attr("role", "treeitem"),
      Locator.attr("title", path),
      Locator.attr("aria-current", "true"),
    );
    yield* play.expect(current).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Guide" }));
    yield* play.click(HtmlLocator.role("button", { name: "Open in Code" }));
    yield* play.expect(current).toExist();
  }).pipe(
    Effect.provide(
      pullRequestsApp({
        answers: {
          // An excerpt past the loaded diff, which the guide can only send to the Code tab.
          [WS_METHODS.pullRequestsReviewGuide]: () => {
            const guide = memoryReviewGuide("deadbeef142", "2026-01-01T00:00:00.000Z");
            const [stop] = guide.stops;
            return Effect.succeed({
              guide: {
                ...guide,
                stops: stop
                  ? [
                      {
                        ...stop,
                        excerpts: stop.excerpts.map((e) => ({ ...e, start: 40, end: 41 })),
                      },
                    ]
                  : [],
              },
              run: null,
              currentHeadSha: "deadbeef142",
            });
          },
        },
      }),
    ),
  ),
);

it.effect(
  "a pull request that won't load still opens on its host, at a Bitbucket Data Center's port and path, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Could not load pull requests")).toExist();
      yield* play
        .expect(
          Locator.attr(
            "href",
            "https://git.acme.test:8443/bitbucket/projects/WEB/repos/shop/pull-requests/7",
          ),
        )
        .toHaveText("Open on Bitbucket Data Center");
      // The host holds no #7, so its every read fails.
      const { primary } = yield* PlayServers;
      assert.isTrue(
        primary.misses
          .splice(0)
          .every((miss) => miss.endsWith("pull request #7, which the host does not hold")),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: `/pull-requests?repository=web%2Fshop&number=7&selectedEnvironmentId=${PRIMARY_ENVIRONMENT_ID}&selectedProjectId=proj-1&selectedHost=git.acme.test`,
            primary: {
              shell: {
                projects: [
                  project({
                    id: "proj-1",
                    repositoryIdentity: {
                      canonicalKey: "git.acme.test/web/shop",
                      provider: "bitbucket-data-center",
                      displayName: "WEB/shop",
                      webUrl: "https://git.acme.test:8443/bitbucket/projects/WEB/repos/shop",
                      locator: {
                        source: "git-remote",
                        remoteName: "origin",
                        remoteUrl: "ssh://git@ssh.acme.test:7999/web/shop.git",
                      },
                    },
                  }),
                ],
              },
              pullRequests: { hosted: [] },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a pull request linked without its host opens on the provider's public host, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Looks super clean!", { exact: false })).toExist();
      yield* play.expect(Locator.text("Could not load pull requests")).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: `/pull-requests?repository=pingdotgg%2Ft3code&number=142&selectedEnvironmentId=${PRIMARY_ENVIRONMENT_ID}&selectedProjectId=proj-1`,
            primary: { pullRequests: { hosted: hosted() } },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect("copies a GitLab merge request's number as !142, as apps/web (#63955)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const copied: Array<string> = [];
    vi.stubGlobal("navigator", {
      ...globalThis.navigator,
      clipboard: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    yield* play.click(HtmlLocator.role("button", { name: "More merge request actions" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Copy MR number" }));
    assert.deepStrictEqual(copied, ["!142"]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: `/pull-requests?repository=pingdotgg%2Ft3code&number=142&selectedEnvironmentId=${PRIMARY_ENVIRONMENT_ID}&selectedProjectId=proj-1`,
          primary: {
            pullRequests: {
              hosted: hosted().map((pr) => ({
                ...pr,
                entry: { ...pr.entry, provider: GITLAB },
                detail: { ...pr.detail, provider: GITLAB },
              })),
            },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);
