import { useEffect, useLayoutEffect, useRef } from "react";

import { useIsFocused } from "../../lib/screenState.ts";
import {
  type CommandHandler,
  type HardwareKeyboardCommand,
  registerHardwareKeyboardCommand,
} from "./hardwareKeyboardCommands.logic.ts";

export {
  blockCopyThreadReferenceChord,
  dispatchHardwareKeyboardCommand,
  getHardwareKeyboardCommandRegistrationVersion,
  getRegisteredHardwareKeyboardCommands,
  isCopyThreadReferenceChordBlocked,
  nextEnvironmentId,
  subscribeToHardwareKeyboardCommandRegistrations,
  threadJumpHints,
  threadJumpIndex,
  type CommandHandler,
  type HardwareKeyboardCommand,
} from "./hardwareKeyboardCommands.logic.ts";

/** Registers a hardware keyboard command handler while this screen is focused. */
export function useHardwareKeyboardCommand(
  command: HardwareKeyboardCommand | ReadonlyArray<HardwareKeyboardCommand>,
  handler: CommandHandler,
): void {
  const isFocused = useIsFocused();
  const latestHandler = useRef(handler);
  useLayoutEffect(() => {
    latestHandler.current = handler;
  });

  const commandKey = typeof command === "string" ? command : command.join(",");
  useEffect(() => {
    if (!isFocused || commandKey === "") return;
    const commands = commandKey.split(",") as HardwareKeyboardCommand[];
    return registerHardwareKeyboardCommand(commands, (cmd) => latestHandler.current(cmd));
  }, [commandKey, isFocused]);
}
