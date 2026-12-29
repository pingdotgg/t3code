import { type ComponentRef, useLayoutEffect, useRef } from "react";
import { codegenNativeCommands, Platform, Switch } from "react-native";

import { NativeSwitch } from "./NativeSwitch";
import type { ThemedSwitchProps } from "./NativeSwitch.types";

export type { ThemedSwitchProps } from "./NativeSwitch.types";

export function ThemedSwitch(props: ThemedSwitchProps) {
  if (Platform.OS === "android") {
    return <NativeSwitch {...props} />;
  }

  return <IosSwitch {...props} />;
}

const SwitchCommands = codegenNativeCommands<{
  readonly setValue: (ref: ComponentRef<typeof Switch>, value: boolean) => void;
}>({ supportedCommands: ["setValue"] });

/**
 * While the caller still has the old value, React Native's Switch tells the native one to go back.
 * On a busy main thread that lands after the new value, and the next tap then changes nothing.
 * Commands stay in order, so sending each value as one too makes the last value win.
 */
function IosSwitch(props: ThemedSwitchProps) {
  const ref = useRef<ComponentRef<typeof Switch>>(null);
  const value = props.value === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the native switch in step with the value
  useLayoutEffect(() => {
    if (ref.current !== null) SwitchCommands.setValue(ref.current, value);
  }, [value]);
  return (
    <Switch
      {...props}
      ref={ref}
      ios_backgroundColorClassName="accent-switch-inactive-track"
      trackColorOffClassName="accent-switch-inactive-track"
      trackColorOnClassName="accent-switch-active-track"
    />
  );
}
