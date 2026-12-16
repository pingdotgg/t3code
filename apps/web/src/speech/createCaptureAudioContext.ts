/**
 * Capture AudioContext on a silent sink so dictation does not wake the default
 * playback device (idle Bluetooth A2DP on Windows). Falls back when unsupported.
 */
export function createCaptureAudioContext(): AudioContext {
  try {
    return new AudioContext({
      sinkId: { type: "none" },
    } as AudioContextOptions);
  } catch {
    return new AudioContext();
  }
}
