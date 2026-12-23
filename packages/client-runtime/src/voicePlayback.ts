const voicePlaybackRates = [0.5, 1, 1.5, 2] as const;
export type VoicePlaybackRate = (typeof voicePlaybackRates)[number];

export function nextVoicePlaybackRate(rate: number): VoicePlaybackRate {
  return voicePlaybackRates.find((speed) => speed > rate) ?? voicePlaybackRates[0];
}
