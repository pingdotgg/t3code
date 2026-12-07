import { assert, it } from "@effect/vitest";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AppNoDeps } from "../App.ts";
import { ShellState } from "../../model.ts";
import { AppRoute } from "../../routes.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { memoryShell } from "../../services/T3Server.test-fixtures.ts";

// The memory project, checked out from acme/widgets.
const widgetsShell = Schema.decodeSync(ShellState)({
  ...Schema.encodeSync(ShellState)(memoryShell),
  projects: Schema.encodeSync(ShellState)(memoryShell).projects.map((project) => ({
    ...project,
    repositoryIdentity: {
      canonicalKey: "github.com/acme/widgets",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/widgets.git",
      },
    },
  })),
});

it.effect("a prompt link opens a draft in the repository's project with the prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Prompt added from a link")).toExist();
    assert.match(router.location().url, /^\/draft\//);
    yield* play.expect(Locator.text("Fix the flaky test")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTest({
        server: { shell: widgetsShell },
        url: "/new?prompt=Fix%20the%20flaky%20test&repo=acme/widgets",
      }),
    ),
  ),
);

it.effect("a link to a repository this client lacks offers a clone", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("You don't have acme/gadgets")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Clone acme/gadgets" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Use without project" })).toExist();
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/new?prompt=Hello&repo=acme/gadgets" }))),
);

it.effect("an unreadable link says why it could not open", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Could not open the link")).toExist();
    yield* play
      .expect(Locator.text("This link names a pull request T3 Code cannot read."))
      .toExist();
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/new?pr=not-a-pull-request" }))),
);

it.effect("a pull request link with no thread asks before checking out, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    // Checkout runs the project's setup from the pull request's code, so the link only asks.
    yield* play.expect(Locator.text("Check out acme/widgets#7?")).toExist();
    assert.match(router.location().url, /^\/new\?/);

    yield* play.click(HtmlLocator.role("button", { name: "Check out" }));
    yield* play.expect(Locator.text("Prompt added from a link")).toExist();
    assert.notMatch(router.location().url, /^\/new/);
    yield* play.expect(Locator.text("Review the change")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTest({
        server: { shell: widgetsShell },
        url: "/new?prompt=Review%20the%20change&pr=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F7",
      }),
    ),
  ),
);

it.effect("a link to another host's repository names its host and offers a clone", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("You don't have bitbucket.org/acme/gadgets")).toExist();
    yield* play
      .expect(HtmlLocator.role("button", { name: "Clone bitbucket.org/acme/gadgets" }))
      .toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTest({
        url: "/new?prompt=Hello&repo=https%3A%2F%2Fbitbucket.org%2Facme%2Fgadgets",
      }),
    ),
  ),
);
