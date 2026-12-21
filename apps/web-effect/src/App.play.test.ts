import { Component, Router } from "effect/ui";
import { HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps, appHostLayer } from "./components/App.ts";
import { AppRoute } from "./routes.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";

// main.ts mounts App over a domain Layer that is still building on App's first render, and App
// reads shared Atoms then. Without the host's registry the app failed and the page stayed blank.
it.effect("starts while its domain Layer is still building", () =>
  Effect.gen(function* () {
    const domainBuilt = yield* Deferred.make<void>();
    const domain = Layer.effectDiscard(Deferred.await(domainBuilt)).pipe(
      Layer.provideMerge(
        LayersFixtures.layerMemory.pipe(Layer.provideMerge(T3ServerFixtures.makeMemory())),
      ),
    );
    const play = yield* HtmlPlay.make(
      AppNoDeps.pipe(Component.provide(domain)),
      Router.props(AppRoute),
    );

    yield* Deferred.succeed(domainBuilt, undefined);
    yield* play.expect(Locator.text("Try Effect UI")).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Router.memory({ routes: AppRoute, url: "/" }),
        LayersFixtures.memoryPageLocation("/"),
        appHostLayer,
      ).pipe(Layer.provideMerge(TestHost.layer())),
    ),
  ),
);
