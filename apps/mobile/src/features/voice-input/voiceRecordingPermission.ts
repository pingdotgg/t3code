import { requestRecordingPermissionsAsync } from "expo-audio";
import { AppState, Platform } from "react-native";

export function createVoiceRecordingPermission(onBackground: () => void) {
  let requesting = false;
  let disposed = false;
  let resume: (() => void) | null = null;
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") resume?.();
    if (state === "background" && !requesting) onBackground();
  });
  return {
    requestPermission: async (signal?: AbortSignal) => {
      // Android's permission activity backgrounds the app; resume before preparing Google's model.
      requesting = true;
      try {
        const permission = await requestRecordingPermissionsAsync();
        if (
          Platform.OS === "android" &&
          permission.granted &&
          !disposed &&
          !signal?.aborted &&
          AppState.currentState !== "active"
        ) {
          await new Promise<void>((resolve) => {
            resume = () => resolve();
            signal?.addEventListener("abort", resume, { once: true });
          });
        }
        return permission;
      } finally {
        if (resume) signal?.removeEventListener("abort", resume);
        requesting = false;
        resume = null;
      }
    },
    dispose: () => {
      disposed = true;
      subscription.remove();
      resume?.();
    },
  };
}
