import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { makePlayApp } from "../testkit/PlayApp.ts";

const STUDIO = EnvironmentId.make("studio");
const search = HtmlLocator.role("combobox", { name: "Search settings" });

it.effect(
  "a page scoped to a machine still connecting says Loading, not Reconnect, until its config arrives (#59909)",
  () => {
    const connected = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Loading…", { exact: false })).toExist();
      yield* play
        .expect(Locator.text("Reconnect Studio to change its settings.", { exact: false }))
        .toBeAbsent();
      yield* play.expect(HtmlLocator.label("Workflows")).toBeAbsent();
      yield* Deferred.succeed(connected, undefined);
      yield* play.expect(HtmlLocator.label("Workflows")).toExist();
      yield* play.expect(Locator.text("Loading…", { exact: false })).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: `/settings/beta?machine=${STUDIO}`,
            saved: [
              {
                environmentId: STUDIO,
                label: "Studio",
                transport: (host) => host.setDeferInitialConfig(connected),
              },
            ],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    );
  },
);

it.effect(
  "a search result for a machine setting, found while a project is picked, offers the machine and opens there",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.type(search, "OpenTelemetry");
      yield* play.keydown(search, "Enter");
      yield* play
        .expect(
          Locator.text(
            "OpenTelemetry export is not available for the selected target. Choose its owning scope to continue.",
            { exact: false },
          ),
        )
        .toExist();
      yield* play.click(
        Locator.inside(Locator.attr("data-slot", "settings-group"), Locator.text("Local")),
      );
      yield* play
        .expect(Locator.text("is not available for the selected target", { exact: false }))
        .toBeAbsent();
      assert.strictEqual(router.location().url, "/settings/diagnostics?machine=local");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({ url: "/settings/general?project=github.com%2Facme%2Fapp" }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
