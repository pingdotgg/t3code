import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import { initialMemoryIssues } from "../testkit/fixtures/SourceControl.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

/** The issues page, over a tracker holding one open issue. */
const issuesApp = Layer.mergeAll(
  makePlayApp({
    url: "/issues",
    primary: {
      shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })] },
      issues: { hosted: initialMemoryIssues() },
    },
  }),
  TestGlobalEvents.layer,
);

const issue98 = HtmlLocator.role("button", { name: /^#98 / });

it.effect(
  "an issue shows its activity and changes state, labels, comments and reactions, and links to a thread",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(issue98);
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

      // The comment box follows the direction of its prose, and only Mod+Enter posts.
      const box = HtmlLocator.label("Add a comment");
      yield* play.type(box, "בבקשה בדוק את התיקון לפני המיזוג.");
      yield* play.expect(box).toHaveAttribute("dir", "rtl");
      yield* play.type(box, "On it");
      yield* play.expect(box).toHaveAttribute("dir", "ltr");
      yield* play.keydown(box, "Enter", { ctrl: true, alt: true });
      yield* play.expectIgnored();
      yield* play.keydown(box, "Enter", { meta: true, alt: true });
      yield* play.expectIgnored();
      yield* play.expect(Locator.text("Comment posted")).toBeAbsent();
      yield* play.keydown(box, "Enter", { ctrl: true });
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
      yield* play.click(HtmlLocator.role("option", { name: /Try Effect UI/ }));
      yield* play.expect(HtmlLocator.placeholder("Search threads or projects...")).toBeAbsent();
      const { primary } = yield* PlayServers;
      assert.deepStrictEqual(
        primary.shell.thread("thread-1")?.issues?.map((link) => link.displayKey),
        ["#98"],
      );
    }).pipe(Effect.provide(issuesApp)),
);

it.effect(
  "a failed refresh keeps the issue and says why, and the label filter picks several of the tracker's labels found by search",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      // The tracker goes offline: a refresh keeps the issue it showed, and says why.
      yield* play.click(issue98);
      yield* play.expect(Locator.text("Closes this issue")).toExist();
      (yield* PlayServers).primary.issues.failReads();
      yield* play.click(HtmlLocator.role("button", { name: "Refresh issue" }));
      yield* play.expect(Locator.text("Could not refresh this issue")).toExist();
      yield* play
        .expect(Locator.text("Issue failed: Issue operation issueDetail failed: tracker offline"))
        .toExist();
      yield* play.expect(Locator.text("Closes this issue")).toExist();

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
    }).pipe(Effect.provide(issuesApp)),
);
