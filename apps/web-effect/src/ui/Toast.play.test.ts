import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { ToastProvider } from "effect/ui/kit";
import { Locator, TestHost } from "effect/ui/testing";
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
    // apps/web: Show more opens the clamped one in place; the whole one has no toggle.
    const more = HtmlLocator.role("button", { name: "Show more" });
    yield* play.expect(more).toHaveCount(1);
    yield* play.click(more);
    yield* play
      .expect(HtmlLocator.role("button", { name: "Show less" }))
      .toHaveAttribute("aria-expanded", "true");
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

it.effect("a hidden page with the window still focused doesn't pause a toast, as Base UI's", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SavedHarness, {});
    yield* play.click(HtmlLocator.role("button", { name: "Save" }));
    yield* play.expect(shownToast).toHaveText(/Saved/);
    yield* TestClock.adjust("2 seconds");
    yield* TestHost.setVisible(false);
    yield* TestClock.adjust("3100 millis");
    yield* play.expect(shownToast).toBeAbsent();
  }).pipe(Effect.provide(TestHost.layer())),
);

const KitMessage = UiSchema.TaggedEnum({
  PressedAdd: { id: Schema.String, instant: Schema.Boolean },
  PressedClose: { id: Schema.String, instant: Schema.Boolean },
});

const Starred = Schema.Struct({ starred: Schema.Literal(true) });
const isStarred = Schema.is(Starred);

const KitSender = Html.component({
  name: "KitSender",
  model: Schema.Null,
  message: KitMessage,
}).make({
  init: () => null,
  update: {
    PressedAdd: ($, { id, instant }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id, title: id, timeout: 0, data: { starred: true } },
        instant,
      }),
    PressedClose: ($, { id, instant }) =>
      $.send(ToastProvider, { _tag: "RequestedClose", id, instant }),
  },
  view: (h) =>
    h.div(
      ["plain", "instant"].map((id) =>
        h.div
          .key(id)
          .children(
            h.button
              .on("click", () => KitMessage.PressedAdd({ id, instant: id === "instant" }))
              .children(`Add ${id}`),
            h.button
              .on("click", () => KitMessage.PressedClose({ id, instant: id === "instant" }))
              .children(`Close ${id}`),
          ),
      ),
    ),
});

const KitHarness = Html.component({
  name: "KitHarness",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    ToastProvider(h, {
      view: (toastProvider) =>
        h.div(
          KitSender(h, {}),
          toastProvider
            .viewport(h.div)
            .children(
              toastProvider.toasts.map((toast) =>
                toastProvider
                  .root({ element: h.div.attr("data-toast", toast.id), toast })
                  .children(`${toast.title ?? ""}${isStarred(toast.data) ? " starred" : ""}`),
              ),
            ),
        ),
    }),
});

const kitToast = (id: string) => Locator.attr("data-toast", id);

it.effect("the kit's instant add and close skip the transitions, and keep a toast's data", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(KitHarness, {});
    yield* play.click(HtmlLocator.role("button", { name: "Add plain" }));
    yield* play.click(HtmlLocator.role("button", { name: "Add instant" }));
    yield* play.expect(kitToast("instant")).toHaveText("instant starred");
    yield* play
      .expect(Locator.and(kitToast("plain"), Locator.attr("data-starting-style", "")))
      .toExist();
    yield* play
      .expect(Locator.and(kitToast("instant"), Locator.attr("data-starting-style", "")))
      .toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Close plain" }));
    yield* play.click(HtmlLocator.role("button", { name: "Close instant" }));
    // A plain close stays, ending, until its exit plays; an instant one is gone.
    yield* play
      .expect(Locator.and(kitToast("plain"), Locator.attr("data-ending-style", "")))
      .toExist();
    yield* play.expect(kitToast("instant")).toBeAbsent();
  }).pipe(Effect.provide(TestHost.layer())),
);
