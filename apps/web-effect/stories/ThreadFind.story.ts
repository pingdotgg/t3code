import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestHtmlHost from "effect/ui/html/testing/TestHtmlHost";
import * as TestHost from "effect/ui/testing/TestHost";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { PlayServers } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";

const THREAD = "thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;
const findBox = HtmlLocator.role("searchbox", { name: "Find in thread" });

/** The clamp turn, its answer holding a needle, on a server that does or doesn't search threads. */
const appWith = (threadFind: boolean) => {
  const items = clampTurn.visibleTurnItems.map((row) =>
    row.sourceItemId === "answer-1"
      ? { ...row, item: { ...row.item, text: "Added a needle to src/math.ts." } as typeof row.item }
      : row,
  );
  return threadApp({
    url: `/local/${THREAD}`,
    primary: {
      serverConfig: { threadFind },
      shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })] },
      threads: {
        timelines: {
          [THREAD]: {
            projection: {
              ...clampTurn,
              runs: [Turns.run("run-1", 1, "completed", "msg-user")],
              visibleTurnItems: items,
              turnItems: items.map((row) => row.item),
            },
          },
        },
      },
    },
  });
};

it.effect(
  "find opens with its text selected, announces a search's outcome once, steps, and closes into the composer on Escape but not from its button",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const host = yield* TestHtmlHost.TestHtmlHost;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(Locator.text("Added a needle to src/math.ts.", { exact: false }))
        .toExist();
      const announced = (text: string) =>
        Locator.and(Locator.attr("aria-live", "polite"), Locator.text(text));

      yield* play.press("f", { meta: true });
      yield* play.expect(findBox).toExist();
      assert.strictEqual(host.activeElement()?.attrs["aria-label"], "Find in thread");
      yield* play.type(findBox, "needle");
      yield* play.expect(announced("1/1")).toExist();

      // Another reply with a needle lands: the count follows, the announcement waits for a step.
      server.threads.emit(THREAD, [
        {
          type: "turn-item.updated",
          threadId: ThreadId.make(THREAD),
          occurredAt: Timeline.at(20),
          payload: Turns.item(5, {
            id: "answer-2",
            type: "assistant_message",
            messageId: "msg-answer-2",
            text: "And another needle.",
            streaming: false,
          }).item,
        },
      ]);
      yield* play.expect(Locator.text("And another needle.", { exact: false })).toExist();
      yield* play.expect(announced("1/1")).toExist();
      yield* play.keydown(findBox, "Enter");
      yield* play.expect(announced("2/2")).toExist();
      // Mod+(Shift+)G steps too, from the field or from the bar's buttons.
      yield* play.keydown(findBox, "g", { meta: true, shift: true });
      yield* play.expect(announced("1/2")).toExist();
      yield* play.keydown(HtmlLocator.role("button", { name: "Next match" }), "g", { meta: true });
      yield* play.expect(announced("2/2")).toExist();
      // Enter with Alt, Ctrl or Cmd belongs to other shortcuts, as apps/web.
      for (const modifier of ["alt", "ctrl", "meta"] as const) {
        yield* play.keydown(findBox, "Enter", { [modifier]: true });
        yield* play.expectIgnored();
      }
      yield* play.expect(announced("2/2")).toExist();

      // Escape hands focus to the composer; the close button leaves it where it is.
      yield* play.keydown(findBox, "Escape");
      yield* play.expect(findBox).toBeAbsent();
      assert.strictEqual(host.activeElement()?.attrs["aria-label"], "Message Timeline thread");
      yield* play.press("f", { meta: true });
      yield* play.click(HtmlLocator.role("button", { name: "Close find" }));
      yield* play.expect(findBox).toBeAbsent();
      assert.notStrictEqual(host.activeElement()?.attrs["aria-label"], "Message Timeline thread");
    }).pipe(Effect.provide(appWith(true))),
);

it.effect("a server that doesn't search threads leaves find to the browser", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Added a needle to src/math.ts.", { exact: false })).toExist();
    yield* play.press("f", { meta: true });
    yield* play.expectIgnored();
    yield* play.expect(findBox).toBeAbsent();
  }).pipe(Effect.provide(appWith(false))),
);

/** The timeline reports where its viewport sits, as a browser's list does once it scrolls. */
const reportTimeline = (atEnd: boolean) =>
  Effect.map(TestHost.TestHost, (test) => {
    for (const entry of test.host.mounts()) {
      if (entry.mount.name !== "TrackVirtualList") continue;
      entry.answer({
        _tag: "MovedViewport",
        start: atEnd ? 1_000 : 0,
        height: 600,
        anchor: null,
        atStart: !atEnd,
        atEnd,
        overflowing: true,
        length: 1_600,
        scrolled: null,
      });
    }
  });

it.effect(
  "Scroll to end stays offered while find holds a growing reply, and after find jumps to an earlier match, as apps/web (#69954)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const scrollToEndButton = HtmlLocator.role("button", { name: /Scroll to end/ });
      yield* play
        .expect(Locator.text("Added a needle to src/math.ts.", { exact: false }))
        .toExist();
      yield* reportTimeline(true);
      yield* play.press("f", { meta: true });
      yield* play.expect(findBox).toExist();
      // The reply grows past the list find holds in place.
      yield* reportTimeline(false);
      yield* play.expect(scrollToEndButton).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Close find" }));
      yield* reportTimeline(true);
      yield* play.expect(scrollToEndButton).toBeAbsent();

      // A jump to a match short of the end lets go of it: the way back stays once find closes.
      yield* play.press("f", { meta: true });
      yield* play.type(findBox, "needle");
      yield* reportTimeline(false);
      yield* play.click(HtmlLocator.role("button", { name: "Close find" }));
      yield* play.expect(scrollToEndButton).toExist();
    }).pipe(Effect.provide(appWith(true))),
);
