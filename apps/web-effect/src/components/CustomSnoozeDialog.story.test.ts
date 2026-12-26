import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Html from "effect/ui/html/Html";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Schema from "effect/Schema";
import * as Story from "effect/ui/testing/Story";

import { I18n } from "../i18n/I18n.ts";
import { makePlayApp } from "../../testkit/PlayApp.ts";
import {
  CustomSnoozeDialog,
  CustomSnoozeDialogEvents,
  CustomSnoozeDialogMessage,
  ResolveCustomSnooze,
} from "./CustomSnoozeDialog.ts";
import { AppClock } from "../lib/appClock.ts";

describe("CustomSnoozeDialog", () => {
  it.effect("says what is wrong with the schedule its mode resolves, else snoozes until it", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CustomSnoozeDialog, {
        openedAt: Date.parse("2026-12-03T12:00:00.000Z"),
      });
      s.shared(AppClock, "2026-12-03T12:00:00.000Z");
      s.shared(I18n, { locale: "en" })
        .send(CustomSnoozeDialogMessage.PickedMode({ mode: "duration" }))
        .send(CustomSnoozeDialogMessage.UpdatedAmount({ value: 0 }))
        .send(CustomSnoozeDialogMessage.Submitted({}))
        .expectExact(ResolveCustomSnooze)
        .resolve(
          ResolveCustomSnooze,
          CustomSnoozeDialogMessage.ResolvedSnooze({ snoozedUntil: null }),
        );
      assert.strictEqual(s.model.error, "duration");

      s.send(CustomSnoozeDialogMessage.UpdatedAmount({ value: 3 }));
      assert.isNull(s.model.error);
      s.send(CustomSnoozeDialogMessage.Submitted({}))
        .resolve(
          ResolveCustomSnooze,
          CustomSnoozeDialogMessage.ResolvedSnooze({ snoozedUntil: "2026-12-03T15:00:00.000Z" }),
        )
        .emitted(CustomSnoozeDialogEvents.Snoozed({ snoozedUntil: "2026-12-03T15:00:00.000Z" }));
    }),
  );

  it.effect("an amount it could not read is not snoozed for, as apps/web (#52872)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CustomSnoozeDialog, {
        openedAt: Date.parse("2026-12-03T12:00:00.000Z"),
      });
      s.shared(AppClock, "2026-12-03T12:00:00.000Z");
      s.shared(I18n, { locale: "en" })
        .send(CustomSnoozeDialogMessage.PickedMode({ mode: "duration" }))
        .send(CustomSnoozeDialogMessage.UpdatedAmount({ value: 3 }))
        .send(CustomSnoozeDialogMessage.Submitted({ typed: "3.." }));
      assert.strictEqual(s.model.error, "duration");
      assert.strictEqual(s.model.amount, "");
      s.send(CustomSnoozeDialogMessage.UpdatedAmount({ value: 1500 }))
        .send(CustomSnoozeDialogMessage.Submitted({ typed: "1,500" }))
        .expectExact(ResolveCustomSnooze)
        .resolve(
          ResolveCustomSnooze,
          CustomSnoozeDialogMessage.ResolvedSnooze({ snoozedUntil: null }),
        );
    }),
  );

  it.effect("resolves a duration from now and refuses a time already past", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-03T12:00:00.000Z"));
      const later = yield* ResolveCustomSnooze.make({
        mode: "duration",
        date: "",
        time: "",
        amount: "90",
        unit: "minutes",
      }).effect;
      assert.deepStrictEqual(
        later,
        CustomSnoozeDialogMessage.ResolvedSnooze({ snoozedUntil: "2026-12-03T13:30:00.000Z" }),
      );
      const past = yield* ResolveCustomSnooze.make({
        mode: "date",
        date: "2020-01-01",
        time: "09:00",
        amount: "",
        unit: "hours",
      }).effect;
      assert.deepStrictEqual(
        past,
        CustomSnoozeDialogMessage.ResolvedSnooze({ snoozedUntil: null }),
      );
    }),
  );
});

const InGerman = Html.component({
  name: "CustomSnoozeDialogInGerman",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: { locale: "de" },
      view: () =>
        CustomSnoozeDialog(h, { props: { openedAt: Date.parse("2026-12-03T12:00:00.000Z") } }),
    }),
});

it.effect("reads a typed decimal comma in the app language", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(InGerman, {});
    const amount = HtmlLocator.role("textbox", { name: "Snooze for" });
    yield* play.click(HtmlLocator.role("button", { name: "Duration" }));
    yield* play.focus(amount);
    yield* play.type(amount, "1,5");
    yield* play.blur(amount);
    yield* play.expect(amount).toHaveValue("1,5");
  }).pipe(Effect.provide(makePlayApp({ url: "/" }))),
);
