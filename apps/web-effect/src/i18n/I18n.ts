import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";

import { DEFAULT_LOCALE } from "./messages.ts";

/**
 * Owns the UI language for everything App renders. A component that shows copy declares
 * `reads: { i18n: I18n }` and resolves with `messagesFor(h.reads.i18n.locale)`; a language
 * switch re-renders exactly those readers. App sets `locale` only once its catalog has loaded.
 */
export const I18n = Html.component({
  name: "I18n",
  props: Schema.Struct({ locale: Schema.optional(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
  shares: {
    value: ({ props }) => ({ locale: props.locale ?? DEFAULT_LOCALE }),
    schema: Schema.Struct({ locale: Schema.String }),
  },
}).make({
  init: () => null,
  update: ($) => $.model,
});
