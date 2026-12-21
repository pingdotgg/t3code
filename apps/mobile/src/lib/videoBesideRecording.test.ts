import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("expo-audio", () => ({
  AudioModule: {},
  setAudioModeAsync: vi.fn(async () => {}),
  setIsAudioActiveAsync: vi.fn(async () => {}),
}));

function fakePlayer() {
  const player = {
    playing: false,
    play: vi.fn(() => {
      player.playing = true;
    }),
    pause: vi.fn(() => {
      player.playing = false;
    }),
  };
  return player;
}

// The coordinator's owner is module state; each test starts from a fresh module.
async function loadAudioSession() {
  vi.resetModules();
  return import("./audioSession");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it("keeps a video playing through a dictation on Android, while audio players wait for it to end", async () => {
  vi.stubEnv("EXPO_OS", "android");
  const session = await loadAudioSession();
  const first = fakePlayer();
  await session.createAudioPlaybackSession(first, true).play();
  const recording = session.acquireAudioSession("recording");
  expect(await session.activateAudioSession(recording)).toBe(true);
  expect(first.playing).toBe(true);

  const second = fakePlayer();
  const secondPlayback = session.createAudioPlaybackSession(second, true);
  // Native controls report playback before the JS session hears of it.
  second.play();
  secondPlayback.playingChanged(true);
  expect(second.playing).toBe(true);
  expect(first.playing).toBe(false);

  const voiceMessage = fakePlayer();
  const voiceMessagePlayback = session.createAudioPlaybackSession(voiceMessage);
  await voiceMessagePlayback.play();
  expect(voiceMessage.play).not.toHaveBeenCalled();
  expect(second.playing).toBe(true);

  await session.releaseAudioSession(recording);
  expect(second.playing).toBe(true);
  await voiceMessagePlayback.play();
  expect(voiceMessage.playing).toBe(true);
  expect(second.playing).toBe(false);
});

it("stops a video for a dictation on iOS, where both share one audio session", async () => {
  vi.stubEnv("EXPO_OS", "ios");
  const session = await loadAudioSession();
  const video = fakePlayer();
  const playback = session.createAudioPlaybackSession(video, true);
  await playback.play();
  const recording = session.acquireAudioSession("recording");
  expect(video.playing).toBe(false);
  await playback.play();
  expect(video.playing).toBe(false);
  await session.releaseAudioSession(recording);
  await playback.play();
  expect(video.playing).toBe(true);
});
