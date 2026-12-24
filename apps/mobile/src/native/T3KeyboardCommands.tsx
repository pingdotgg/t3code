import type {
  NativeHardwareShortcut,
  RecordedKey,
} from "@t3tools/client-runtime/hardware-shortcuts";
import type { PropsWithChildren } from "react";
import { View } from "react-native";

import type { HardwareKeyboardCommand } from "../features/keyboard/hardwareKeyboardCommands";

export type T3KeyboardCommandsProps = PropsWithChildren<{
  readonly shortcuts: ReadonlyArray<NativeHardwareShortcut>;
  readonly onCommand: (command: HardwareKeyboardCommand) => void;
  /** While on, keys go to `onRecordKey`. */
  readonly recording: boolean;
  readonly onRecordKey: (key: RecordedKey) => void;
}>;

export function T3KeyboardCommands(props: T3KeyboardCommandsProps) {
  return <View className="flex-1">{props.children}</View>;
}
