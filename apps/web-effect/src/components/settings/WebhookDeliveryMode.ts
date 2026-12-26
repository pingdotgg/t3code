import * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { GetCloudLinkState } from "../cloud/t3ConnectCommands.ts";

/** apps/web's WebhookDeliveryMode: whether T3 Connect holds the primary's webhooks while offline. */
export const WebhookDeliveryMode = Html.component({
  name: "WebhookDeliveryMode",
  props: Schema.Struct({ environmentId: EnvironmentId }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { i18n: I18n },
  queries: {
    linkState: {
      query: GetCloudLinkState,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => {
      const m = messagesFor(h.reads.i18n.locale);
      const state = Option.getOrNull(AsyncResult.value(h.queries.linkState));
      if (state === null) return h.span.class("hidden");
      return h.p.class("text-xs text-muted-foreground").children(
        state.holdWebhooksWhileOffline
          ? m(msg("Held for up to 24 hours while this environment is offline. "))
          : m(msg("Forwarded live. Requests fail while this environment is offline. ")),
        h.a
          .attr("href", "/settings/access")
          .class("underline underline-offset-2")
          .children(m(msg("Change in Sharing & access"))),
      );
    },
  })
  .pipe(Component.provide([GetCloudLinkState.layer]));
