import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { encodeSpeechWav } from "@t3tools/shared/speech";
import { voicePeaks } from "../composer/voiceRawAudio.ts";
import { ObserveInView } from "./MarkdownAudio.ts";
import { DriveVoiceNote, VoiceNote, VoiceNoteEvents } from "./VoiceNote.ts";

// A 3.5 second recording, as the composer stages it.
const props = {
  src: "blob:http://localhost/voice",
  name: "recording-1765000000000.wav",
  seconds: 3.5,
  variant: "draft",
  openable: "true",
  unavailable: "false",
  locale: "",
} as const;

const drive = (playing: boolean, seekTo = 0, seeks = 0) =>
  DriveVoiceNote({ name: props.name, seconds: props.seconds, playing, seekTo, seeks });

it.effect("a voice note plays in place with its waveform and the time left, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(VoiceNote, props);
    s.expect(Locator.tag("audio"))
      .toBeAbsent()
      // Before it loads, it reads the length its size gives.
      .expect(Locator.text("0:04"))
      .toExist()
      .expect(HtmlLocator.role("button", { name: "Play recording" }))
      .toBeDisabled()
      .expectMount(ObserveInView({}))
      .mounted(ObserveInView, "visible")
      .emitted(VoiceNoteEvents.RequestedVoiceSource())
      .expect(HtmlLocator.label(props.name))
      .toHaveAttribute("src", props.src)
      .expectMount(drive(false))
      .mounted(DriveVoiceNote, { _tag: "ready", duration: 3.5 })
      .mounted(DriveVoiceNote, { _tag: "peaks", peaks: [1, 0.5] })
      .click(HtmlLocator.role("button", { name: "Play recording" }))
      .expectMount(drive(true))
      .mounted(DriveVoiceNote, { _tag: "playing", playing: true })
      .mounted(DriveVoiceNote, { _tag: "time", elapsed: 1.5 })
      .expect(Locator.text("0:02"))
      .toExist()
      .click(HtmlLocator.role("button", { name: "Pause recording" }))
      .expectMount(drive(false))
      .type(HtmlLocator.label("Recording playback position"), "3")
      .expectMount(drive(false, 3, 1))
      .click(HtmlLocator.role("button", { name: "Audio preview" }))
      .emitted(VoiceNoteEvents.RequestedVoiceOpen())
      .click(HtmlLocator.role("button", { name: "Discard recording" }))
      .emitted(VoiceNoteEvents.RequestedVoiceRemove());
  }),
);

it.effect("a sent voice note its host can't mint a URL for is unavailable and opens the file", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(VoiceNote, {
      ...props,
      src: "",
      variant: "bubble",
      unavailable: "true",
    });
    s.expectMount(ObserveInView({}))
      .expect(Locator.text("Unavailable"))
      .toExist()
      .expect(HtmlLocator.role("button", { name: "Discard recording" }))
      .toBeAbsent()
      .click(
        HtmlLocator.role("button", { name: "Audio unavailable. Open the file or retry playback." }),
      )
      .emitted(VoiceNoteEvents.RequestedVoiceOpen());
  }),
);

it("a recording's waveform is each bar's share of the loudest bar's energy", () => {
  const samples = new Float32Array(36 * 100);
  samples.fill(0.5, 0, 100);
  samples.fill(0.25, 100, 200);
  const peaks = voicePeaks(encodeSpeechWav(samples));
  assert.strictEqual(peaks.length, 36);
  assert.strictEqual(peaks[0], 1);
  assert.closeTo(peaks[1] ?? 0, 0.5, 0.01);
  assert.strictEqual(peaks[2], 0);
});
