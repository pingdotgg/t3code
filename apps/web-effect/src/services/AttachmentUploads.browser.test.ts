import { AssetAttachmentNotFoundError } from "@t3tools/contracts/assets";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { readVoiceRecording, saveVoiceRecording } from "../lib/voiceRecordingStore.ts";
import { AttachmentUploads } from "./AttachmentUploads.ts";
import { makeBrowserApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../../testkit/PlayApp.ts";

const environmentId = PRIMARY_ENVIRONMENT_ID;

it.effect("re-uploads an expired voice recording from its saved bytes at send", () =>
  Effect.gen(function* () {
    const bytes = new File([new Uint8Array([1, 2, 3])], "recording-1.wav", {
      type: "audio/wav",
    });
    saveVoiceRecording(bytes);
    assert.strictEqual(
      (yield* Effect.promise(() => readVoiceRecording({ name: bytes.name, sizeBytes: 3 })))?.size,
      3,
    );
    const uploads = yield* AttachmentUploads;
    const recording = {
      id: "pending-expired-wav",
      type: "file",
      name: bytes.name,
      mimeType: bytes.type,
      sizeBytes: bytes.size,
    } as const;
    const renamed = yield* uploads.prepareSend(environmentId, [recording]);
    const sent = (yield* PlayServers).primary.attachments.uploads;
    assert.deepStrictEqual([renamed.get(recording.id), sent.length], [sent[0]?.attachmentId, 1]);

    // An expired file with no saved bytes still asks to be attached again.
    const error = yield* uploads
      .prepareSend(environmentId, [{ ...recording, id: "pending-other", name: "notes.txt" }])
      .pipe(Effect.flip);
    assert.include(error.message, "expired");
  }).pipe(
    // The server no longer holds any attachment.
    Effect.provide(
      makeBrowserApp({
        primary: {
          answers: {
            [WS_METHODS.assetsCreateUrl]: ({ resource }) =>
              Effect.fail(new AssetAttachmentNotFoundError({ resource })),
          },
        },
      }),
    ),
    Effect.scoped,
  ),
);
