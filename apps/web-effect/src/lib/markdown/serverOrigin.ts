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

/**
 * Whether the thread's host opens Windows drive paths (`C:/x`); false only when the host says it
 * cannot, where a drive path in code names a file on another machine.
 */
export const MarkdownWindowsDrivePaths = Html.component({
  name: "MarkdownWindowsDrivePaths",
  props: Schema.Struct({ windowsDrivePaths: Schema.NullOr(Schema.Boolean) }),
  model: Schema.Null,
  message: Schema.Never,
  shares: {
    value: ({ props }) => props.windowsDrivePaths,
    schema: Schema.NullOr(Schema.Boolean),
  },
}).make({
  init: () => null,
  update: ($) => $.model,
});
