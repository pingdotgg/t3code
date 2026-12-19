import { EnvironmentId } from "@t3tools/contracts";
import { Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppRoute } from "../../routes.ts";
import {
  PermissionNoticeChoice,
  type PermissionEnvironments,
  PermissionUpdateNotices as NoticesService,
} from "../../services/PermissionUpdateNotices.ts";
import { Toast } from "../../ui/index.ts";
import {
  ChoosePermissionNoticeAction,
  parsePermissionNoticeToastId,
  permissionNoticeActions,
  PermissionUpdateNotices,
} from "./PermissionUpdateNotices.ts";

const studio = EnvironmentId.make("studio");
const laptop = EnvironmentId.make("laptop");

/** An in-memory service: `environments` is what the live one would derive from the sessions. */
const makeFake = Effect.gen(function* () {
  const environments = yield* SubscriptionRef.make<PermissionEnvironments>({
    present: [studio, laptop],
    legacy: [{ environmentId: studio, label: "Studio" }],
  });
  const choices = yield* PubSub.unbounded<{
    readonly environmentId: EnvironmentId;
    readonly choice: PermissionNoticeChoice;
  }>();
  const dismissed: Array<EnvironmentId> = [];
  const service = NoticesService.of({
    environments: SubscriptionRef.changes(environments),
    dismiss: (environmentId) => Effect.sync(() => void dismissed.push(environmentId)),
    choose: (environmentId, choice) =>
      PubSub.publish(choices, { environmentId, choice }).pipe(Effect.asVoid),
    choices: Stream.fromPubSub(choices),
  });
  return { service, environments, dismissed };
});

// App's wiring of the toast: the notices below the provider, and its buttons back to the service.
const Msg = UiSchema.TaggedEnum({
  Pressed: { environmentId: EnvironmentId, choice: PermissionNoticeChoice },
});
const Harness = Html.component({
  name: "PermissionNoticeHarness",
  model: Schema.Null,
  message: Msg,
})
  .make({
    init: () => null,
    update: {
      Pressed: ($, { environmentId, choice }) =>
        $.run(ChoosePermissionNoticeAction.make({ environmentId, choice })),
    },
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            onDismissed: (id) => {
              const environmentId = parsePermissionNoticeToastId(id);
              return environmentId === null
                ? undefined
                : Msg.Pressed({ environmentId, choice: "dismiss" });
            },
            action: (toast) => {
              const environmentId = parsePermissionNoticeToastId(toast.id);
              return environmentId === null
                ? null
                : permissionNoticeActions(messagesFor("en"), (choice) =>
                    Msg.Pressed({ environmentId, choice }),
                  );
            },
            children: [PermissionUpdateNotices(h, { key: "notices" })],
          }),
      }),
  })
  .pipe(Component.provide(ChoosePermissionNoticeAction.layer));

const notice = Locator.text("Permissions have changed for Studio");
// TestHost runs no transitions, so a closed toast stays in its exit.
const closing = Locator.attr("data-ending-style", "");

const setUp = Effect.gen(function* () {
  const fake = yield* makeFake;
  const play = yield* HtmlPlay.make(
    Harness.pipe(Component.provide(Layer.succeed(NoticesService, fake.service))),
    {},
  );
  return { ...fake, play };
});

const testLayer = Layer.mergeAll(
  TestGlobalEvents.layer,
  TestHtmlHost.layer(),
  Router.memory({ routes: AppRoute, url: "/" }),
).pipe(Layer.provideMerge(TestHost.layer()));

it.effect("asks once to pair again, and Open Sharing & access dismisses it and goes there", () =>
  Effect.gen(function* () {
    const { play, dismissed, environments } = yield* setUp;
    yield* play.expect(notice).toExist();
    yield* play
      .expect(
        Locator.text(
          "This connection still uses the old permissions, so some actions may no longer be available. Pair again using a new link with the permissions you need.",
        ),
      )
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Dismiss" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Open Sharing & access" }));
    yield* play.expect(closing).toExist();
    assert.deepStrictEqual(dismissed, [studio]);
    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, "/settings/access");

    // The same environment reported again doesn't ask twice in this session.
    yield* SubscriptionRef.set(environments, {
      present: [studio, laptop],
      legacy: [{ environmentId: studio, label: "Studio" }],
    });
    yield* play.expect(Locator.text("Permissions have changed for Studio")).toHaveCount(1);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("Dismiss keeps the dismissal; removing the connection withdraws it without one", () =>
  Effect.gen(function* () {
    const { play, dismissed, environments } = yield* setUp;
    yield* play.expect(notice).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss" }));
    yield* play.expect(closing).toHaveCount(1);
    assert.deepStrictEqual(dismissed, [studio]);

    // Another connection turns out to be legacy too: it asks for that one.
    yield* SubscriptionRef.set(environments, {
      present: [studio, laptop],
      legacy: [{ environmentId: laptop, label: "Laptop" }],
    });
    yield* play.expect(Locator.text("Permissions have changed for Laptop")).toExist();

    // Removing that connection withdraws its notice, recording no dismissal.
    yield* SubscriptionRef.set(environments, { present: [studio], legacy: [] });
    yield* play.expect(closing).toHaveCount(2);
    assert.deepStrictEqual(dismissed, [studio]);
  }).pipe(Effect.provide(testLayer)),
);
