import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AccountPageRoot } from "../src/components/clerk/AccountPageRoot.ts";
import { makePlayApp, PlayRelay } from "../testkit/PlayApp.ts";

// The account pages Clerk's user profile modal mounts, each as its own root.

const BUILD_BOX = EnvironmentId.make("env-build-box");

it.effect(
  "Deregister removes only the link the user saw: a machine linked again meanwhile stays, as apps/web (#66790)",
  () =>
    Effect.gen(function* () {
      const relay = yield* PlayRelay;
      const play = yield* HtmlPlay.make(AccountPageRoot, { page: "t3-connect", locale: "en" });
      const row = Locator.text("Build box", { exact: false });
      yield* play.expect(row).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Deregister" }));
      const confirmation = HtmlLocator.role("group", {
        name: "Confirm deregistration of Build box",
      });
      yield* play.expect(confirmation).toExist();

      // The machine links itself again while the confirmation is open.
      const linked = relay.environments.get(BUILD_BOX);
      assert.isDefined(linked);
      linked!.linkedAt = "2026-06-07T00:00:00.000Z";
      yield* play.click(
        Locator.inside(confirmation, HtmlLocator.role("button", { name: "Deregister" })),
      );
      yield* play
        .expect(
          Locator.text(
            "It was already removed or linked again. Check the updated list and try again.",
            { exact: false },
          ),
        )
        .toExist();
      assert.deepStrictEqual(relay.unlinkCalls, [BUILD_BOX]);
      assert.isTrue(relay.environments.has(BUILD_BOX));
      yield* play.expect(row).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            connectAccountId: "user_owner",
            saved: [{ environmentId: BUILD_BOX, label: "Build box", via: "connect" }],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
