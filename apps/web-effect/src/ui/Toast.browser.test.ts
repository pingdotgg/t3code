import { UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { page } from "vite-plus/test/browser";

import * as Toast from "./Toast.ts";

const SenderMessage = UiSchema.TaggedEnum({ PressedNotify: {}, PressedKeep: {} });

const Senders = Html.component({
  name: "Senders",
  model: Schema.Null,
  message: SenderMessage,
}).make({
  init: () => null,
  update: {
    PressedNotify: ($) =>
      $.send(Toast.ScopedOwner, Toast.addScoped("thread-b", { id: "pushed", title: "Pushed" })),
    PressedKeep: ($) => $.send(Toast.Owner, Toast.add({ id: "kept", title: "Kept", timeout: 0 })),
  },
  view: (h) =>
    h.div(
      h.button.on("click", () => SenderMessage.PressedNotify()).children("Notify"),
      h.button.on("click", () => SenderMessage.PressedKeep()).children("Keep"),
    ),
});

const HarnessMessage = UiSchema.TaggedEnum({ Opened: { scope: Schema.String } });

const Harness = Html.component({
  name: "Harness",
  model: Schema.String,
  message: HarnessMessage,
}).make({
  init: () => "thread-a",
  update: {
    Opened: ($, { scope }) => $.set(scope),
  },
  view: (h, scope) =>
    Toast.Provider(h, {
      children: (toasts, held) => [
        Toast.ScopedOwner(h, {
          props: { scope, toasts, expanded: held },
          view: () =>
            h.div(
              Senders(h, {}),
              h.button
                .on("click", () => HarnessMessage.Opened({ scope: "thread-b" }))
                .children("B"),
            ),
        }),
      ],
    }),
});

const mount = Effect.gen(function* () {
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  );
  yield* Layer.build(BrowserHost.mount(Harness, {}, container));
});

const step = <A>(run: () => Promise<A>) => Effect.promise(run);

// Programmatic, so no mouse hovers the stack: a finger's swipe is the only thing holding it.
const press = (name: string) =>
  Effect.sync(() =>
    page
      .getByRole("button", { name, exact: true })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true })),
  );

// The app's Subscriptions and Commands run as user-visible tasks, so a background one runs once
// they, and the messages they send, are done.
const drained = step(() => scheduler.postTask(() => undefined, { priority: "background" }));

const touch = (type: string, target: EventTarget, x: number, y: number) =>
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      pointerId: 7,
      pointerType: "touch",
      isPrimary: true,
      button: 0,
      buttons: type === "pointercancel" ? 0 : 1,
      clientX: x,
      clientY: y,
    }),
  );

it.effect("a finger swiping a toast holds a hidden thread's toast too, as apps/web's", () =>
  Effect.gen(function* () {
    yield* mount;
    yield* press("Keep");
    yield* press("Notify");
    const kept = page.getByRole("dialog", { name: "Kept" });
    yield* step(() => expect.element(kept).toBeVisible());
    yield* drained;
    // Base UI's swipe holds the stack, which pauses every timer, shown or hidden.
    yield* step(async () => {
      const root = kept.element();
      const { left, top } = root.getBoundingClientRect();
      touch("pointerdown", root, left + 20, top + 10);
      touch("pointermove", document, left + 40, top + 10);
      await expect.element(kept).toHaveAttribute("data-swiping");
    });
    yield* drained;
    yield* TestClock.adjust("1 minute");
    yield* step(async () => {
      touch("pointercancel", document, 0, 0);
      await expect.element(kept).not.toHaveAttribute("data-swiping");
    });
    yield* drained;
    // Thread B's toast had its whole five seconds when the swipe began.
    yield* press("B");
    yield* step(() =>
      expect.element(page.getByRole("dialog", { name: "Pushed" }), { timeout: 5000 }).toBeVisible(),
    );
  }),
);

it.effect(
  "the empty viewport has no click listener of its own, and a tap still opens the stack, as apps/web (#38144)",
  () =>
    Effect.gen(function* () {
      // Chromium exposes an element with its own click listener as clickable, which NVDA reads
      // as a blank line while the viewport is empty.
      const clickTargets: Array<EventTarget> = [];
      const listen = EventTarget.prototype.addEventListener;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          EventTarget.prototype.addEventListener = function (type, listener, options) {
            if (type === "click") clickTargets.push(this);
            listen.call(this, type, listener, options);
          };
        }),
        () => Effect.sync(() => (EventTarget.prototype.addEventListener = listen)),
      );
      yield* mount;
      const viewport = document.querySelector("[data-slot='toast-viewport']");
      expect(viewport).not.toBe(null);
      expect(clickTargets.filter((target) => target === viewport)).toEqual([]);

      // A tap opens a stack, which takes two toasts.
      yield* press("B");
      yield* press("Keep");
      yield* press("Notify");
      yield* step(() => expect.element(page.getByRole("dialog", { name: "Pushed" })).toBeVisible());
      const kept = page.getByRole("dialog", { name: "Kept" });
      yield* step(() => expect.element(kept).toBeVisible());
      yield* drained;
      yield* step(async () => {
        const root = kept.element();
        const { left, top } = root.getBoundingClientRect();
        touch("pointerdown", root, left + 20, top + 10);
        root.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
        await expect.poll(() => viewport?.hasAttribute("data-expanded")).toBe(true);
      });
    }),
);
