import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Story from "effect/ui/testing/Story";

import { MicrophoneTest, MicrophoneTestMessage } from "./CoreMicrophoneTest.ts";

const recorded = Effect.map(Story.make(MicrophoneTest, { microphoneId: "default" }), (s) =>
  s
    .send(MicrophoneTestMessage.PressedRecord())
    .send(MicrophoneTestMessage.RecordedClip({ url: "blob:clip", duration: 3 })),
);

describe("MicrophoneTest playback", () => {
  it.effect("play and pause are what the user wants, not a count of presses", () =>
    Effect.gen(function* () {
      const s = yield* recorded;
      s.send(MicrophoneTestMessage.PressedPlay());
      assert.isTrue(s.model.wantsPlaying);
      s.send(MicrophoneTestMessage.ChangedPlayback({ playing: true }));
      s.send(MicrophoneTestMessage.PressedPlay());
      assert.isFalse(s.model.wantsPlaying);
    }),
  );

  it.effect("a recording that ends by itself plays again on the next press", () =>
    Effect.gen(function* () {
      const s = yield* recorded;
      s.send(MicrophoneTestMessage.PressedPlay())
        .send(MicrophoneTestMessage.ChangedPlayback({ playing: true }))
        .send(MicrophoneTestMessage.ChangedPlayback({ playing: false }));
      assert.isFalse(s.model.wantsPlaying);
      s.send(MicrophoneTestMessage.PressedPlay());
      assert.isTrue(s.model.wantsPlaying);
    }),
  );

  it.effect("stop is a state the recorder follows, and a new take clears it", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(MicrophoneTest, { microphoneId: "default" });
      s.send(MicrophoneTestMessage.PressedRecord()).send(MicrophoneTestMessage.PressedStop());
      assert.isTrue(s.model.stopping);
      s.send(MicrophoneTestMessage.RecordedClip({ url: "blob:clip", duration: 3 })).send(
        MicrophoneTestMessage.PressedRecord(),
      );
      assert.isFalse(s.model.stopping);
    }),
  );

  it.effect("dragging the playback slider seeks the recording, as apps/web (#53875)", () =>
    Effect.gen(function* () {
      const s = yield* recorded;
      s.send(MicrophoneTestMessage.SeekedPlayback({ position: 1.5 }));
      assert.strictEqual(s.model.position, 1.5);
      assert.strictEqual(s.model.seeks, 1);
      s.send(MicrophoneTestMessage.MovedPlayback({ position: 1.6 }));
      assert.strictEqual(s.model.seeks, 1);
    }),
  );
});
