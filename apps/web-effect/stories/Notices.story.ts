import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import type { PageStorage } from "../testkit/FakeBrowser.ts";
import { makePlayApp, PlayServers, type PlayAppOptions } from "../testkit/PlayApp.ts";
import { connectDevice } from "../testkit/server/Access.ts";

const STUDIO = EnvironmentId.make("studio");
// TestHost runs no transitions, so a closed toast stays in its exit.
const closing = Locator.attr("data-ending-style", "");
const studioNotice = Locator.text("Permissions have changed for Studio", { exact: false });

const app = (options: PlayAppOptions = {}) =>
  Layer.mergeAll(makePlayApp(options), TestGlobalEvents.layer);

// Studio was paired before permissions split: its session carries only the old scopes.
const legacyStudio = (storage?: PageStorage) =>
  app({
    ...(storage === undefined ? {} : { storage }),
    saved: [
      {
        environmentId: STUDIO,
        label: "Studio",
        transport: (host) =>
          host.setSessionOverride({
            authenticated: true,
            permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          }),
      },
    ],
  });

it.effect(
  "a connection on the old permissions asks to pair again, and Open Sharing & access goes there",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(studioNotice).toExist();
      yield* play
        .expect(
          Locator.text(
            "This connection still uses the old permissions, so some actions may no longer be available. Pair again using a new link with the permissions you need.",
            { exact: false },
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Open Sharing & access" }));
      yield* play.expect(closing).toExist();
      assert.match((yield* Router.Router).location().url, /^\/settings\/access/);
    }).pipe(Effect.provide(legacyStudio())),
);

it.effect("a dismissed permissions notice stays dismissed on the next visit", () =>
  Effect.gen(function* () {
    const stored = yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(studioNotice).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Dismiss" }));
      yield* play.expect(closing).toHaveCount(1);
      return yield* storedLocally;
    }).pipe(Effect.scoped, Effect.provide(legacyStudio()));

    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Studio", { exact: false })).toExist();
      yield* play.expect(studioNotice).toBeAbsent();
    }).pipe(Effect.scoped, Effect.provide(legacyStudio(stored)));
  }),
);

it.effect("the previous version's threads show a toast while they migrate, closing when done", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const server = (yield* PlayServers).primary;
    yield* play.expect(HtmlLocator.role("complementary", { name: "Sidebar" })).toExist();
    server.serverUpdates.reportLegacyThreadMigration({ status: "running", totalThreadCount: 1234 });
    yield* play
      .expect(Locator.text("Migrating 1,234 threads from the previous version", { exact: false }))
      .toExist();
    server.serverUpdates.reportLegacyThreadMigration({
      status: "complete",
      totalThreadCount: 1234,
    });
    yield* play.expect(closing).toExist();
  }).pipe(Effect.provide(app())),
);

// apps/web's watermark: the newest device approval each environment's toast announced.
const SEEN_KEY = "t3code:connect-devices-seen-through";
const newDevice = Locator.text("New device signed in to Local", { exact: false });

it.effect(
  "a device that got in without approval is announced once, past what apps/web already announced",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(newDevice).toExist();
      yield* play
        .expect(
          Locator.text("Kitchen iPad connected through T3 Connect. Not you? Review it.", {
            exact: false,
          }),
        )
        .toExist();
      // The watermark moved on, so a reload doesn't announce it again.
      assert.deepStrictEqual((yield* storedLocally).local?.[SEEN_KEY], `{"local":2000}`);
    }).pipe(
      Effect.provide(
        app({
          storage: { local: { [SEEN_KEY]: JSON.stringify({ local: 1000 }) } },
          primary: {
            access: {
              connectDevices: [
                connectDevice("old", "Office laptop", "1970-01-01T00:00:01.000Z"),
                connectDevice("new", "Kitchen iPad", "1970-01-01T00:00:02.000Z"),
              ],
            },
          },
        }),
      ),
    ),
);

it.effect("the first look announces nothing, and a device that joins after it is announced", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Local", { exact: false })).toExist();
    yield* play.expect(newDevice).toBeAbsent();
    yield* (yield* PlayServers).primary.access.connect(
      connectDevice("new", "Kitchen iPad", "1970-01-01T00:00:02.000Z"),
    );
    yield* play.expect(newDevice).toExist();
  }).pipe(
    Effect.provide(
      app({
        primary: {
          access: {
            connectDevices: [connectDevice("old", "Office laptop", "1970-01-01T00:00:01.000Z")],
          },
        },
      }),
    ),
  ),
);
