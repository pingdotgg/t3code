import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { GUEST_ATTACHMENT_ROUTE, GUEST_SHARE_PARAM, GuestShareId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";

import * as ThreadApi from "../../services/ThreadApi.ts";
import { Skeleton } from "../../ui/index.ts";
import { ImageRef } from "../../domain/thread/timeline.ts";

const AttachmentImageMessage = UiSchema.TaggedEnum({
  SucceededResolveImage: { url: Schema.String },
  FailedResolveImage: {},
});

class ResolveImage extends Command.Service<ResolveImage>()("t3/thread/ResolveImage", {
  args: { attachmentId: Schema.String, name: Schema.String },
  success: AttachmentImageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ attachmentId, name }) =>
        api
          .assetUrl({ _tag: "attachment", attachmentId, fileName: name, disposition: "inline" })
          .pipe(
            Effect.match({
              onSuccess: (url) => AttachmentImageMessage.SucceededResolveImage({ url }),
              onFailure: () => AttachmentImageMessage.FailedResolveImage(),
            }),
          );
    }),
  );
}

/** A user message's image, loaded through a short-lived asset URL; a click opens it full size. */
export const AttachmentImage = Html.component({
  name: "AttachmentImage",
  props: Schema.Struct({ ...ImageRef.fields, guestShareId: Schema.NullOr(GuestShareId) }),
  model: Schema.Struct({ url: Schema.NullOr(Schema.String), failed: Schema.Boolean }),
  message: AttachmentImageMessage,
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: ($) =>
      $.props.guestShareId !== null
        ? $.set({
            url: `${GUEST_ATTACHMENT_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent($.props.guestShareId)}&id=${encodeURIComponent($.props.attachmentId)}`,
            failed: false,
          })
        : $.set({ url: null, failed: false }).run(
            ResolveImage.make({ attachmentId: $.props.attachmentId, name: $.props.name }),
          ),
    update: {
      SucceededResolveImage: ($, { url }) => $.evolve({ url }),
      FailedResolveImage: ($) => $.evolve({ failed: true }),
    },
    view: (h, model) =>
      model.url === null
        ? model.failed
          ? h.span
              .class(
                "inline-flex h-16 max-w-40 items-center rounded-lg border border-border px-2 text-[11px] text-muted-foreground",
              )
              .children(h.span.class("truncate").children(h.props.name))
          : Skeleton(h, { shape: "card" }).class("h-16 w-24")
        : h.a
            .attr("href", model.url)
            .attr("target", "_blank")
            .attr("rel", "noopener noreferrer")
            .attr(
              "aria-label",
              messagesFor(h.reads.i18n?.locale)(msg`Preview ${{ label: h.props.name }}`),
            )
            .class("block overflow-hidden rounded-lg border border-border")
            .children(
              h.img
                .attr("src", model.url)
                .attr("alt", h.props.name)
                .attr("loading", "lazy")
                .class("max-h-40 max-w-56 object-cover"),
            ),
  })
  .pipe(Component.provide(ResolveImage.layer));
