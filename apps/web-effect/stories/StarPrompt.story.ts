import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import {
  MountPromptEditor,
  type PromptEditorEvent,
} from "../src/components/composer/promptEditor/PromptEditor.ts";
import { AppRoute } from "../src/routes.ts";
import { nextEditReport } from "../testkit/ComposerHost.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const LAPTOP = EnvironmentId.make("laptop");
const ask = Locator.text("Enjoying T3 Code?", { exact: false });
// TestHost runs no transitions, so a closed toast stays in its exit.
const closing = Locator.attr("data-ending-style", "");

// Five prompts sent on earlier visits; the sixth asks once the page sits idle.
const starApp = Layer.mergeAll(
  makePlayApp({
    url: "/local/thread-1",
    storage: { local: { "t3code:github-star-prompt:sent": "5" } },
    saved: [{ environmentId: LAPTOP, label: "Laptop" }],
  }),
  TestGlobalEvents.layer,
);

const edited = (value: string): PromptEditorEvent => ({
  _tag: "Edited",
  seq: nextEditReport(),
  value,
  cursor: value.length,
  textChanged: true,
});

it.effect(
  "the sixth prompt asks for a star once the page sat idle, input restarting the wait, and Dismiss is kept on every server",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      yield* play.mounted(MountPromptEditor, edited("Ship it"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play.expect(Locator.text("Ship it", { exact: false })).toExist();

      yield* TestClock.adjust("20 seconds");
      yield* play.press("a");
      yield* TestClock.adjust("20 seconds");
      yield* play.expect(ask).toBeAbsent();
      yield* TestClock.adjust("10 seconds");
      yield* play.expect(ask).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Dismiss" }));
      yield* play.expect(closing).toExist();
      assert.isTrue(servers.primary.host.serverConfig.settings.githubStarPromptDismissed);
      assert.isTrue(servers.get(LAPTOP).host.serverConfig.settings.githubStarPromptDismissed);
    }).pipe(Effect.provide(starApp)),
);

it.effect("Star on GitHub stars in place and thanks", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const server = (yield* PlayServers).primary;
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* TestClock.adjust("30 seconds");
    yield* play.click(HtmlLocator.role("button", { name: "Star on GitHub" }));
    yield* play.expect(Locator.text("Thanks for the star!", { exact: false })).toExist();
    assert.lengthOf(server.sourceControl.stars, 1);
  }).pipe(Effect.provide(starApp)),
);

it.effect("a dismissal on another server closes the open star prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const laptop = (yield* PlayServers).get(LAPTOP).host;
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* TestClock.adjust("30 seconds");
    yield* play.expect(ask).toExist();
    const settings = { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: true };
    laptop.serverConfig = { ...laptop.serverConfig, settings };
    laptop.pushServerConfig({ version: 1, type: "settingsUpdated", payload: { settings } });
    yield* play.expect(closing).toExist();
  }).pipe(Effect.provide(starApp)),
);
