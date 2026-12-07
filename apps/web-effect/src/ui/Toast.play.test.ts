import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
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
      children: [
        Toast.ScopedOwner(h, {
          props: { scope },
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

it.effect("a thread's toast shows only while that thread is open, as apps/web's", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Harness, {});
    const toast = Locator.text("Pushed");

    // Posted while another thread is open, it waits.
    yield* play.click(HtmlLocator.role("button", { name: "Notify" }));
    yield* play.expect(toast).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "B" }));
    yield* play.expect(toast).toExist();
    // Leaving the thread closes it: it plays its exit.
    yield* play.click(HtmlLocator.role("button", { name: "A" }));
    yield* play.expect(Locator.attr("data-ending-style", "")).toExist();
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
