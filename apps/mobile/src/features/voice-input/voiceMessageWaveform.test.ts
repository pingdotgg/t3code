import { describe, expect, it } from "vite-plus/test";

import {
  VOICE_MESSAGE_MAX_BARS,
  VOICE_MESSAGE_MIN_BARS,
  voiceMessageBarCount,
  voiceMessageLevels,
} from "./voiceMessageWaveform";

describe("voiceMessageBarCount", () => {
  it("grows with the transcript within the range a bubble fits", () => {
    expect(voiceMessageBarCount("Hallo")).toBe(VOICE_MESSAGE_MIN_BARS);
    expect(voiceMessageBarCount("wort ".repeat(60))).toBe(24);
    expect(voiceMessageBarCount("wort ".repeat(500))).toBe(VOICE_MESSAGE_MAX_BARS);
  });
});

describe("voiceMessageLevels", () => {
  it("draws the same shape for the same message and another for another", () => {
    expect(voiceMessageLevels("message-a", 24)).toEqual(voiceMessageLevels("message-a", 24));
    expect(voiceMessageLevels("message-a", 24)).not.toEqual(voiceMessageLevels("message-b", 24));
  });

  it("keeps every bar visible and at most full height", () => {
    const levels = voiceMessageLevels("message-a", 30);
    expect(levels).toHaveLength(30);
    for (const level of levels) {
      expect(level).toBeGreaterThanOrEqual(0.18);
      expect(level).toBeLessThanOrEqual(1);
    }
  });
});
