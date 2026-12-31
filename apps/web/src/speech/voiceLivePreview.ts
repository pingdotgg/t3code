import { resolveVoicePreview } from "@t3tools/client-runtime/voice-input";
import type { SpeechStreamText } from "@t3tools/contracts/speech";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../hooks/useLocalStorage";
import { useMediaQuery } from "../hooks/useMediaQuery";

const VOICE_LIVE_PREVIEW_STORAGE_KEY = "t3code:voice-live-preview:v1";

/** Default on; users can disable live words in Settings → Voice. */
export function useLiveVoicePreviewPreference() {
  return useLocalStorage(VOICE_LIVE_PREVIEW_STORAGE_KEY, true, Schema.Boolean);
}

export function usePrefersReducedMotion(): boolean {
  return useMediaQuery("(prefers-reduced-motion: reduce)");
}

/** True only when the user kept live words enabled and reduced motion is off. */
export function useLiveVoicePreviewEnabled(): boolean {
  const [preference] = useLiveVoicePreviewPreference();
  const prefersReducedMotion = usePrefersReducedMotion();
  return preference && !prefersReducedMotion;
}

export function voicePreviewText(
  preview: SpeechStreamText | null,
  boundary: Parameters<typeof resolveVoicePreview>[1],
  retained: number,
) {
  const { text, words } = resolveVoicePreview(preview, boundary);
  return { text, words: words.map((word, index) => ({ ...word, animate: index >= retained })) };
}
