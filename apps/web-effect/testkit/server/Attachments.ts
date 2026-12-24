import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";

import { type ServerContext, raw } from "./Context.ts";

type HeldBytes = string | Uint8Array<ArrayBuffer>;

/** Files the server takes and serves. */
export interface AttachmentsOptions {
  /**
   * Attachments the server holds, by id, and workspace files by path, served from their asset
   * URLs; an Effect stands for a read that takes time. None unless set.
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
  const uploadReply = options.upload ?? (() => Effect.succeed(200));
  const uploadRequests = ctx.route(
    "/api/attachments/upload/:attachmentId",
    ({ params: { attachmentId = "" } }) =>
      Effect.map(uploadReply(attachmentId), (status) => raw(null, { status })),
  );
  /** What each upload sent, as the server read it. */
  const uploads = () =>
    uploadRequests.map(({ params, headers }) => ({
      attachmentId: params.attachmentId ?? "",
      contentType: headers.get("content-type"),
      size: Number(headers.get("content-length") ?? 0),
    }));
  answer(ctx.host, WS_METHODS.assetsCreateUrl, ({ resource }) => {
    const id =
      resource._tag === "attachment"
        ? resource.attachmentId
        : resource._tag === "workspace-file" ||
            resource._tag === "media-file" ||
            resource._tag === "draft-workspace-file"
          ? resource.path
          : "asset";
    return {
      relativeUrl: `/api/assets/token/${encodeURIComponent(id)}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
  });
  const deleted = answer(ctx.host, WS_METHODS.attachmentsDelete, () => undefined);
  const assetRequests = ctx.route("/api/assets/token/:id", ({ params: { id = "" } }) => {
    const held = options.held?.[id];
    if (held === undefined) {
      ctx.miss(`asset of attachment ${id}, which the server does not hold`);
      return Effect.succeed(raw("not found", { status: 404 }));
    }
    return Effect.map(Effect.isEffect(held) ? held : Effect.succeed(held), (body) => raw(body));
  });
  /** The attachments whose assets the page read, in order. */
  const assetReads = () => assetRequests.map(({ params }) => params.id ?? "");

  return {
    get uploads() {
      return uploads();
    },
    deleted,
    get assetReads() {
      return assetReads();
    },
  };
};

export type FakeAttachments = ReturnType<typeof install>;
