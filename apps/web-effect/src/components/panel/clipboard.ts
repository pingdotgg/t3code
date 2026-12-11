import { Command, Component } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { writeClipboardText } from "../../lib/clipboardText.ts";

export const CopyText = Command.make("CopyText", { args: { text: Schema.String } }, ({ text }) =>
  Effect.sync(() => {
    void writeClipboardText(text).catch(() => undefined);
    return Component.noop;
  }),
);
