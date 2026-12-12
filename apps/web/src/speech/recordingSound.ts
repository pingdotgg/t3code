import startUrl from "../assets/dictation-start.wav?url";
import stopUrl from "../assets/dictation-stop.wav?url";

export function playRecordingSound(cue: "start" | "stop"): void {
  const audio = new Audio(cue === "start" ? startUrl : stopUrl);
  void audio.play().catch(() => undefined);
}
