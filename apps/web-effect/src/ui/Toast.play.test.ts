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
