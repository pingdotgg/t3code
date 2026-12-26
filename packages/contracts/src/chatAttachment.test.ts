import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ChatAttachment,
  PersistChatAttachmentsInput,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "./chatAttachment.ts";

const decodeAttachment = Schema.decodeUnknownEffect(ChatAttachment);
const encodeAttachment = Schema.encodeEffect(ChatAttachment);

it.effect("tolerates attachment types from newer builds", () =>
  Effect.gen(function* () {
    const attachment = yield* decodeAttachment({
      type: "somethingnew",
      id: "thread-1-00000000-0000-4000-8000-000000000003-glb",
      name: "scene.glb",
      mimeType: "model/gltf-binary",
      sizeBytes: 12,
    });
    assert.strictEqual(attachment.type, "somethingnew");
  }),
);

it.effect("writes a file past the usual cap in a form older readers accept", () =>
  Effect.gen(function* () {
    const sizeBytes = 300 * 1024 * 1024;
    const file = {
      type: "file" as const,
      id: "thread-1-00000000-0000-4000-8000-000000000004-mp4",
      name: "recording.mp4",
      mimeType: "video/mp4",
      sizeBytes,
    };
    const wire = yield* encodeAttachment(file);
    // Older readers reject the whole thread when `sizeBytes` is past the cap they know.
    assert.deepStrictEqual(wire, {
      ...file,
      sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      fullSizeBytes: sizeBytes,
    });
    assert.deepStrictEqual(yield* decodeAttachment(wire), file);
  }),
);

it.effect("rejects persisting more attachments than one message can hold", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeUnknownEffect(PersistChatAttachmentsInput);
    const input = (count: number) => ({
      threadId: "thread-1",
      messageId: "message-1",
      attachments: Array.from({ length: count }, (_, index) => ({
        type: "image",
        name: `shot-${index}.png`,
        mimeType: "image/png",
        sizeBytes: 1,
        dataUrl: "data:image/png;base64,AA==",
      })),
    });
    yield* decode(input(PROVIDER_SEND_TURN_MAX_ATTACHMENTS));
    const error = yield* Effect.flip(decode(input(PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1)));
    assert.strictEqual(error._tag, "SchemaError");
  }),
);
