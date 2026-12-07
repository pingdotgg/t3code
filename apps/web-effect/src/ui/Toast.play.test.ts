import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";

import * as Toast from "./Toast.ts";

const SenderMessage = UiSchema.TaggedEnum({ PressedNotify: {} });

// A thread's work posting its toast, wherever the user is.
const Sender = Html.component({ name: "Sender", model: Schema.Null, message: SenderMessage }).make({
  init: () => null,
  update: {
    PressedNotify: ($) =>
      $.send(Toast.ScopedOwner, Toast.addScoped("thread-b", { id: "pushed", title: "Pushed" })),
  },
  view: (h) => h.button.on("click", () => SenderMessage.PressedNotify()).children("Notify"),
});

const HarnessMessage = UiSchema.TaggedEnum({ Opened: { scope: Schema.String } });

const Harness = Html.component({
  name: "Harness",
  model: Schema.String,
  message: HarnessMessage,
}).make({
  init: () => "thread-a",
  update: { Opened: (_, { scope }) => scope },
  view: (h, scope) =>
    Toast.Provider(h, {
      children: (toasts) => [
        Toast.ScopedOwner(h, {
          props: { scope, toasts },
          view: () =>
            h.div(
              Sender(h, {}),
              h.button
                .on("click", () => HarnessMessage.Opened({ scope: "thread-a" }))
                .children("A"),
              h.button
                .on("click", () => HarnessMessage.Opened({ scope: "thread-b" }))
                .children("B"),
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
