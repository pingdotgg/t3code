const voicePlaybackRates = [0.5, 1, 1.5, 2] as const;
export type VoicePlaybackRate = (typeof voicePlaybackRates)[number];

export function nextVoicePlaybackRate(rate: VoicePlaybackRate): VoicePlaybackRate {
  return voicePlaybackRates[voicePlaybackRates.indexOf(rate) + 1] ?? voicePlaybackRates[0];
}
