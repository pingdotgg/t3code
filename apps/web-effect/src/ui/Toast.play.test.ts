import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";

import * as Toast from "./Toast.ts";

const SenderMessage = UiSchema.TaggedEnum({ PressedNotify: {}, PressedNotifyUntilSeen: {} });

// A thread's work posting its toast, wherever the user is.
const Sender = Html.component({ name: "Sender", model: Schema.Null, message: SenderMessage }).make({
  init: () => null,
  update: {
    PressedNotify: ($) =>
      $.send(Toast.ScopedOwner, Toast.addScoped("thread-b", { id: "pushed", title: "Pushed" })),
    PressedNotifyUntilSeen: ($) =>
      $.send(
        Toast.ScopedOwner,
        Toast.addScoped("thread-b", {
          id: "seen",
          title: "Seen",
          timeout: 0,
          dismissAfterVisibleMs: 10_000,
        }),
      ),
  },
  view: (h) =>
    h.div(
      h.button.on("click", () => SenderMessage.PressedNotify()).children("Notify"),
      h.button
        .on("click", () => SenderMessage.PressedNotifyUntilSeen())
        .children("Notify until seen"),
    ),
});

const HarnessMessage = UiSchema.TaggedEnum({
  Opened: { scope: Schema.String },
  PressedHold: { held: Schema.Boolean },
});

// `held` stands in for the pointer resting on the stack, which a test host cannot hover.
const Harness = Html.component({
  name: "Harness",
  model: Schema.Struct({ scope: Schema.String, held: Schema.Boolean }),
  message: HarnessMessage,
}).make({
  init: () => ({ scope: "thread-a", held: false }),
  update: {
    Opened: ($, { scope }) => $.evolve({ scope }),
    PressedHold: ($, { held }) => $.evolve({ held }),
  },
  view: (h, { scope, held }) =>
    Toast.Provider(h, {
      children: (toasts, expanded) => [
        Toast.ScopedOwner(h, {
          props: { scope, toasts, expanded: expanded || held },
          view: () =>
            h.div(
              Sender(h, {}),
              h.button
                .on("click", () => HarnessMessage.Opened({ scope: "thread-a" }))
                .children("A"),
              h.button
                .on("click", () => HarnessMessage.Opened({ scope: "thread-b" }))
                .children("B"),
              h.button
                .on("click", () => HarnessMessage.PressedHold({ held: !held }))
                .children(held ? "Release" : "Hold"),
            ),
        }),
      ],
    }),
});

// The toast on screen; a closed one stays in the DOM, ending, until its exit plays.
const shownToast = Locator.and(
  Locator.attr("data-slot", "toast"),
  Locator.not(Locator.attr("data-ending-style", "")),
);

it.effect("a thread's toast shows only while that thread is open, as apps/web's", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Harness, {});

    // Posted while another thread is open, it waits.
    yield* play.click(HtmlLocator.role("button", { name: "Notify" }));
    yield* play.expect(shownToast).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.expect(shownToast).toHaveText(/Pushed/);
    // Leaving the thread hides it; coming back shows it again, as apps/web's manager keeps it.
    yield* play.click(HtmlLocator.role("button", { name: "A" }));
    yield* play.expect(shownToast).toBeAbsent();
    yield* TestClock.adjust("1 second");
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.expect(shownToast).toHaveText(/Pushed/);
    // Its timer ran on while hidden: away past its five seconds, it does not come back.
    yield* play.click(HtmlLocator.role("button", { name: "A" }));
    yield* TestClock.adjust("5 seconds");
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.expect(shownToast).toBeAbsent();
  }).pipe(Effect.provide(TestHost.layer())),
);

it.effect("a thread's toast the user closed does not come back with the thread", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Harness, {});
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.click(HtmlLocator.role("button", { name: "Notify" }));
    yield* play.expect(shownToast).toHaveText(/Pushed/);
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss notification" }));
    yield* play.expect(shownToast).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "A" }));
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.expect(shownToast).toBeAbsent();
  }).pipe(Effect.provide(TestHost.layer())),
);

it.effect("a thread's toast with a visible time closes once seen that long, as apps/web's", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Harness, {});
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.click(HtmlLocator.role("button", { name: "Notify until seen" }));
    yield* play.expect(shownToast).toHaveText(/Seen/);
    yield* TestClock.adjust("4 seconds");
    // Away from its thread, the time does not count.
    yield* play.click(HtmlLocator.role("button", { name: "A" }));
    yield* TestClock.adjust("1 minute");
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.expect(shownToast).toHaveText(/Seen/);
    yield* TestClock.adjust("5 seconds");
    yield* play.expect(shownToast).toHaveText(/Seen/);
    yield* TestClock.adjust("1 second");
    yield* play.expect(shownToast).toBeAbsent();
  }).pipe(Effect.provide(TestHost.layer())),
);

it.effect(
  "a hidden thread's toast keeps its time while the stack is held, as apps/web's manager",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Harness, {});
      yield* play.click(HtmlLocator.role("button", { name: "B" }));
      yield* play.click(HtmlLocator.role("button", { name: "Notify" }));
      yield* play.expect(shownToast).toHaveText(/Pushed/);
      yield* TestClock.adjust("2 seconds");
      // Held, its five seconds stop counting, shown or hidden.
      yield* play.click(HtmlLocator.role("button", { name: "Hold" }));
      yield* play.click(HtmlLocator.role("button", { name: "A" }));
      yield* TestClock.adjust("1 minute");
      yield* play.click(HtmlLocator.role("button", { name: "Release" }));
      yield* TestClock.adjust("2 seconds");
      yield* play.click(HtmlLocator.role("button", { name: "B" }));
      yield* play.expect(shownToast).toHaveText(/Pushed/);
      // It comes back with the one second it had left.
      yield* TestClock.adjust("1 second");
      yield* play.expect(shownToast).toBeAbsent();
    }).pipe(Effect.provide(TestHost.layer())),
);

const ErrorsMessage = UiSchema.TaggedEnum({ PressedShow: {} });
const clamped = "Clamped: the peer said no. ".repeat(8).trim();
const whole = "Whole: the peer said no. ".repeat(8).trim();

const Errors = Html.component({ name: "Errors", model: Schema.Null, message: ErrorsMessage }).make({
  init: () => null,
  update: {
    PressedShow: ($) =>
      $.send(
        Toast.Owner,
        Toast.add({
          id: "clamped",
          title: "Clamped error",
          description: clamped,
          variant: "error",
        }),
      ).send(
        Toast.Owner,
        Toast.add({
          id: "whole",
          title: "Whole error",
          description: whole,
          variant: "error",
          fullDescription: true,
        }),
      ),
  },
  view: (h) => h.button.on("click", () => ErrorsMessage.PressedShow()).children("Show"),
});

const ErrorsHarness = Html.component({
  name: "ErrorsHarness",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => Toast.Provider(h, { children: [Errors(h, {})] }),
});

it.effect("clamps a long error description unless the toast asks for all of it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ErrorsHarness, {});
    yield* play.click(HtmlLocator.role("button", { name: "Show" }));
    yield* play.expect(Locator.text(whole)).toExist();
    // Only the ordinary error is clamped.
    yield* play.expect(Locator.className("line-clamp-4")).toHaveCount(1);
    yield* play.expect(Locator.className("line-clamp-4")).toHaveText(clamped);
  }).pipe(Effect.provide(TestHost.layer())),
);
