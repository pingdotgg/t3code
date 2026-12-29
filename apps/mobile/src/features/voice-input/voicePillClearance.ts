import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useRef } from "react";
import { makeMutable } from "react-native-reanimated";

type ComposerClearance = {
  /** From the window's bottom edge to the composer's top edge while the keyboard is closed. */
  readonly height: number;
  /** The part of `height` the composer gives up while it rides the keyboard. */
  readonly keyboardOverlap: number;
};

const NO_COMPOSER: ComposerClearance = { height: 0, keyboardOverlap: 0 };

/** The focused screen's composer, which the floating dictation pill must not cover. */
export const voicePillClearance = makeMutable(NO_COMPOSER);
let owner: object | null = null;

/** Returns a reporter for a bottom composer's layout; it applies while the screen is focused. */
export function useVoicePillClearance() {
  const latest = useRef(NO_COMPOSER);
  useFocusEffect(
    useCallback(() => {
      owner = latest;
      voicePillClearance.set(latest.current);
      return () => {
        // The next screen can take focus before this one gives it up.
        if (owner !== latest) return;
        owner = null;
        voicePillClearance.set(NO_COMPOSER);
      };
    }, []),
  );
  return useCallback((clearance: ComposerClearance) => {
    latest.current = clearance;
    if (owner === latest) voicePillClearance.set(clearance);
  }, []);
}
