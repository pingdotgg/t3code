import { HtmlLocator, HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { Router } from "effect/ui";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EMPTY_SHELL_STATE, EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { OrchestrationV2ShellSnapshot } from "@t3tools/contracts";

import { IssuesView } from "./components/IssuesView.ts";
import { ListIssues } from "./components/issue/issueList.ts";
import {
  ListPullRequestPartitions,
  ListPullRequests,
  RestoredPullRequestList,
} from "./components/pullRequest/pullRequestListQueries.ts";
import { PullRequestsView } from "./components/PullRequestsView.ts";
import * as EnvironmentServices from "./services/EnvironmentServices.ts";
import * as SourceControlApi from "./services/SourceControlApi.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import * as SourceControlApiFixtures from "./services/SourceControlApi.test-fixtures.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { underI18n } from "./i18n/I18n.test-fixtures.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";

// Without a route the views keep their search locally, so the Router is never asked.
// App provides the list queries app-wide, so a slow read outlives the page.
const listQueries = Layer.mergeAll(
  ListPullRequests.layer,
  ListPullRequestPartitions.layer,
  RestoredPullRequestList.layer,
  ListIssues.layer,
).pipe(Layer.provideMerge(SourceControlApiFixtures.layerMemory));

// Records where each focus command lands, by the element's accessible name.

const testLayer = LayersFixtures.makeTestWith(
  {},
  Layer.mergeAll(
    listQueries,
    ImageLightbox.layer,
    Router.PatchSearch.toLayer(() => Effect.succeed("stale" as const)),
  ),
);

it.effect("pull requests: groups, filters, reviews, replies and merges", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });

    yield* play.expect(HtmlLocator.role("heading", { name: "Authored" })).toExist();
    yield* play.expect(HtmlLocator.role("heading", { name: "Review requested" })).toExist();

    // Nothing opens until a row is picked.
    yield* play.expect(Locator.text("Looks super clean!")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    yield* play.expect(Locator.text("Looks super clean!")).toExist();
    yield* play.expect(Locator.text("Should this use the shared services layer?")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Reply" }));
    yield* play.type(HtmlLocator.label("Reply to this conversation"), "Done, thanks");
    yield* play.click(HtmlLocator.role("button", { name: "Reply" }));
    yield* play.expect(Locator.text("Reply posted")).toExist();
    yield* play.expect(Locator.text("Done, thanks")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Resolve" }));
    yield* play.expect(Locator.text("Conversation resolved")).toExist();

    // The composer is a popover; its content sits in a dialog the test host never opens.
    yield* play.click(HtmlLocator.role("button", { name: "Comment on pull request" }));
    yield* play.click(
      Locator.inside(Locator.attr("aria-label", "Composer mode"), Locator.text("Review")),
    );
    yield* play.change(Locator.attr("aria-label", "Review verdict"), "approve");
    yield* play.click(Locator.text("Submit review"));
    yield* play.expect(Locator.text("Review submitted")).toExist();

    // The first row is a stack's bottom layer, so the stack owns its merge, as in apps/web.
    yield* play.expect(HtmlLocator.role("button", { name: "Squash and merge" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Merge stack" }));
    yield* play.expect(Locator.text("Merge 1 pull request?")).toExist();
    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "dialog-popup"), Locator.text("Merge stack")),
    );
    yield* play.expect(Locator.text("Stack merge request completed")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Code" }));
    yield* play.expect(Locator.text("apps/web-effect/src/routes.ts")).toExist();
    // apps/web's single column: the file tree opens from the toolbar, beside the diff.
    yield* play.click(HtmlLocator.role("button", { name: "Show file tree" }));
    yield* play.expect(HtmlLocator.label("Pull request #142 files")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Toggle right panel" }));
    yield* play.expect(HtmlLocator.label("Pull request #142 files")).toBeAbsent();

    // Filters live in radio submenus, as in apps/web.
    yield* play.click(HtmlLocator.role("button", { name: "Filters" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Draft" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Drafts only" }));
    yield* play.expect(Locator.text("fix(server): retry flaky provider handshakes")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: a stacked row's Merge quick action stays hoverable for its tooltip", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.expect(HtmlLocator.role("heading", { name: "Authored" })).toExist();

    yield* play.press("Shift", { shift: true, editable: false });
    const merge = HtmlLocator.role("button", { name: "Merge #142" });
    yield* play.expect(merge).toHaveAttributes({
      "aria-disabled": "true",
      "aria-description": "Open this pull request to merge its stack",
      disabled: false,
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: a missed Shift release hides the immediate quick actions", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.expect(HtmlLocator.role("heading", { name: "Authored" })).toExist();

    yield* play.press("Shift", { shift: true, editable: false });
    const close = HtmlLocator.role("button", { name: "Close #142" });
    yield* play.expect(close).toExist();
    yield* play.fire(HtmlLocator.role("heading", { name: "Authored" }), "pointermove", {
      button: 0,
      x: 10,
      y: 10,
      pointerId: 1,
      pointerType: "mouse",
      shift: false,
      ctrl: false,
      alt: false,
      meta: false,
    });
    yield* play.expect(close).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: reactions, replies, guide, checkout, keyboard and stacks", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    yield* play.expect(Locator.text("Looks super clean!")).toExist();

    // theo's comment is the only top-level article with reactions.
    const thread = Locator.attr("data-slot", "review-thread");
    yield* play.click(
      Locator.inside(
        Locator.and(Locator.tag("article"), Locator.not(thread)),
        HtmlLocator.role("button", { name: "Add a reaction" }),
      ),
    );
    yield* play.click(HtmlLocator.role("button", { name: "heart" }));
    yield* play.expect(Locator.text("Reaction added")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "heart, 1" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "1 more reply" }));
    yield* play.expect(Locator.text("It does, through AppServicesLive.")).toExist();

    // A thread's comments edit and react in place, as apps/web's.
    const reply = Locator.attr("data-thread-comment", "rtc-older-1");
    yield* play.click(Locator.inside(reply, HtmlLocator.role("button", { name: "Edit comment" })));
    yield* play.type(Locator.inside(reply, HtmlLocator.label("Edit comment")), " Also in main.ts.");
    yield* play.click(Locator.inside(reply, HtmlLocator.role("button", { name: "Save" })));
    yield* play.expect(Locator.text("Comment saved")).toExist();
    const root = Locator.attr("data-thread-comment", "rtc-1");
    yield* play.click(Locator.inside(root, HtmlLocator.role("button", { name: "Add a reaction" })));
    yield* play.click(HtmlLocator.role("button", { name: "rocket" }));
    yield* play.expect(Locator.text("Reaction added")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Check out" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "In a separate worktree" }));
    yield* play.expect(Locator.text("Checked out")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Guide" }));
    yield* play.click(HtmlLocator.role("button", { name: "Write guide" }));
    yield* play.expect(Locator.text("Wire the shared services layer")).toExist();

    // As apps/web, the link menu opens from the row's number.
    yield* play.fire(
      Locator.inside(HtmlLocator.role("button", { name: /^#142 / }), Locator.text("#142")),
      "contextmenu",
      { x: 10, y: 10 },
    );
    yield* play.expect(HtmlLocator.role("menuitem", { name: "Open on GitHub" })).toExist();
    yield* play.expect(HtmlLocator.role("menuitem", { name: "Copy link" })).toExist();
    yield* play.click(HtmlLocator.role("menuitem", { name: "Copy link" }));

    yield* play.keydown(HtmlLocator.role("listbox", { name: "Pull requests" }), "j");
    yield* play.expect(Locator.text("pingdotgg/t3code#138")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Stack 7, layer 2 of 2" }));
    yield* play.expect(Locator.text("Stack #7")).toExist();
    // The popup is a top-layer dialog the test host never opens, so roles inside it are hidden.
    yield* play.click(Locator.attr("aria-label", "Open #142 from the stack"));
    yield* play.expect(Locator.text("pingdotgg/t3code#142")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "pull requests: a resolved conversation collapses to one line of its text, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
      yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
      yield* play.click(HtmlLocator.role("button", { name: "Resolve" }));
      yield* play.expect(Locator.text("Conversation resolved")).toExist();
      yield* play.click(HtmlLocator.label("Filter comments"));
      yield* play.click(Locator.attr("aria-label", "Resolved or dismissed"));

      const preview = HtmlLocator.role("button", {
        name: "Should this use the shared services layer?",
      });
      yield* play.expect(preview).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Unresolve" })).toBeAbsent();
      yield* play.click(preview);
      yield* play.expect(HtmlLocator.role("button", { name: "Unresolve" })).toExist();
      // apps/web: opening from the preview puts focus on the status button that closes it.
      const host = yield* TestHtmlHost.TestHtmlHost;
      const active = host.activeElement();
      assert.strictEqual(active?.attrs["aria-expanded"], "true");
      assert.strictEqual(active === undefined ? "" : Locator.textOf(active), "Resolved");
      yield* play.click(HtmlLocator.role("button", { name: "Resolved" }));
      yield* play.expect(preview).toExist();
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "pull requests: a row's status words open its checks, read only once opened, as apps/web (#53307)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
      const status = (number: number) =>
        Locator.inside(
          HtmlLocator.role("button", { name: new RegExp(`^#${number} `) }),
          Locator.attr("data-pull-request-row-status"),
        );
      yield* play.expect(status(142)).toHaveText(/^Ready to merge/);
      yield* play.expect(status(138)).toHaveText(/^Checks failing/);
      yield* play.expect(Locator.text("1 of 1 failing")).toBeAbsent();

      yield* play.click(
        HtmlLocator.role("button", {
          name: /^Checks failing ?Checks: Some checks were not successful$/,
        }),
      );
      yield* play.expect(Locator.text("Some checks were not successful")).toExist();
      yield* play.expect(Locator.text("1 of 1 failing")).toBeAbsent();
      yield* play
        .expect(Locator.attr("data-check-status", "failure"))
        .toHaveText(/^unit-testsFailed$/);
      // Opening a row's checks leaves the row unpicked.
      yield* play
        .expect(Locator.text("Retries the provider handshake twice before failing the session."))
        .toBeAbsent();
    }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: the Summary tab's checks line opens the checks, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    yield* play.expect(Locator.text("Looks super clean!")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Checks: All checks have passed" }));
    yield* play.expect(Locator.attr("data-check-status", "success")).toHaveCount(2);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: approve from the header in two presses, as apps/web (#53235)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.click(Locator.text("fix(server): retry flaky provider handshakes"));
    // A draft has no Approve until it is ready for review.
    yield* play.expect(HtmlLocator.role("button", { name: "Approve" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Ready for review" }));
    yield* play.click(HtmlLocator.role("button", { name: "Approve" }));
    yield* play.expect(Locator.text("Review submitted")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Confirm approve?" }));
    yield* play.expect(Locator.text("Review submitted")).toExist();
    yield* play.expect(HtmlLocator.role("img", { name: "You approved" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Approve" })).toBeAbsent();
    // Without the host's review decision, the Timeline's counts add the current approvals.
    yield* play.click(HtmlLocator.role("button", { name: "Timeline" }));
    yield* play.expect(Locator.text("1 approval")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: the typed query filters the rows before the hosts answer", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toExist();
    yield* play.type(HtmlLocator.label("Search pull requests"), "handshakes");
    yield* play.expect(Locator.text("fix(server): retry flaky provider handshakes")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: a reply follows the direction of its prose", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    yield* play.click(HtmlLocator.role("button", { name: "Reply" }));
    const reply = HtmlLocator.label("Reply to this conversation");
    yield* play.type(reply, "Review בבקשה בדוק את התיקון לפני המיזוג.");
    yield* play.expect(reply).toHaveAttribute("dir", "rtl");
    yield* play.type(reply, "Review the example `בבקשה בדוק את התיקון לפני המיזוג`.");
    yield* play.expect(reply).toHaveAttribute("dir", "ltr");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("issues: the label filter picks several of the tracker's labels, found by search", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(IssuesView), { theme: "dark" });
    yield* play.expect(HtmlLocator.role("button", { name: /^#98 / })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Filters" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Labels" }));
    // The tracker's labels, not only those the loaded issues carry.
    yield* play.type(HtmlLocator.label("Search labels"), "ui");
    yield* play.expect(HtmlLocator.role("menuitemcheckbox", { name: "bug" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "effect-ui" }));
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "ui" }));
    yield* play
      .expect(HtmlLocator.role("menuitemcheckbox", { name: "effect-ui", checked: true }))
      .toExist();
    yield* play
      .expect(HtmlLocator.role("menuitemcheckbox", { name: "ui", checked: true }))
      .toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("issues: detail activity, state changes, labels and comments", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(IssuesView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));

    yield* play.expect(Locator.text("Wired up with `pierre-dark` and `pierre-light`!")).toExist();
    yield* play.expect(Locator.text("added the markdown label")).toExist();
    yield* play.expect(Locator.text("Closes this issue")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Issue state, Open" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Closed" }));
    yield* play.expect(Locator.text("Moved to Closed")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Change labels" }));
    // Modal, as apps/web's: the panel behind holds still while the picker is open.
    yield* play.expect(Locator.attr("aria-modal", "true")).toExist();
    // The picker is a popover, so its rows are hidden from role queries in the test host.
    yield* play.click(Locator.text("bug"));
    yield* play.expect(Locator.text("Labels updated")).toExist();

    yield* play.type(HtmlLocator.label("Add a comment"), "On it");
    yield* play.click(HtmlLocator.role("button", { name: "Comment" }));
    yield* play.expect(Locator.text("Comment posted")).toExist();
    yield* play.expect(Locator.text("On it")).toExist();

    yield* play.click(
      Locator.inside(
        Locator.attr("aria-label", "Description"),
        HtmlLocator.role("button", { name: "Add a reaction" }),
      ),
    );
    yield* play.click(HtmlLocator.role("button", { name: "rocket" }));
    yield* play.expect(Locator.text("Reaction added")).toExist();

    // apps/web links the issue to a thread picked from the environment's threads.
    yield* play.click(HtmlLocator.role("button", { name: "Link to thread" }));
    yield* play.click(Locator.text("Try Effect UI"));
    yield* play.expect(HtmlLocator.placeholder("Search threads or projects...")).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Toggle right panel" }));
    yield* play.expect(Locator.text("Moved to Closed")).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("issues and pull requests: label pickers find labels typed without their accents", () =>
  Effect.gen(function* () {
    const issues = yield* HtmlPlay.make(underI18n(IssuesView), { theme: "dark" });
    yield* issues.click(HtmlLocator.role("button", { name: /^#98 / }));
    yield* issues.click(HtmlLocator.role("button", { name: "Change labels" }));
    yield* issues.type(HtmlLocator.label("Search labels"), "documentacion");
    yield* issues.expect(Locator.text("documentación")).toExist();

    const pullRequests = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* pullRequests.click(HtmlLocator.role("button", { name: /^#142 / }));
    yield* pullRequests.click(HtmlLocator.role("button", { name: "Change labels" }));
    yield* pullRequests.type(HtmlLocator.label("Search labels"), "documentacion");
    yield* pullRequests.expect(Locator.text("documentación")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("issues: the comment box follows the direction of its prose, as apps/web (#52548)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(IssuesView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));
    const box = HtmlLocator.label("Add a comment");
    yield* play.type(box, "בבקשה בדוק את התיקון לפני המיזוג.");
    yield* play.expect(box).toHaveAttribute("dir", "rtl");
    yield* play.type(box, "Please check the fix.");
    yield* play.expect(box).toHaveAttribute("dir", "ltr");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("Cmd/Ctrl+Alt+Enter in an issue's comment box does not post", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(IssuesView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));
    const box = HtmlLocator.label("Add a comment");
    yield* play.type(box, "On it");
    yield* play.keydown(box, "Enter", { ctrl: true, alt: true });
    yield* play.expectIgnored();
    yield* play.keydown(box, "Enter", { meta: true, alt: true });
    yield* play.expectIgnored();
    yield* play.expect(Locator.text("Comment posted")).toBeAbsent();
    yield* play.keydown(box, "Enter", { ctrl: true });
    yield* play.expect(Locator.text("Comment posted")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

// Both memory hosts hold the same project id, with the same pull request and issue.
const buildBox = EnvironmentId.make("build-box");
const twoEnvironments = LayersFixtures.makeMemory([
  LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
  {
    environmentId: buildBox,
    label: "Build box",
    primary: false,
    phase: "connected",
    error: null,
    address: "https://build-box.example",
  },
]).pipe(Layer.provideMerge(T3ServerFixtures.makeMemory()));

it.effect(
  "a pull request or issue goes to the environment that listed it, not its project id's",
  () =>
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      // The build box's memory host lives as long as its services are held.
      yield* Layer.build((yield* EnvironmentServices.EnvironmentServices).get(buildBox));
      const remote = yield* api.listPullRequests({ state: "all", environmentId: buildBox });
      const listed = remote.entries.find((entry) => entry.number === 142);
      assert.strictEqual(listed?.environmentId, buildBox);
      // The primary answers last for the shared project id, which a guess from it would follow.
      yield* api.listPullRequests({ state: "all", environmentId: memoryEnvironmentId });
      const ref = {
        environmentId: buildBox,
        projectId: listed!.projectId,
        repository: listed!.repository,
        number: 142,
      };
      yield* api.runPullRequestAction({ ...ref, action: "close" });
      const states = (environmentId: EnvironmentId) =>
        api
          .listPullRequests({ state: "all", environmentId })
          .pipe(
            Effect.map((list) => list.entries.find((entry) => entry.number === 142)?.state ?? null),
          );
      assert.strictEqual(yield* states(buildBox), "closed");
      assert.strictEqual(yield* states(memoryEnvironmentId), "open");

      const issues = yield* api.listIssues({ state: "all", environmentId: buildBox });
      const issue = issues.entries[0]!;
      assert.strictEqual(issue.environmentId, buildBox);
      yield* api.listIssues({ state: "all", environmentId: memoryEnvironmentId });
      yield* api.setIssueState({ ...issue, state: "Closed" });
      const issueState = (environmentId: EnvironmentId) =>
        api
          .listIssues({ state: "all", environmentId })
          .pipe(Effect.map((list) => list.entries[0]?.state.category ?? null));
      assert.strictEqual(yield* issueState(buildBox), "closed");
      assert.strictEqual(yield* issueState(memoryEnvironmentId), "open");
    }).pipe(Effect.scoped, Effect.provide(twoEnvironments)),
);

it.effect("pull requests: the author and label filters offer the loaded rows' values", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Filters" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Labels" }));
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "bug" }));
    yield* play.expect(Locator.text("fix(server): retry flaky provider handshakes")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toBeAbsent();
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "bug" }));
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toExist();

    yield* play.click(HtmlLocator.role("menuitem", { name: "Author" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "theo" }));
    yield* play.expect(Locator.text("fix(server): retry flaky provider handshakes")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: the label filter searches the host's labels by what is typed in it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), {
      theme: "dark",
      environments: [
        { environmentId: memoryEnvironmentId, label: "Local", primary: true, projectIds: [] },
      ],
    });
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Filters" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Labels" }));
    // A label no loaded row carries comes from the host.
    yield* play.expect(HtmlLocator.role("menuitemcheckbox", { name: "markdown" })).toExist();
    yield* play.type(HtmlLocator.label("Search labels"), "mark");
    yield* play.expect(HtmlLocator.role("menuitemcheckbox", { name: "bug" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "markdown" }));
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: a picked label applies alongside a typed one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.type(HtmlLocator.label("Search pull requests"), "label:enhancement");
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Filters" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Labels" }));
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "bug" }));
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: closing the title editor returns focus to Edit title", () =>
  Effect.gen(function* () {
    const host = yield* TestHtmlHost.TestHtmlHost;
    const focused = () => host.activeElement()?.attrs["aria-label"];
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    // apps/web's autoFocus: the list opens with its search focused.
    assert.strictEqual(focused(), "Search pull requests");
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    const title = HtmlLocator.label("Pull request title");

    yield* play.click(HtmlLocator.role("button", { name: "Edit title" }));
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    yield* play.expect(title).toBeAbsent();
    assert.strictEqual(focused(), "Edit title");

    // An unchanged title closes without a write.
    yield* play.click(HtmlLocator.role("button", { name: "Edit title" }));
    yield* play.keydown(title, "Enter");
    yield* play.expect(title).toBeAbsent();
    yield* play.expect(Locator.text("Title saved")).toBeAbsent();
    assert.strictEqual(focused(), "Edit title");

    // Escape from the editor's buttons closes the editor.
    yield* play.click(HtmlLocator.role("button", { name: "Edit title" }));
    yield* play.keydown(HtmlLocator.role("button", { name: "Save" }), "Escape");
    yield* play.expect(title).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("issues: cancelling an edit returns focus to its Edit button", () =>
  Effect.gen(function* () {
    const host = yield* TestHtmlHost.TestHtmlHost;
    const focused = () => host.activeElement()?.attrs["aria-label"];
    const play = yield* HtmlPlay.make(underI18n(IssuesView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));

    yield* play.click(HtmlLocator.role("button", { name: "Edit title" }));
    yield* play.keydown(HtmlLocator.label("Issue title"), "Escape");
    yield* play.expect(HtmlLocator.label("Issue title")).toBeAbsent();
    assert.strictEqual(focused(), "Edit title");

    yield* play.click(HtmlLocator.role("button", { name: "Edit description" }));
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    assert.strictEqual(focused(), "Edit description");
  }).pipe(Effect.provide(testLayer)),
);

// The memory host answers an issue's first read, then fails every later one.
const failingRefresh = Layer.effect(
  SourceControlApi.SourceControlApi,
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    let reads = 0;
    return SourceControlApi.SourceControlApi.of({
      ...api,
      issueDetail: (input) =>
        reads++ === 0
          ? api.issueDetail(input)
          : Effect.fail(
              new SourceControlApi.SourceControlRequestError({
                operation: "issueDetail",
                cause: new Error("tracker offline"),
              }),
            ),
    });
  }),
).pipe(Layer.provide(SourceControlApiFixtures.layerMemory));

it.effect("issues: a failed refresh keeps the issue and says why", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(IssuesView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));
    yield* play.expect(Locator.text("Closes this issue")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Refresh issue" }));
    yield* play.expect(Locator.text("Could not refresh this issue")).toExist();
    yield* play.expect(Locator.text("Issue failed: tracker offline")).toExist();
    yield* play.expect(Locator.text("Closes this issue")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {},
        Layer.mergeAll(
          ListIssues.layer.pipe(Layer.provideMerge(failingRefresh)),
          ImageLightbox.layer,
          Router.PatchSearch.toLayer(() => Effect.succeed("stale" as const)),
        ),
      ),
    ),
  ),
);

it.effect("issues: a list that cannot load names issues, not pull requests, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(IssuesView), { theme: "dark" });
    yield* play.expect(Locator.text("Could not load issues")).toExist();
    yield* play.expect(Locator.text("Could not load pull requests")).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {},
        Layer.mergeAll(
          ListIssues.layer.pipe(
            Layer.provideMerge(
              Layer.effect(
                SourceControlApi.SourceControlApi,
                Effect.map(SourceControlApi.SourceControlApi, (api) =>
                  SourceControlApi.SourceControlApi.of({
                    ...api,
                    listIssues: () =>
                      Effect.fail(
                        new SourceControlApi.SourceControlRequestError({
                          operation: "listIssues",
                          cause: new Error("tracker offline"),
                        }),
                      ),
                  }),
                ),
              ).pipe(Layer.provide(SourceControlApiFixtures.layerMemory)),
            ),
          ),
          ImageLightbox.layer,
          Router.PatchSearch.toLayer(() => Effect.succeed("stale" as const)),
        ),
      ),
    ),
  ),
);

// The memory host, where the viewer lacks write access, so an approval is only advisory.
const advisoryApproval = Layer.effect(
  SourceControlApi.SourceControlApi,
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    return SourceControlApi.SourceControlApi.of({
      ...api,
      pullRequestDetail: (input) =>
        api.pullRequestDetail(input).pipe(
          Effect.map((detail) => ({
            ...detail,
            viewerPermissions: { ...detail.viewerPermissions, approvalAdvisory: true },
          })),
        ),
    });
  }),
).pipe(Layer.provide(SourceControlApiFixtures.layerMemory));

it.effect(
  "pull requests: an approval without write access says it doesn't count toward required reviews, as apps/web (#54595)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
      const note =
        "Without write access, your approval is visible but doesn't count toward required reviews.";
      yield* play.click(Locator.text("fix(server): retry flaky provider handshakes"));
      yield* play.click(HtmlLocator.role("button", { name: "Ready for review" }));
      yield* play
        .expect(HtmlLocator.role("button", { name: "Approve" }))
        .toHaveAttribute("aria-description", note);
      yield* play.click(HtmlLocator.role("button", { name: "Approve" }));
      yield* play.click(HtmlLocator.role("button", { name: "Confirm approve?" }));
      yield* play.expect(Locator.text("Review submitted")).toExist();
      yield* play.expect(HtmlLocator.role("img", { name: "You approved" })).toExist();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          {},
          Layer.mergeAll(
            Layer.mergeAll(
              ListPullRequests.layer,
              ListPullRequestPartitions.layer,
              RestoredPullRequestList.layer,
            ).pipe(Layer.provideMerge(advisoryApproval)),
            ImageLightbox.layer,
            Router.PatchSearch.toLayer(() => Effect.succeed("stale" as const)),
          ),
        ),
      ),
    ),
);

it.effect("pull requests: a stack rebases through a confirm that lists its layers", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#138 / }));
    yield* play.click(HtmlLocator.role("button", { name: "Stack 7, layer 2 of 2" }));
    // That layer is a draft, so the stack can't merge through it yet; apps/web says why.
    yield* play
      .expect(Locator.text("Every layer being merged must be open and ready for review."))
      .toExist();
    yield* play.click(Locator.text("Rebase stack"));
    yield* play.expect(Locator.text("Rebase 2 pull requests?")).toExist();
    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "dialog-popup"), Locator.text("Rebase stack")),
    );
    yield* play.expect(Locator.text("Rebase 2 pull requests?")).toBeAbsent();
    yield* play.expect(Locator.text("Stack rebased")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("pull requests: the guide is a tour whose last stop finishes the review", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    yield* play.click(HtmlLocator.role("button", { name: "Guide" }));
    yield* play.click(HtmlLocator.role("button", { name: "Write guide" }));
    yield* play.expect(Locator.text("Wire the shared services layer")).toExist();
    yield* play.expect(Locator.text("0 of 1 read")).toExist();
    yield* play.expect(Locator.text("Stop 1 of 1")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Finish review" }));
    yield* play.expect(Locator.text("1 of 1 read")).toExist();
    yield* play.expect(Locator.text("Submit review")).toExist();
    // The tour resumes where it was when the tab comes back, as apps/web's run store keeps it.
    yield* play.click(HtmlLocator.role("button", { name: "Summary" }));
    yield* play.expect(Locator.text("1 of 1 read")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Guide" }));
    yield* play.expect(Locator.text("1 of 1 read")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("an unsent pull request comment survives leaving the pull request", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    const comment = HtmlLocator.label("Pull request comment");
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    yield* play.click(HtmlLocator.role("button", { name: "Comment on pull request" }));
    yield* play.type(comment, "Half a thought");

    yield* play.click(HtmlLocator.role("button", { name: /^#138 / }));
    yield* play.expect(Locator.text("Looks super clean!")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    yield* play.click(HtmlLocator.role("button", { name: "Comment on pull request" }));
    yield* play.expect(comment).toHaveValue("Half a thought");
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "a pull request comment completes @ users and # pull requests from the host, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
      const comment = HtmlLocator.label("Pull request comment");
      const typed = (value: string) =>
        play.fire(comment, "input", {
          value,
          selectionStart: value.length,
          selectionEnd: value.length,
          composing: false,
          inputType: "insertText",
        });
      yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
      yield* play.click(HtmlLocator.role("button", { name: "Comment on pull request" }));

      yield* typed("Thanks @th");
      yield* TestClock.adjust("200 millis");
      yield* play.expect(HtmlLocator.role("option", { name: /theo/ })).toExist();
      yield* play.expect(HtmlLocator.role("option", { name: /julius/ })).toBeAbsent();
      yield* play.keydown(comment, "Enter");
      yield* play.expect(comment).toHaveValue("Thanks @theo ");

      yield* typed("Thanks @theo, see #13");
      yield* TestClock.adjust("200 millis");
      const option = HtmlLocator.role("option", { name: /#138/ });
      yield* play.expect(option).toExist();
      // Each title lays itself out in its own direction.
      yield* play
        .expect(
          Locator.inside(option, Locator.text("fix(server): retry flaky provider handshakes")),
        )
        .toHaveAttribute("dir", "ltr");
      yield* play.click(option);
      yield* play.expect(comment).toHaveValue("Thanks @theo, see #138 ");

      // A mention completes inside parentheses, and the list stays closed after it.
      const inParens = "Thanks @theo, see #138 (@th)";
      yield* play.fire(comment, "input", {
        value: inParens,
        selectionStart: inParens.length - 1,
        selectionEnd: inParens.length - 1,
        composing: false,
        inputType: "insertText",
      });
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
    }).pipe(Effect.provide(testLayer)),
);

const decodeShellSnapshot = Schema.decodeUnknownSync(OrchestrationV2ShellSnapshot);

/** A shell whose quiet changes are its changes. */
const shellsOf = (changes: EnvironmentShells.EnvironmentShells["Service"]["changes"]) =>
  EnvironmentShells.EnvironmentShells.of({ changes, quietChanges: changes });
// A machine that is not connected now, whose shell and server config are kept from an earlier
// session.
const offlineBox = EnvironmentId.make("build-box");
const boxLayer = (phase: "offline" | "connecting") =>
  LayersFixtures.makeTestWith(
    {
      environments: [
        LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
        {
          environmentId: offlineBox,
          label: "Build box",
          primary: false,
          phase,
          connectionPhase: phase,
          enabled: true,
          error: null,
          address: "https://build-box.example",
        },
      ],
      connectionStates: new Map([
        [offlineBox, { ...AVAILABLE_CONNECTION_STATE, desired: true, phase }],
      ]),
    },
    // The app's list across machines, over the memory primary.
    Layer.mergeAll(
      ListPullRequests.layer,
      ListPullRequestPartitions.layer,
      RestoredPullRequestList.layer,
      ImageLightbox.layer,
    ),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(EnvironmentServers.EnvironmentServers, {
          subscription: {},
          config: () => Stream.make(ServerConfigFixtures.serverConfig()),
        }),
        Layer.succeed(
          EnvironmentShells.EnvironmentShells,
          shellsOf((environmentId) =>
            Stream.make({
              ...EMPTY_SHELL_STATE,
              snapshot: Option.some(
                decodeShellSnapshot({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  threads: [],
                  archivedThreads: [],
                  projects: [environmentId === offlineBox ? "infra" : "t3code"].map((id) => ({
                    id,
                    title: id,
                    workspaceRoot: `/workspace/${id}`,
                    repositoryIdentity: {
                      canonicalKey: `github.com/pingdotgg/${id}`,
                      locator: {
                        source: "git-remote",
                        remoteName: "origin",
                        remoteUrl: `https://github.com/pingdotgg/${id}.git`,
                      },
                      displayName: id,
                      provider: "github",
                    },
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-12-01T00:00:00.000Z",
                    updatedAt: "2026-12-01T00:00:00.000Z",
                  })),
                }),
              ),
            }),
          ),
        ),
      ),
    ),
  );

it.effect(
  "a project only an offline machine holds shows that machine's failure over the list",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
      yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toExist();
      yield* play
        .expect(
          Locator.text(
            "Environment: Environment build-box is offline. Showing the last pull requests loaded.",
          ),
        )
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Retry" })).toExist();
    }).pipe(Effect.provide(boxLayer("offline"))),
);

it.effect("a machine still connecting keeps the list loading, with the other rows shown", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestsView), { theme: "dark" });
    yield* play.expect(HtmlLocator.role("button", { name: /^#142 / })).toExist();
    yield* play
      .expect(HtmlLocator.role("button", { name: "Refresh pull requests" }))
      .toBeDisabled();
    yield* play.expect(Locator.text("Showing the last pull requests loaded")).toBeAbsent();
  }).pipe(Effect.provide(boxLayer("connecting"))),
);
