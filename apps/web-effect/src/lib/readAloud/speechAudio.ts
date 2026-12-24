export type CapturableAudio = HTMLAudioElement & { captureStream?: () => MediaStream };

/** Whether `audio`'s output can be captured to measure; Safari's cannot. */
export const canCapturePlayback = (audio: CapturableAudio) =>
  typeof audio.captureStream === "function";

// WebKit grants playback to the element touched by the gesture. Start it with one silent WAV
// sample while the click is still active, then reuse it for each generated chunk.
const SILENT_WAV =
  "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
let audio: HTMLAudioElement | undefined;

/** The one element environment speech plays through. */
export const speechAudio = () => (audio ??= new Audio());

/** Called during the gesture that starts reading, before anything can suspend it. */
export function primeSpeechAudio() {
  const element = speechAudio();
  if (element.onended || canCapturePlayback(element)) return;
  element.src = SILENT_WAV;
  void element.play().catch(() => {});
}
