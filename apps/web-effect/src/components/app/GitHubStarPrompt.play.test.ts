import type { StarPromptServer } from "@t3tools/client-runtime/github-star-prompt";
import { EnvironmentId } from "@t3tools/contracts";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  GitHubStarPrompt as StarPromptService,
  StarPromptChoice,
} from "../../services/GitHubStarPrompt.ts";
import { Toast } from "../../ui/index.ts";
import {
  ChooseStarPromptAction,
  GITHUB_STAR_TOAST_ID,
  GitHubStarPrompt,
  starToastActions,
  starToastIcon,
} from "./GitHubStarPrompt.ts";

const studio = EnvironmentId.make("studio");
const laptop = EnvironmentId.make("laptop");

/** An in-memory service: five prompts already sent, two connected servers, nothing starred. */
const makeFake = Effect.gen(function* () {
  const sent = yield* PubSub.unbounded<EnvironmentId>();
  const choices = yield* PubSub.unbounded<StarPromptChoice>();
  const servers = yield* SubscriptionRef.make<ReadonlyArray<StarPromptServer>>([
    { environmentId: studio, generation: 1, dismissed: false, canWriteSettings: true },
    { environmentId: laptop, generation: 1, dismissed: false, canWriteSettings: true },
  ]);
  const state = { count: 5, local: false, saves: 0, stars: 0, starWorks: true };
  const service = StarPromptService.of({
    recordPromptSent: (environmentId) => PubSub.publish(sent, environmentId).pipe(Effect.asVoid),
    promptsSent: Stream.fromPubSub(sent),
    servers: SubscriptionRef.changes(servers),
    clientDismissed: Stream.succeed(false),
    localDismissed: Effect.sync(() => state.local),
    countPrompt: Effect.sync(() => ++state.count),
    saveDismissal: () =>
      Effect.sync(() => {
        state.saves++;
        state.local = true;
      }),
    checkStarred: () => Effect.succeed(false),
    star: () =>
      Effect.sync(() => {
        state.stars++;
        return state.starWorks;
      }),
    choose: (choice) => PubSub.publish(choices, choice).pipe(Effect.asVoid),
    choices: Stream.fromPubSub(choices),
  });
  return { service, state, servers };
});

// App's wiring of the toast: the prompt below the provider, and its buttons back to the service.
const Msg = UiSchema.TaggedEnum({ Pressed: { choice: StarPromptChoice } });
const Harness = Html.component({
  name: "StarPromptHarness",
  model: Schema.Null,
  message: Msg,
})
  .make({
    init: () => null,
    update: { Pressed: ($, { choice }) => $.run(ChooseStarPromptAction.make({ choice })) },
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            leadingIcon: (toast) =>
              toast.id === GITHUB_STAR_TOAST_ID ? starToastIcon(h, toast.type) : null,
            onDismissed: (id) =>
              id === GITHUB_STAR_TOAST_ID ? Msg.Pressed({ choice: "dismiss" }) : undefined,
            action: (toast) =>
              toast.id === GITHUB_STAR_TOAST_ID
                ? starToastActions(messagesFor("en"), toast.type, (choice) =>
                    Msg.Pressed({ choice }),
                  )
                : null,
            children: [GitHubStarPrompt(h, { key: "star" })],
          }),
      }),
  })
  .pipe(Component.provide(ChooseStarPromptAction.layer));

const ask = Locator.text("Enjoying T3 Code?");
// TestHost runs no transitions, so a closed toast stays in its exit.
const closing = Locator.attr("data-ending-style", "");

const setUp = Effect.gen(function* () {
  const fake = yield* makeFake;
  const play = yield* HtmlPlay.make(
    Harness.pipe(Component.provide(Layer.succeed(StarPromptService, fake.service))),
    {},
  );
  const sendPrompt = fake.service.recordPromptSent(studio);
  return { ...fake, play, sendPrompt };
});

const testLayer = Layer.mergeAll(TestGlobalEvents.layer, TestHtmlHost.layer()).pipe(
  Layer.provideMerge(TestHost.layer()),
);

it.effect("asks after the sixth prompt once the page sat idle, and a dismissal is kept", () =>
  Effect.gen(function* () {
    const { play, state, sendPrompt } = yield* setUp;
    yield* sendPrompt;
    yield* TestClock.adjust("29 seconds");
    yield* play.expect(ask).toBeAbsent();
    yield* TestClock.adjust("1 second");
    yield* play.expect(ask).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Dismiss" }));
    yield* play.expect(closing).toExist();
    assert.strictEqual(state.saves, 1);
    assert.isTrue(state.local);

    // Dismissed: later prompts aren't even counted.
    const counted = state.count;
    yield* sendPrompt;
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(state.count, counted);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("input while waiting restarts the idle wait", () =>
  Effect.gen(function* () {
    const { play, sendPrompt } = yield* setUp;
    yield* sendPrompt;
    yield* TestClock.adjust("20 seconds");
    yield* play.press("a");
    yield* TestClock.adjust("20 seconds");
    yield* play.expect(ask).toBeAbsent();
    yield* TestClock.adjust("10 seconds");
    yield* play.expect(ask).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("Star on GitHub stars in place, thanks, and keeps the dismissal", () =>
  Effect.gen(function* () {
    const { play, state, sendPrompt } = yield* setUp;
    yield* sendPrompt;
    yield* TestClock.adjust("30 seconds");
    yield* play.click(HtmlLocator.role("button", { name: "Star on GitHub" }));
    yield* play.expect(Locator.text("Thanks for the star!")).toExist();
    assert.strictEqual(state.stars, 1);
    assert.strictEqual(state.saves, 1);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a dismissal on another server closes the open prompt", () =>
  Effect.gen(function* () {
    const { play, state, servers, sendPrompt } = yield* setUp;
    yield* sendPrompt;
    yield* TestClock.adjust("30 seconds");
    yield* play.expect(ask).toExist();
    yield* SubscriptionRef.update(servers, (list) =>
      list.map((server) =>
        server.environmentId === laptop ? { ...server, dismissed: true } : server,
      ),
    );
    yield* play.expect(closing).toExist();
    // Copied to this client's stores, and on to the server that lacks it.
    assert.isTrue(state.local);
  }).pipe(Effect.provide(testLayer)),
);
