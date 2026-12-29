import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";
import {
  ChatAttachment,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "./chatAttachment.ts";
import { ProviderSendTurnInput } from "./provider.ts";

const decodeAttachment = Schema.decodeUnknownEffect(ChatAttachment);
const encodeAttachment = Schema.encodeEffect(ChatAttachment);
const decodeSendTurnInput = Schema.decodeUnknownEffect(ProviderSendTurnInput);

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

it.effect("does not count file-type image attachments toward the 80 MiB inline image limit", () =>
  Effect.gen(function* () {
    const fileImage = (sizeBytes: number) => ({
      type: "file" as const,
      sizeBytes,
    });
    const inlineImage = (sizeBytes = PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) => ({
      type: "image" as const,
      sizeBytes,
    });

    assert.strictEqual(
      getProviderAttachmentLimitError([fileImage(45 * 1024 * 1024), fileImage(45 * 1024 * 1024)]),
      undefined,
    );
    assert.strictEqual(
      getProviderAttachmentLimitError([
        ...Array.from({ length: 8 }, () => inlineImage()),
        fileImage(90 * 1024 * 1024),
      ]),
      undefined,
    );
    assert.strictEqual(
      getProviderAttachmentLimitError(Array.from({ length: 9 }, () => inlineImage())),
      "Images can total up to 80 MiB per message or question response. Use smaller images or send fewer at once.",
    );
    assert.strictEqual(
      getProviderAttachmentLimitError(
        Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1 }, () => fileImage(1)),
      ),
      `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message or question response.`,
    );

    const decoded = yield* decodeSendTurnInput({
      threadId: ThreadId.make("thread-1"),
      input: "Inspect the large PNG",
      attachments: [
        {
          type: "file",
          id: "thread-1-00000000-0000-4000-8000-000000000005-png",
          name: "render.png",
          mimeType: "image/png",
          sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
          fullSizeBytes: 90 * 1024 * 1024,
        },
      ],
    });
    assert.strictEqual(decoded.attachments?.[0]?.sizeBytes, 90 * 1024 * 1024);
  }),
);
