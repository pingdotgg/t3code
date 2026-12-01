import { useNavigation } from "@react-navigation/native";
import { useSyncExternalStore } from "react";

const subscribeNever = () => () => undefined;
const unfocused = () => false;

/**
 * `useIsFocused` that follows focus only while `enabled`, and is false otherwise. Opening Settings or
 * a thread blurs Home; reading focus there re-renders every reader under it, hidden tabs included,
 * even when context changes merely pass through them.
 */
export function useIsFocusedWhile(enabled: boolean): boolean {
  const navigation = useNavigation();
  const subscribe = (onChange: () => void) => {
    const unsubscribeFocus = navigation.addListener("focus", onChange);
    const unsubscribeBlur = navigation.addListener("blur", onChange);
    return () => {
      unsubscribeFocus();
      unsubscribeBlur();
    };
  };
  const getSnapshot = enabled ? navigation.isFocused : unfocused;
  return useSyncExternalStore(enabled ? subscribe : subscribeNever, getSnapshot, getSnapshot);
}

/**
 * Focus that re-renders when the screen regains focus but not when it loses it, so pushing a screen
 * over it does not redraw it underneath. A render for any other reason still reads current focus.
 */
export function useIsFocusedOnReturn(): boolean {
  const navigation = useNavigation();
  const subscribe = (onChange: () => void) => navigation.addListener("focus", onChange);
  return useSyncExternalStore(subscribe, navigation.isFocused, navigation.isFocused);
}
