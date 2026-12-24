import { useAtomValue } from "@effect/atom-react";
import type { SpeechPreferences } from "@t3tools/client-runtime/speech-preferences";

import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";

type Patch =
  | Partial<SpeechPreferences>
  | ((current: SpeechPreferences) => Partial<SpeechPreferences>);

function changeSpeechPreferences(patch: Patch): Promise<void> {
  const { speech } = readPreferences();
  return savePreferences({
    speech: { ...speech, ...(typeof patch === "function" ? patch(speech) : patch) },
  });
}

/** How this phone dictates, and a way to change part of it. */
export function useSpeechPreferences() {
  const preferences = useAtomValue(preferencesAtom, (all) => all.speech);
  return [preferences, changeSpeechPreferences] as const;
}
