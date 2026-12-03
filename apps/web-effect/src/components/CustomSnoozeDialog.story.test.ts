import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Story } from "effect/ui/testing";

import { I18n } from "../i18n/I18n.ts";
import {
  CustomSnoozeDialog,
  CustomSnoozeDialogEvents,
  CustomSnoozeDialogMessage,
  ResolveCustomSnooze,
} from "./CustomSnoozeDialog.ts";

describe("CustomSnoozeDialog", () => {
  it.effect("says what is wrong with the schedule its mode resolves, else snoozes until it", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CustomSnoozeDialog, {});
      s.shared(I18n, { locale: "en" })
        .send(CustomSnoozeDialogMessage.PickedMode({ mode: "duration" }))
        .send(CustomSnoozeDialogMessage.UpdatedAmount({ value: 0 }))
        .send(CustomSnoozeDialogMessage.Submitted())
        .expectExact(ResolveCustomSnooze)
        .resolve(
          ResolveCustomSnooze,
          CustomSnoozeDialogMessage.ResolvedSnooze({ snoozedUntil: null }),
        );
      assert.strictEqual(s.model.error, "duration");

      s.send(CustomSnoozeDialogMessage.UpdatedAmount({ value: 3 }));
      assert.isNull(s.model.error);
      s.send(CustomSnoozeDialogMessage.Submitted())
        .resolve(
          ResolveCustomSnooze,
          CustomSnoozeDialogMessage.ResolvedSnooze({ snoozedUntil: "2026-12-03T15:00:00.000Z" }),
        )
        .emitted(CustomSnoozeDialogEvents.Snoozed({ snoozedUntil: "2026-12-03T15:00:00.000Z" }));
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
