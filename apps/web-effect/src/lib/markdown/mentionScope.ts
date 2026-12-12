import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { MarkdownMentionCatalog, markdownMentionsOf } from "./mentions.ts";

/**
 * apps/web's ChatMarkdown with an `environmentId` and no skills: model mentions in the markdown
 * under it chip by that environment's models. For a panel or page that has no catalog above it.
 */
export const MarkdownMentionScope = Html.component({
  name: "MarkdownMentionScope",
  props: Schema.Struct({ environmentId: EnvironmentId }),
  model: Schema.Null,
  message: Schema.Never,
  slots: ["content"],
  queries: {
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    MarkdownMentionCatalog(h, {
      key: "mentions",
      props: {
        mentions: markdownMentionsOf(
          Option.getOrNull(AsyncResult.value(h.queries.config)),
          undefined,
          "",
        ),
      },
      view: () => h.slots.content,
    }),
});
