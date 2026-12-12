import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { UiAtom } from "effect/ui";

import { ImageRef } from "../../domain/thread/timeline.ts";
import type { UploadedAttachment } from "../../model.ts";

/** A message queued behind the running turn whose dispatch the server has not answered yet. */
export const PendingQueuedSend = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  images: Schema.Array(ImageRef),
  files: Schema.Array(Schema.String),
  /**
   * apps/web's held send: a message waiting for its uploads, which the timeline shows as sent
   * (with these local pictures) rather than queued.
   */
  held: Schema.optional(Schema.Boolean),
  previews: Schema.optional(Schema.Array(Schema.String)),
});
export type PendingQueuedSend = typeof PendingQueuedSend.Type;

const pendingAtom = Atom.family((_key: string) =>
  Atom.make<ReadonlyArray<PendingQueuedSend>>([]).pipe(Atom.keepAlive),
);

/**
 * apps/web's optimistic `queued_turn` messages: queued sends still on their way, by the composer's
 * thread key, which the thread's queue shows as "Saving" rows. The send Command adds its entry and
 * takes it out when the dispatch ends, so a failed send rolls its row back.
 */
export const PendingQueuedSends = UiAtom.family(pendingAtom, {
  name: "PendingQueuedSends",
  schema: Schema.Array(PendingQueuedSend),
});

/** The thread's key, as the composer keeps its drafts. */
export const pendingQueuedKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  threadKey({ environmentId, threadId });

export const pendingQueuedSendOf = (
  id: string,
  text: string,
  attachments: ReadonlyArray<UploadedAttachment>,
): PendingQueuedSend => ({
  id,
  text,
  images: attachments.flatMap((attachment) =>
    attachment.type === "image"
      ? [{ attachmentId: attachment.id, name: attachment.name, sizeBytes: attachment.sizeBytes }]
      : [],
  ),
  files: attachments.flatMap((attachment) =>
    attachment.type === "image" ? [] : [attachment.name],
  ),
});
