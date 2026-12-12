import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { RenameField, RenameFieldEvents, RenameFieldMessage } from "./TabStrip.ts";

const props = { value: "Tab a", label: "Rename tab" };

describe("TabStrip rename field", () => {
  it.effect("takes focus with its text selected when it appears", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(RenameField, props);
      s.expectExact(HtmlCommand.Focus, HtmlCommand.Select)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .expectNone();
    }),
  );

  it.effect("reports typing, Enter, Escape and blur to the strip's caller", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(RenameField, props);
      s.resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .send(RenameFieldMessage.TypedName({ value: "Logs" }))
        .emitted(RenameFieldEvents.Typed({ value: "Logs" }))
        .send(RenameFieldMessage.PressedEnter())
        .emitted(RenameFieldEvents.Committed())
        .send(RenameFieldMessage.PressedEscape())
        .emitted(RenameFieldEvents.Cancelled())
        .send(RenameFieldMessage.BlurredField())
        .emitted(RenameFieldEvents.Committed());
    }),
  );
});
