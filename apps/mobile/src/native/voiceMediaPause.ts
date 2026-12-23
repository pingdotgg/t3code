import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

const native = requireOptionalNativeModule<{
  isOtherAudioPlaying?: () => boolean;
  pauseMedia?: () => void;
  resumeMedia?: () => void;
}>("T3VoiceTranscription");

/** False on Android 7 and on an app build older than the feature. */
export const canPauseMedia =
  Platform.OS === "ios"
    ? typeof native?.isOtherAudioPlaying === "function"
    : typeof native?.pauseMedia === "function";

/** iOS pauses other apps by activating a session that does not mix, so there is nothing to call. */
export const isOtherAudioPlaying = () => native?.isOtherAudioPlaying?.() === true;

export const pauseMedia = () => native?.pauseMedia?.();

/** Does nothing when nothing was paused. */
export const resumeMedia = () => native?.resumeMedia?.();
