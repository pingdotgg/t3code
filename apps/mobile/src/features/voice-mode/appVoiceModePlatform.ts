import { DEFAULT_READ_ALOUD_SETTINGS, DEFAULT_VOICE_MODE_PAUSE_MS } from "@t3tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentThreadDetails } from "../../state/threads";
import { readAloudController } from "../read-aloud/playback";
import type { ThreadVoiceModePlatform } from "./threadVoiceMode";

/** Voice Mode is opt-in behind its Labs gate, like on the web. */
export const voiceModePreferenceAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return (
    AsyncResult.isSuccess(preferences) &&
    preferences.value.voiceModeLabsEnabled === true &&
    preferences.value.voiceModeEnabled === true
  );
});

export const appVoiceModePlatform: ThreadVoiceModePlatform = {
  player: readAloudController,
  readAloudSettings: () => {
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(preferences)
      ? (preferences.value.readAloud ?? DEFAULT_READ_ALOUD_SETTINGS)
      : DEFAULT_READ_ALOUD_SETTINGS;
  },
  pauseMs: () => {
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(preferences)
      ? (preferences.value.voiceModePauseMs ?? DEFAULT_VOICE_MODE_PAUSE_MS)
      : DEFAULT_VOICE_MODE_PAUSE_MS;
  },
  readThread: (thread) =>
    appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(thread))?.projection ?? null,
  readRequests: (thread) =>
    appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(thread)),
  // The live thread, not the quiet one: the reply is read while its text streams.
  watchThread: (session, listener) =>
    appAtomRegistry.subscribe(
      environmentThreadDetails.threadAtom(session),
      (thread) => {
        if (thread) listener(thread.projection);
      },
      { immediate: true },
    ),
};
