import type {
  NativeHardwareShortcut,
  RecordedKey,
} from "@t3tools/client-runtime/hardware-shortcuts";
import { requireNativeView } from "expo";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

import type { HardwareKeyboardCommand } from "../features/keyboard/hardwareKeyboardCommands";
import type { T3KeyboardCommandsProps } from "./T3KeyboardCommands";

interface NativeKeyboardCommandsProps extends ViewProps {
  readonly shortcuts: ReadonlyArray<NativeHardwareShortcut>;
  readonly recording: boolean;
  readonly onCommand: (
    event: NativeSyntheticEvent<{ readonly command: HardwareKeyboardCommand }>,
  ) => void;
  readonly onRecordKey: (event: NativeSyntheticEvent<RecordedKey>) => void;
}

const NativeKeyboardCommands = requireNativeView<NativeKeyboardCommandsProps>("T3KeyboardCommands");

export function T3KeyboardCommands(props: T3KeyboardCommandsProps) {
  return (
    <NativeKeyboardCommands
      onCommand={(event) => props.onCommand(event.nativeEvent.command)}
      onRecordKey={(event) => props.onRecordKey(event.nativeEvent)}
      shortcuts={props.shortcuts}
      recording={props.recording}
      style={{ flex: 1 }}
    >
      {props.children}
    </NativeKeyboardCommands>
  );
}
