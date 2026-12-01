import { Command, Component } from "@effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const CopyText = Command.make("CopyText", { args: { text: Schema.String } }, ({ text }) =>
  Effect.sync(() => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }
    return Component.noop;
  }),
);
