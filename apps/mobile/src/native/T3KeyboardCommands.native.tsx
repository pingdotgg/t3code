import { THREAD_JUMP_KEYBINDING_COMMANDS } from "@t3tools/contracts";
import { requireNativeView } from "expo";
import { useGT } from "gt-react-native";
import type { PropsWithChildren } from "react";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

import type { HardwareKeyboardCommand } from "../features/keyboard/hardwareKeyboardCommands";

interface NativeKeyboardCommandsProps extends ViewProps {
  readonly enabledCommands: ReadonlyArray<HardwareKeyboardCommand>;
  readonly commandTitles: Readonly<Record<string, string>>;
  readonly onCommand: (
    event: NativeSyntheticEvent<{ readonly command: HardwareKeyboardCommand }>,
  ) => void;
}

const NativeKeyboardCommands = requireNativeView<NativeKeyboardCommandsProps>("T3KeyboardCommands");

export function T3KeyboardCommands(
  props: PropsWithChildren<{
    readonly enabledCommands: ReadonlyArray<HardwareKeyboardCommand>;
    readonly onCommand: (command: HardwareKeyboardCommand) => void;
  }>,
) {
  const gt = useGT();
  const commandTitles: Record<string, string> = {
    newTask: gt`New task`,
    focusSearch: gt`Search`,
    commandPalette: gt`Command palette`,
    paletteNext: gt`Next result`,
    palettePrevious: gt`Previous result`,
    paletteDismiss: gt`Close command palette`,
    back: gt`Back`,
    files: gt`Open files`,
    terminal: gt`Open terminal`,
    review: gt`Review changes`,
    copyThreadReference: gt`Copy PR link or thread`,
    toggleSidebar: gt`Toggle sidebar`,
    cycleHost: gt`Next machine`,
  };
  THREAD_JUMP_KEYBINDING_COMMANDS.forEach((command, index) => {
    commandTitles[command] = gt`Go to thread ${{ number: index + 1 }}`;
  });
  return (
    <NativeKeyboardCommands
      onCommand={(event) => props.onCommand(event.nativeEvent.command)}
      enabledCommands={props.enabledCommands}
      commandTitles={commandTitles}
      style={{ flex: 1 }}
    >
      {props.children}
    </NativeKeyboardCommands>
  );
}
