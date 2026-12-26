import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps, appHostLayer } from "./components/App.ts";
import { AppRoute } from "./routes.ts";
import { playAppHost, playAppServices } from "../testkit/PlayApp.ts";

// main.ts mounts App over a domain Layer that is still building on App's first render, and App
// reads shared Atoms then. Without the host's registry the app failed and the page stayed blank.
it.effect("starts while its domain Layer is still building", () =>
  Effect.gen(function* () {
    const domainBuilt = yield* Deferred.make<void>();
    const domain = Layer.effectDiscard(Deferred.await(domainBuilt)).pipe(
      Layer.provideMerge(playAppServices({ url: "/" })),
    );
    const play = yield* HtmlPlay.make(
      AppNoDeps.pipe(Component.provide(domain)),
      Router.props(AppRoute),
    );

    yield* Deferred.succeed(domainBuilt, undefined);
    yield* play.expect(Locator.text("Try Effect UI", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      Layer.merge(Router.memory({ routes: AppRoute, url: "/" }), appHostLayer).pipe(
        Layer.provideMerge(playAppHost({ url: "/" })),
      ),
    ),
  ),
);
