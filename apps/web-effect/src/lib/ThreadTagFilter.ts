import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";

import { TagFilter } from "../model.ts";

/**
 * apps/web's useHiddenThreadKeys and useAnyEnvironmentHiding for lists App does not build, such
 * as an issue's or pull request's linked threads. Null, the default, while no filter is on.
 */
export const ThreadTagFilter = Html.component({
  name: "ThreadTagFilter",
  props: Schema.Struct({ filter: Schema.optional(Schema.NullOr(TagFilter)) }),
  model: Schema.Null,
  message: Schema.Never,
  shares: {
    value: ({ props }) => ({ filter: props.filter ?? null }),
    schema: Schema.Struct({ filter: Schema.NullOr(TagFilter) }),
  },
}).make({
  init: () => null,
  update: ($) => $.model,
});
