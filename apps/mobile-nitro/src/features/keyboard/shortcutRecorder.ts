import {
  createShortcutRecorder,
  type HardwareShortcutCommand,
} from "@t3tools/client-runtime/hardware-shortcuts";
import { Platform } from "nitro-ui-core";

export const shortcutRecorder = createShortcutRecorder();

/** Decides whether `mod` is Command or Ctrl. */
export const SHORTCUT_PLATFORM = Platform.OS === "ios" ? "iPad" : "Android";

export const SHORTCUT_COMMANDS: ReadonlyArray<HardwareShortcutCommand> = [
  "commandPalette",
  "focusSearch",
  "back",
  "toggleSidebar",
  "toggleInspector",
  "cycleHost",
  "newTask",
  "files",
  "agents",
  "terminal",
  "review",
  "copyThreadReference",
];
