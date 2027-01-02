import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Story from "effect/ui/testing/Story";
import { assert, it } from "@effect/vitest";

import {
  AttachAttachmentFile,
  AttachmentPreviewMessage,
  AttachmentPreviewNoDeps,
} from "./AttachmentPreview.ts";

const attachment = {
  attachmentId: "att-1",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 2_048,
};
const threadId = ThreadId.make("thread-1");

it("Add to chat reads a sent file into the thread's draft while a composer takes it", () => {
  const s = Story.start(AttachmentPreviewNoDeps, {
    attachment,
    theme: "dark",
    localUrl: "blob:shot",
    attachTo: threadId,
  });
  // No composer takes previewed files yet, so nothing is offered or read.
  s.send(AttachmentPreviewMessage.PressedAddToChat())
    .send(AttachmentPreviewMessage.ChangedAttachable({ attachable: true }))
    .send(AttachmentPreviewMessage.PressedAddToChat())
    .expectExact(AttachAttachmentFile.make({ threadId, attachment }));
  // The button stays disabled while the file is read.
  assert.strictEqual(s.current.model.attaching, true);
  s.resolve(AttachAttachmentFile, AttachmentPreviewMessage.FinishedAddToChat());
  assert.strictEqual(s.current.model.attaching, false);
});
