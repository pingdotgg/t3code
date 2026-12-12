import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { DataSelectComponent, DataSelectEvents, DataSelectMessage } from "./DataSelect.ts";

const props = {
  label: "Compact idle threads",
  value: "onReturn",
  choices: [
    { value: "onReturn", label: "When you return" },
    { value: "off", label: "Never", disabled: true },
  ],
};

describe("DataSelect", () => {
  it.effect("a disabled choice can't be picked, as apps/web's disabled SelectItem", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(DataSelectComponent, props);
      // An unacknowledged event fails the next step, so the disabled pick emitted nothing.
      s.send(DataSelectMessage.RequestedOpenSelect())
        .send(DataSelectMessage.PickedSelectChoice({ value: "off" }))
        .send(DataSelectMessage.PickedSelectChoice({ value: "onReturn" }))
        .emitted(DataSelectEvents.Picked({ value: "onReturn" }));
    }),
  );
});
