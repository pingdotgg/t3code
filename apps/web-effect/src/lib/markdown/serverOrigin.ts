import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

/**
 * The origin of the server a thread's messages come from, which every chat markdown under it
 * reads: a thread link on it opens inside the client, as apps/web's parseChatThreadLinkHref.
 */
export const MarkdownServerOrigin = Html.component({
  name: "MarkdownServerOrigin",
  props: Schema.Struct({ origin: Schema.NullOr(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
  shares: {
    value: ({ props }) => props.origin,
    schema: Schema.NullOr(Schema.String),
  },
}).make({
  init: () => null,
  update: ($) => $.model,
});
