import { WS_METHODS } from "@t3tools/contracts";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

type HeldBytes = string | Uint8Array<ArrayBuffer>;

/** Files the server takes and serves. */
export interface AttachmentsOptions {
  /**
   * Attachments the server holds, by id, served from their asset URLs; an Effect stands for a
   * read that takes time. None unless set.
   */
  readonly held?: Readonly<Record<string, HeldBytes | Effect.Effect<HeldBytes>>>;
  /** The status the upload endpoint answers each upload with; 200 unless set. */
  readonly upload?: (attachmentId: string) => Effect.Effect<number>;
}

/**
 * Uploads as the server takes them (an upload URL, then the bytes), and the asset URLs it serves
 * held attachments from.
 */
export const install = (ctx: ServerContext, options: AttachmentsOptions = {}) => {
  const uploadPrefix = `upload-${ctx.idPrefix}`;
  let uploadCount = 0;
  answer(ctx.host, WS_METHODS.attachmentsCreateUploadUrl, () => {
    uploadCount += 1;
    const attachmentId = `${uploadPrefix}-${uploadCount}`;
    return {
      attachmentId,
      relativeUrl: `/api/attachments/upload/${attachmentId}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
  });
  const uploads: Array<{
    readonly attachmentId: string;
    readonly contentType: string | null;
    readonly size: number;
  }> = [];
  const uploadReply = options.upload ?? (() => Effect.succeed(200));
  ctx.host.setHttpPatternHandler(
    "attachment-uploads",
    (pathname) => pathname.startsWith("/api/attachments/upload/"),
    ({ url, headers }) => {
      const attachmentId = url.pathname.slice("/api/attachments/upload/".length);
      uploads.push({
        attachmentId,
        contentType: headers.get("content-type"),
        size: Number(headers.get("content-length") ?? 0),
      });
      return Effect.map(uploadReply(attachmentId), (status) => new Response(null, { status }));
    },
  );
  answer(ctx.host, WS_METHODS.assetsCreateUrl, ({ resource }) => ({
    relativeUrl: `/api/assets/token/${resource._tag === "attachment" ? resource.attachmentId : "asset"}`,
    expiresAt: Number.MAX_SAFE_INTEGER,
  }));
  const deleted = answer(ctx.host, WS_METHODS.attachmentsDelete, () => undefined);
  const assetReads: Array<string> = [];
  ctx.host.setHttpPatternHandler(
    "attachment-assets",
    (pathname) => pathname.startsWith("/api/assets/token/"),
    ({ url }) => {
      const id = decodeURIComponent(url.pathname.slice("/api/assets/token/".length));
      assetReads.push(id);
      const held = options.held?.[id];
      if (held === undefined) {
        ctx.miss(`asset of attachment ${id}, which the server does not hold`);
        return Effect.succeed(new Response("not found", { status: 404 }));
      }
      return Effect.map(
        Effect.isEffect(held) ? held : Effect.succeed(held),
        (body) => new Response(body),
      );
    },
  );

  return { uploads, deleted, assetReads };
};

export type FakeAttachments = ReturnType<typeof install>;
