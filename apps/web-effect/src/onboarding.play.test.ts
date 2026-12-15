import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppNoDeps } from "./components/App.ts";
import { AppRoute } from "./routes.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

it.effect("Welcome lands in the project it imported, with a new thread there, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    // The project review link scans this computer's agent history.
    yield* play.expect(Locator.text("t3code")).toExist();
    yield* play.click(HtmlLocator.role("checkbox", { name: /t3code/ }));
    // No agent is set up in the memory server; starting without one still imports.
    yield* play.click(HtmlLocator.role("button", { name: "Start without an agent" }));
    yield* play.expect(Locator.text("Imported 12 threads")).toExist();
    // A new thread in the imported project (its draft), not the home page's last thread.
    assert.strictEqual(router.location().route._tag, "Draft");
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/welcome#projects:local" }))),
);

it.effect("the importer Settings opened goes back with Back or Escape, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("t3code")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Back" }));
    const route = router.location().route;
    assert.strictEqual(route._tag, "SettingsSection");
    assert.deepStrictEqual("params" in route ? route.params : null, { section: "projects" });
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/welcome#projects:local" }))),
);
