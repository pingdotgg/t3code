import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { type MicrophoneInterruption, watchRecording } from "./Microphone.ts";

const mutedTrack = () =>
  Object.assign(new EventTarget(), {
    muted: true,
    readyState: "live",
  }) as unknown as MediaStreamTrack;

it.each([
  [true, []],
  [false, ["microphone-disconnected"]],
])(
  "a track flagged muted fails the recording only once it has gone quiet: sound=%s, as apps/web (#66148)",
  (heard, expected) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const track = mutedTrack();
    const context = Object.assign(new EventTarget(), { state: "running" as const });
    const interruptions: Array<MicrophoneInterruption> = [];
    const watch = watchRecording(
      { getTracks: () => [track] },
      context,
      () => heard,
      (interruption) => interruptions.push(interruption),
    );
    onTestFinished(() => watch.abort());
    vi.advanceTimersByTime(5_000);
    expect(interruptions).toEqual(expected);
  },
);
