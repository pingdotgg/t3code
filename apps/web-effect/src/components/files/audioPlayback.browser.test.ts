import { expect, it } from "vite-plus/test";

import { browserCanPlayAudio } from "./audioPlayback.ts";

it.each([
  [{ name: "voice.wav", mimeType: "audio/wave" }, true],
  [{ name: "voice.wav", mimeType: "audio/wav" }, true],
  [{ name: "voice.mp3" }, true],
  [{ name: "voice.aiff" }, false],
  [{ name: "voice", mimeType: "audio/x-unknown-codec" }, false],
])("decides whether %j plays, as apps/web's browserCanPlayAudio", (file, playable) => {
  expect(browserCanPlayAudio(file)).toBe(playable);
});
