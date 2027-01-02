import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
const anyToast = Locator.attr("data-slot", "toast");
const shownToast = Locator.and(anyToast, Locator.not(Locator.attr("data-ending-style", "")));

it.effect("a thread's toast shows only while that thread is open, as apps/web's", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Harness, {});

    // Posted while another thread is open, it waits.
    yield* play.click(HtmlLocator.role("button", { name: "Notify" }));
    yield* play.expect(shownToast).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.expect(shownToast).toHaveText(/Pushed/);
    // Leaving the thread hides it at once and coming back shows it again in place, as apps/web
    // just stops drawing it: no exit or entry transition runs.
    yield* play.click(HtmlLocator.role("button", { name: "A" }));
    yield* play.expect(anyToast).toBeAbsent();
    yield* TestClock.adjust("1 second");
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.expect(shownToast).toHaveText(/Pushed/);
    yield* play.expect(Locator.attr("data-starting-style", "")).toBeAbsent();
    // Its timer ran on while hidden: away past its five seconds, it does not come back.
    yield* play.click(HtmlLocator.role("button", { name: "A" }));
    yield* TestClock.adjust("5 seconds");
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.expect(shownToast).toBeAbsent();
  }).pipe(Effect.provide(TestHost.layer())),
);

const PopoutSenderMessage = UiSchema.TaggedEnum({ PressedCopy: {}, PressedScoped: {} });

const PopoutSender = Html.component({
  name: "PopoutSender",
  model: Schema.Null,
  message: PopoutSenderMessage,
}).make({
  init: () => null,
  update: {
    PressedCopy: ($) => $.send(Toast.Owner, Toast.add({ id: "copied", title: "Copied" })),
    PressedScoped: ($) =>
      $.send(Toast.ScopedOwner, Toast.addScoped("thread-b", { id: "pushed", title: "Pushed" })),
  },
  view: (h) =>
    h.div(
      h.button.on("click", () => PopoutSenderMessage.PressedCopy()).children("Copy"),
      h.button.on("click", () => PopoutSenderMessage.PressedScoped()).children("Notify"),
    ),
});

// The pop-out's own root stands nested here: its owners shadow App's, as a separate root has none.
const ForwardingHarness = Html.component({
  name: "ForwardingHarness",
  model: Schema.Struct({ scope: Schema.String }),
  message: HarnessMessage,
})
  .make({
    init: () => ({ scope: "thread-a" }),
    update: {
      Opened: ($, { scope }) => $.evolve({ scope }),
      PressedHold: ($) => $.model,
    },
    view: (h, { scope }) =>
      Toast.Provider(h, {
        children: (toasts, expanded) => [
          Toast.ScopedOwner(h, {
            props: { scope, toasts, expanded },
            view: () =>
              h.div(
                Toast.ForwardedRelay(h, {}),
                Toast.ForwardingOwners(h, () => h.div(PopoutSender(h, {}))),
                h.button
                  .on("click", () => HarnessMessage.Opened({ scope: "thread-b" }))
                  .children("B"),
              ),
          }),
        ],
      }),
  })
  .pipe(Component.provide(Toast.forwardingLayer));

it.effect("a toast posted in a thread pop-out shows in App's stack, as apps/web's", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ForwardingHarness, {});
    yield* play.click(HtmlLocator.role("button", { name: "Copy" }));
    yield* play.expect(shownToast).toHaveText(/Copied/);
    // A thread's toast keeps its scope: it shows once App opens that thread.
    yield* play.click(HtmlLocator.role("button", { name: "Notify" }));
    const stack = Locator.attr("data-slot", "toast-viewport");
    yield* play.expect(stack).toHaveText(/^Copied$/);
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.expect(stack).toHaveText(/Pushed/);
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

const SavedMessage = UiSchema.TaggedEnum({ PressedSave: {} });

const Saved = Html.component({ name: "Saved", model: Schema.Null, message: SavedMessage }).make({
  init: () => null,
  update: {
    PressedSave: ($) => $.send(Toast.Owner, Toast.add({ id: "saved", title: "Saved" })),
  },
  view: (h) => h.button.on("click", () => SavedMessage.PressedSave()).children("Save"),
});

const SavedHarness = Html.component({
  name: "SavedHarness",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => Toast.Provider(h, { children: [Saved(h, {})] }),
});

it.effect("a toast paused while the window is away resumes with the time it had left", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SavedHarness, {});
    yield* play.click(HtmlLocator.role("button", { name: "Save" }));
    yield* play.expect(shownToast).toHaveText(/Saved/);
    yield* TestClock.adjust("2 seconds");
    yield* TestGlobalEvents.fire("window", "blur");
    yield* TestClock.adjust("1 minute");
    yield* TestGlobalEvents.fire("window", "focus");
    // Base UI's manager hands it the three seconds it had left, not its whole five again.
    yield* TestClock.adjust("2900 millis");
    yield* play.expect(shownToast).toHaveText(/Saved/);
    yield* TestClock.adjust("200 millis");
    yield* play.expect(shownToast).toBeAbsent();
  }).pipe(Effect.provide(Layer.merge(TestHost.layer(), TestGlobalEvents.layer))),
);
