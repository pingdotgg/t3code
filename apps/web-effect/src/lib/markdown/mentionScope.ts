import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";

import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { LiveSkillMentions } from "../../queries/LiveSkillMentions.ts";
import { MarkdownMentionCatalog, markdownMentionsOf } from "./mentions.ts";

/**
 * apps/web's ChatMarkdown with an `environmentId`: model mentions in the markdown under it chip by
 * that environment's models, and with a `provider`, its skills for `cwd` (ChatView's
 * timelineSkills). For a panel or page that has no catalog above it.
 */
export const MarkdownMentionScope = Html.component({
  name: "MarkdownMentionScope",
  props: Schema.Struct({
    environmentId: EnvironmentId,
    provider: Schema.optional(ProviderInstanceId),
    cwd: Schema.optional(Schema.String),
    /** False while its thread stays mounted but hidden: its streams stop until it shows again. */
    onScreen: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Null,
  message: Schema.Never,
  slots: ["content"],
  queries: {
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.onScreen === false ? undefined : { environmentId: props.environmentId },
      restore: false,
    },
    skillMentions: {
      query: LiveSkillMentions,
      args: ({ props }) =>
        props.onScreen === false || props.provider === undefined
          ? undefined
          : { environmentId: props.environmentId },
      restore: false,
    },
  },
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      MarkdownMentionCatalog(h, {
        key: "mentions",
        props: {
          mentions: markdownMentionsOf(
            Option.getOrNull(AsyncResult.value(h.queries.config)),
            h.props.provider,
            h.props.cwd ?? "",
            Option.getOrUndefined(AsyncResult.value(h.queries.skillMentions)),
          ),
        },
        view: () => h.slots.content,
      }),
  })
  .pipe(Component.provide(LiveSkillMentions.layer));
