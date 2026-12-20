import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AtomRegistry } from "effect/reactivity";

import { readVoiceRecording, saveVoiceRecording } from "../lib/voiceRecordingStore.ts";
import { AttachmentUploads } from "./AttachmentUploads.ts";
import { makeMemory } from "./AttachmentUploads.test-fixtures.ts";

const environmentId = EnvironmentId.make("studio");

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
    assert.strictEqual(renamed.get(recording.id), "memory-upload-1");

    // An expired file with no saved bytes still asks to be attached again.
    const error = yield* uploads
      .prepareSend(environmentId, [{ ...recording, id: "pending-other", name: "notes.txt" }])
      .pipe(Effect.flip);
    assert.include(error.message, "expired");
  }).pipe(
    Effect.provide(
      makeMemory({ verify: () => Effect.succeed({ status: "missing" } as const) }).pipe(
        Layer.provide(AtomRegistry.layer),
      ),
    ),
    Effect.scoped,
  ),
);
