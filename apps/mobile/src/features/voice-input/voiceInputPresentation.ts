import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

type VoiceComposerPresentation = {
  readonly statusLabel: string | null;
};

export function resolveVoiceComposerPresentation(
  state: VoiceInputState,
  resolve: MessageResolver = m,
): VoiceComposerPresentation {
  switch (state.phase) {
    case "idle":
      return {
        statusLabel: null,
      };
    case "error":
      return {
        statusLabel: state.error,
      };
    case "preparing":
      return {
        statusLabel: resolve(msg({ context: "voice input status" })`Preparing`),
      };
    case "recording":
      return {
        statusLabel: resolve(msg({ context: "voice input status" })`Recording`),
      };
    case "transcribing":
    case "post-processing":
      return {
        statusLabel: resolve(msg({ context: "voice input status" })`Transcribing`),
      };
  }
}
