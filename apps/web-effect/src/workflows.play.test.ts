import { Router } from "@effect/ui";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Locator, TestHost } from "@effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import { App } from "./components/App.ts";
import { ConnectAgentView } from "./components/auth/ConnectAgentView.ts";
import { PairingScreen } from "./components/PairingScreen.ts";
import { AppRoute } from "./routes.ts";
import * as Layers from "./services/layers.ts";
import * as T3Server from "./services/T3Server.ts";

const makeTestLayer = (url: string) =>
  Layer.mergeAll(
    T3Server.makeMemory(),
    Layers.layerMemory,
    Router.memory({ routes: AppRoute, url }),
    TestHost.layer(),
  );

it.effect("answers a workflow question that requires a reason, then lists the run as done", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(App, Router.props(AppRoute));

    yield* play.expect(Locator.text("Ship release 2.0.1?")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Hold" }));
    yield* play.expect(Locator.text("Hold needs a reason.")).toExist();

    yield* play.type(HtmlLocator.label("Reason for Ship release 2.0.1?"), "Waiting on QA");
    yield* play.click(HtmlLocator.role("button", { name: "Hold" }));

    yield* play.expect(Locator.text("Ship release 2.0.1?")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Needs you" }));
    yield* play.expect(Locator.text("Nothing waits on you.")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "All" }));
    yield* play.click(HtmlLocator.role("button", { name: /Nightly PR triage/ }));
    yield* play.expect(Locator.text("Posted review summaries on all 4 PRs.")).toExist();
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("opens workflow definitions and edits a file", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(App, Router.props(AppRoute));

    yield* play.click(HtmlLocator.role("button", { name: "Definitions" }));
    yield* play.click(HtmlLocator.role("button", { name: /nightly-review\.ts/ }));
    yield* play.type(HtmlLocator.label("Source of nightly-review.ts"), "// changed\n");
    yield* play.expect(Locator.text("Unsaved changes")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Save" }));
    yield* play.expect(Locator.text("Saved and running")).toExist();
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("shows usage totals, switches metrics, opens a model, and lists limits", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(App, Router.props(AppRoute));

    // apps/web opens Usage on Limits until a tab is picked.
    yield* play.expect(Locator.text("35%")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Cost" }));
    yield* play.expect(Locator.text("$4.82")).toExist();
    yield* play.expect(Locator.text("Muse Code")).toHaveCount(0);
    yield* play.click(HtmlLocator.role("button", { name: "Tokens" }));
    yield* play.expect(Locator.text("Daily processed tokens")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /claude-opus-4-5/ }));
    yield* play.expect(Locator.text("Cache hit")).toExist();
    const modelDialog = HtmlLocator.role("dialog", { name: "claude-opus-4-5", hidden: true });
    yield* play.click(
      Locator.inside(modelDialog, HtmlLocator.role("button", { name: "Close", hidden: true })),
    );

    yield* play.click(HtmlLocator.role("button", { name: /All environments/ }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Model prices", hidden: true }));
    yield* play.click(HtmlLocator.role("button", { name: "Add model price", hidden: true }));
    yield* play.type(HtmlLocator.label("New model ID"), "gpt-x");
    yield* play.type(HtmlLocator.label("Input price for gpt-x"), "abc");
    yield* play.click(HtmlLocator.role("button", { name: "Save changes", hidden: true }));
    yield* play.expect(Locator.text("Use non-negative numbers for prices.")).toExist();
    yield* play.type(HtmlLocator.label("Input price for gpt-x"), "1.5");
    yield* play.type(HtmlLocator.label("Output price for gpt-x"), "6");
    yield* play.click(HtmlLocator.role("button", { name: "Save changes", hidden: true }));
    yield* play.expect(Locator.text("Saved")).toExist();
    const pricesDialog = HtmlLocator.role("dialog", { name: "Custom model prices", hidden: true });
    yield* play.click(
      Locator.inside(pricesDialog, HtmlLocator.role("button", { name: "Close", hidden: true })),
    );

    yield* play.click(HtmlLocator.role("button", { name: "Limits" }));
    yield* play.click(HtmlLocator.role("button", { name: /Weekly|35% left/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Use reset", hidden: true }));
    yield* play.click(HtmlLocator.role("button", { name: "Use credit", hidden: true }));
    yield* play.expect(Locator.text("Reset applied. Your windows have cleared.")).toExist();
  }).pipe(Effect.provide(makeTestLayer("/usage"))),
);

const onboardingLayer = Layer.mergeAll(Layers.layerMemory, T3Server.makeMemory(), TestHost.layer());

it.effect("pairs with a token after a rejected one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(PairingScreen, { reason: "Not authenticated" });

    yield* play.type(HtmlLocator.label("Pairing token"), "wrong");
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
    yield* play
      .expect(Locator.text("That pairing token is not valid or was already used."))
      .toExist();

    yield* play.type(HtmlLocator.label("Pairing token"), "test-token-123");
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
    assert.deepStrictEqual(play.root.emitted, [{ _tag: "Paired" }]);
  }).pipe(Effect.provide(onboardingLayer)),
);

it.effect("arms agent sign-in approval and follows the picked access level", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ConnectAgentView, {});

    yield* play.expect(Locator.text("Connect Claude Code")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Approve Read only" })).toExist();
    assert.notStrictEqual(play.root.model()?.armed, true);
    yield* TestClock.adjust("1 second");
    yield* play.click(HtmlLocator.role("radio", { name: /Full access/ }));
    yield* play.expect(HtmlLocator.role("button", { name: "Approve Full access" })).toExist();
    assert.strictEqual(play.root.model()?.armed, true);
  }).pipe(Effect.provide(onboardingLayer)),
);

it.effect("welcome lists found projects and starts without an agent", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.expect(Locator.text("Welcome to T3 Code")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /Review all/ }));
    yield* play.expect(Locator.text("/Users/memory/code/t3code")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Start without an agent" }));
    assert.notStrictEqual(router.location().url, "/welcome");
  }).pipe(Effect.provide(makeTestLayer("/welcome"))),
);
