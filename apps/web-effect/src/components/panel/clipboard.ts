import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { ClipboardUnavailableError, writeClipboardText } from "../../lib/clipboardText.ts";

const isClipboardUnavailable = Schema.is(ClipboardUnavailableError);

export const CopyText = Command.make("CopyText", { args: { text: Schema.String } }, ({ text }) =>
  Effect.sync(() => {
    void writeClipboardText(text).catch(() => undefined);
    return Component.noop;
  }),
);

/** Copies `text`; the result is the sentence explaining a refused copy, or null once copied. */
export const CopyTextReportingFailure = Command.make(
  "CopyTextReportingFailure",
  { args: { text: Schema.String } },
  ({ text }) =>
    Effect.tryPromise({
      try: () => writeClipboardText(text),
      // apps/web's ClipboardApiUnavailableError and ClipboardWriteError sentences.
      catch: (cause) =>
        isClipboardUnavailable(cause)
          ? msg("Clipboard API is unavailable while copying text.")
          : msg("Failed to copy text to the clipboard."),
    }).pipe(Effect.match({ onSuccess: () => null, onFailure: (sentence) => sentence })),
);
