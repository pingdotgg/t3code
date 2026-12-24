import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { AssetResource } from "@t3tools/contracts/assets";
import { EnvironmentId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GUEST_ATTACHMENT_ROUTE, GUEST_SHARE_PARAM } from "@t3tools/contracts/guestShare";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ImageRef } from "../../domain/thread/timeline.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";

/** The guest page reads a sent attachment through its share. */
export const guestAttachmentUrl = (guestShareId: GuestShareId, attachmentId: string) =>
  `${GUEST_ATTACHMENT_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(guestShareId)}&id=${encodeURIComponent(attachmentId)}`;

/** A sent attachment's URL: the guest page's share route, or a freshly minted asset URL. */
export const attachmentUrl = (
  api: ThreadApi.ThreadApi["Service"],
  attachment: { readonly attachmentId: string; readonly name: string },
  guestShareId: GuestShareId | null,
  disposition: "inline" | "attachment",
) =>
  guestShareId !== null
    ? Effect.succeed(guestAttachmentUrl(guestShareId, attachment.attachmentId))
    : api.assetUrl({
        _tag: "attachment",
        attachmentId: attachment.attachmentId,
        fileName: attachment.name,
        disposition,
      });

/** apps/web buildExpandedImagePreview: a message's media in the lightbox, opened at `index`. */
export class ExpandImages extends Command.Service<ExpandImages>()("t3/thread/ExpandImages", {
  args: {
    images: Schema.Array(ImageRef),
    index: Schema.Number,
    guestShareId: Schema.NullOr(GuestShareId),
    /** A video opens in the lightbox's player. */
    kind: Schema.optional(Schema.Literals(["image", "video"])),
    /** The lightbox's `attachTo`: shown from this thread's timeline. */
    attachTo: Schema.optional(ThreadId),
    /** apps/web's video `asset`: what the lightbox's media actions mint afresh. */
    videoAsset: Schema.optional(
      Schema.Struct({ environmentId: EnvironmentId, resource: AssetResource }),
    ),
  },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      const lightbox = yield* ImageLightbox;
      return ({ images, index, guestShareId, kind = "image", attachTo, videoAsset }) =>
        Effect.forEach(
          images,
          (image) => attachmentUrl(api, image, guestShareId, "inline").pipe(Effect.option),
          { concurrency: "unbounded" },
        ).pipe(
          Effect.flatMap((urls) =>
            lightbox.show({
              items: images.map((image, at) => ({
                src: Option.getOrNull(urls[at] ?? Option.none()),
                name: image.name,
                kind,
                remote: false,
                ...(kind === "video" && videoAsset !== undefined ? { asset: videoAsset } : {}),
              })),
              index,
              ...(attachTo === undefined ? {} : { attachTo }),
            }),
          ),
          Effect.as(Component.noop),
        );
    }),
  );
}

/**
 * A sent file, downloaded, or opened in a new tab where there is no right panel to preview it in
 * (the guest page).
 */
export class OpenAttachment extends Command.Service<OpenAttachment>()("t3/thread/OpenAttachment", {
  args: {
    attachmentId: Schema.String,
    name: Schema.String,
    download: Schema.Boolean,
    guestShareId: Schema.NullOr(GuestShareId),
  },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ attachmentId, name, download, guestShareId }) =>
        attachmentUrl(
          api,
          { attachmentId, name },
          guestShareId,
          download ? "attachment" : "inline",
        ).pipe(
          Effect.map((url) => {
            if (!download) {
              window.open(url, "_blank", "noopener,noreferrer");
              return true;
            }
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = name;
            anchor.click();
            return true;
          }),
          Effect.orElseSucceed(() => false),
        );
    }),
  );
}
