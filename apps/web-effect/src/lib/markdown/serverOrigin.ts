import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";

const CONFIGURED_HOSTED_APP_URL =
  import.meta.env.VITE_HOSTED_APP_URL?.trim() || DEFAULT_HOSTED_APP_URL;

/** apps/web threadLinkOrigins: this page's, the hosted app's, and the message's server's. */
export const threadLinkOrigins = (serverOrigin?: string | undefined) => [
  typeof window === "undefined" ? "" : window.location.origin,
  CONFIGURED_HOSTED_APP_URL,
  ...(serverOrigin === undefined ? [] : [serverOrigin]),
];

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
 * What the thread's host says about paths, which every chat markdown under it reads: whether it
 * opens Windows drive paths (false only when it says it cannot, where a drive path in code names a
 * file on another machine), and the home folder its `~/` links name.
 */
export const MarkdownHostPaths = Html.component({
  name: "MarkdownHostPaths",
  props: Schema.Struct({
    windowsDrivePaths: Schema.NullOr(Schema.Boolean),
    homeDirectory: Schema.NullOr(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  shares: {
    value: ({ props }) => props,
    schema: Schema.Struct({
      windowsDrivePaths: Schema.NullOr(Schema.Boolean),
      homeDirectory: Schema.NullOr(Schema.String),
    }),
  },
}).make({
  init: () => null,
  update: ($) => $.model,
});
