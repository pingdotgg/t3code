import {
  ChatAttachmentId,
  LAN_GROUP_INLINE_IMAGE_TYPES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatImageAttachment,
  type LanGroupAttachment,
  type LanGroupId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { createDeterministicAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { LanGroupUplink } from "../ports/LanGroupUplink.ts";

const INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set(LAN_GROUP_INLINE_IMAGE_TYPES);

export interface JobThreadAttachments {
  /** Images, stored as the thread's own attachments for the message. */
  readonly images: ReadonlyArray<ChatImageAttachment>;
  /** Everything else, and images that could not be fetched: the message only names them. */
  readonly named: ReadonlyArray<LanGroupAttachment>;
}

/**
 * A group's files for a message into a job's thread: images are fetched from the group and stored
 * as the thread's attachments, once per job and file, so a repeated message reuses them.
 */
export class LanGroupAiAttachments extends Context.Service<
  LanGroupAiAttachments,
  {
    readonly forThread: (input: {
      readonly groupId: LanGroupId;
      readonly jobId: string;
      readonly threadId: ThreadId;
      readonly attachments: ReadonlyArray<LanGroupAttachment>;
    }) => Effect.Effect<JobThreadAttachments>;
  }
>()("t3/lanGroup/ai/attachments/LanGroupAiAttachments") {}

export const layer = Layer.effect(
  LanGroupAiAttachments,
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const uplink = yield* LanGroupUplink;

    const storeImage = Effect.fn("LanGroupAiAttachments.storeImage")(function* (
      groupId: LanGroupId,
      jobId: string,
      threadId: ThreadId,
      attachment: LanGroupAttachment,
    ) {
      const id = createDeterministicAttachmentId(threadId, `${jobId}:${attachment.id}`);
      if (id === null) return null;
      const image: ChatImageAttachment = {
        type: "image",
        id: ChatAttachmentId.make(id),
        name: attachment.name.slice(0, 255),
        mimeType: attachment.mimeType,
        sizeBytes: attachment.bytes,
      };
      const path = resolveAttachmentPath({ attachmentsDir, attachment: image });
      if (path === null) return null;
      if (yield* fileSystem.exists(path)) return image;
      const { data } = yield* uplink.fetchAttachment(groupId, attachment.id);
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
      yield* fileSystem.writeFile(path, data);
      return { ...image, sizeBytes: data.byteLength };
    });

    const forThread = Effect.fn("LanGroupAiAttachments.forThread")(function* (input: {
      readonly groupId: LanGroupId;
      readonly jobId: string;
      readonly threadId: ThreadId;
      readonly attachments: ReadonlyArray<LanGroupAttachment>;
    }) {
      const images: Array<ChatImageAttachment> = [];
      const named: Array<LanGroupAttachment> = [];
      for (const attachment of input.attachments) {
        const image =
          INLINE_IMAGE_TYPES.has(attachment.mimeType.toLowerCase()) &&
          attachment.bytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
            ? yield* storeImage(input.groupId, input.jobId, input.threadId, attachment).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("LAN group image not passed to the AI", {
                    attachmentId: attachment.id,
                    cause,
                  }).pipe(Effect.as(null)),
                ),
              )
            : null;
        if (image === null) named.push(attachment);
        else images.push(image);
      }
      return { images, named } satisfies JobThreadAttachments;
    });

    return LanGroupAiAttachments.of({ forThread });
  }),
);
