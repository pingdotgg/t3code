import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_SPEECH_PREFERENCES,
  type SpeechPreferences,
} from "@t3tools/client-runtime/speech-preferences";

import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { speechPreferencesAtom } from "../voice-input/voiceDestination";

/** How this phone dictates, and a way to change part of it. */
export function useSpeechPreferences() {
  const preferences = useAtomValue(speechPreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const change = (
    patch:
      | Partial<SpeechPreferences>
      | ((current: SpeechPreferences) => Partial<SpeechPreferences>),
  ) =>
    save({
      transform: ({ speech = DEFAULT_SPEECH_PREFERENCES }) => ({
        speech: { ...speech, ...(typeof patch === "function" ? patch(speech) : patch) },
      }),
    });
  return [preferences, change] as const;
}
