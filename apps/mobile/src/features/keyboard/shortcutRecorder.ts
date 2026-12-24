import {
  createShortcutRecorder,
  type HardwareShortcutCommand,
} from "@t3tools/client-runtime/hardware-shortcuts";
import { Platform } from "react-native";

export const shortcutRecorder = createShortcutRecorder();

/** Decides whether `mod` is Command or Ctrl. */
export const SHORTCUT_PLATFORM = Platform.OS === "ios" ? "iPad" : "Android";

const isPhone = Platform.OS === "ios" && !Platform.isPad;

/** The commands this device can run; an iPhone has no command palette or sidebar. */
export const SHORTCUT_COMMANDS: ReadonlyArray<HardwareShortcutCommand> = [
  ...(isPhone ? [] : (["commandPalette", "toggleSidebar"] as const)),
  "focusSearch",
  "back",
  "cycleHost",
  "newTask",
  "files",
  "agents",
  "terminal",
  "review",
  "copyThreadReference",
];
