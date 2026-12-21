import { GitRefName } from "@t3tools/contracts";
import { Router } from "effect/ui";
import { TestHtmlHost } from "effect/ui/html/testing";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppNoDeps } from "../src/components/App.ts";
import { TrackChatCanvas } from "../src/components/thread/mounts.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { PlayServers } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";

const THREAD = "thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;

it.effect(
  "the header renames the thread, and the details card shows the branch and hides and restores its items",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const host = yield* TestHtmlHost.TestHtmlHost;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
      const field = HtmlLocator.label("Thread title");
      const focused = () => host.activeElement()?.attrs["aria-label"];

      // Escape leaves the title as it was and hands focus back to the title's menu.
      yield* play.fire(HtmlLocator.role("heading", { name: "Timeline thread" }), "dblclick", {});
      assert.strictEqual(focused(), "Thread title");
      yield* play.keydown(field, "Escape");
      yield* play.expect(field).toBeAbsent();
      assert.strictEqual(focused(), "Thread actions for Timeline thread");

      yield* play.fire(HtmlLocator.role("heading", { name: "Timeline thread" }), "dblclick", {});
      yield* play.type(field, "Clamp helper");
      yield* play.keydown(field, "Enter");
      yield* play.expect(HtmlLocator.role("heading", { name: "Clamp helper" })).toExist();
      assert.strictEqual(focused(), "Thread actions for Clamp helper");
      const renames = server.commands.log.flatMap((command) =>
        command.type === "thread.metadata.update" ? [command.title] : [],
      );
      assert.deepStrictEqual(renames, ["Clamp helper"]);

      // Test hosts run no mounts; the canvas reports that the inline card fits, as in a browser.
      yield* play.mounted(TrackChatCanvas, { fits: true, tall: true });
      const branch = HtmlLocator.role("button", { name: "Branch: t3/feature" });
      yield* play.expect(branch).toExist();
      yield* play.expect(Locator.text("Detached HEAD")).toBeAbsent();

      const pointer = {
        button: 2,
        x: 40,
        y: 40,
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
      };
      yield* play.fire(branch, "contextmenu", pointer);
      yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "Branch and pull request" }));
      yield* play.expect(branch).toBeAbsent();
      yield* play.fire(HtmlLocator.role("button", { name: /^Open in/ }), "contextmenu", pointer);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Reset to default" }));
      yield* play.expect(branch).toExist();
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: { timelines: { [THREAD]: { projection: clampTurn } } },
            sourceControl: {
              vcs: {
                _tag: "snapshot",
                local: {
                  isRepo: true,
                  hasPrimaryRemote: true,
                  isDefaultRef: false,
                  refName: GitRefName.make("t3/feature"),
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                },
                remote: { hasUpstream: true, aheadCount: 0, behindCount: 0, pr: null },
              },
            },
          },
        }),
      ),
    ),
);
