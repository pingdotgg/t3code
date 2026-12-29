// oxlint-disable effecttsgo/node-builtin-import -- This native boundary keeps one JXA process open while the permission helper tracks System Settings.
import * as NodeChildProcess from "node:child_process";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

import { JXA_STDIN_ARGS, sendJxaScript } from "../electron/MacJxa.ts";
import settingsWindowScript from "./settingsWindow.jxa.js?raw";

const SettingsWindow = Schema.NullOr(
  Schema.Struct({
    x: Schema.Finite,
    y: Schema.Finite,
    width: Schema.Finite,
    height: Schema.Finite,
    frontmost: Schema.Boolean,
  }),
);
export type SettingsWindow = typeof SettingsWindow.Type;
const decodeSettingsWindow = Schema.decodeUnknownSync(Schema.fromJsonString(SettingsWindow));

export function settingsHelperBounds(
  settings: NonNullable<SettingsWindow>,
  useAddButton: boolean,
): Electron.Rectangle {
  const sidebarWidth = 216;
  const inset = 16;
  // Keep the Add button in the permission pane clear.
  const width = useAddButton
    ? sidebarWidth - inset
    : Math.min(560, settings.width - sidebarWidth - inset * 2);
  return {
    x: Math.round(
      settings.x +
        (useAddButton ? inset / 2 : sidebarWidth + (settings.width - sidebarWidth - width) / 2),
    ),
    y: Math.round(settings.y + settings.height - 140 - inset),
    width: Math.round(width),
    height: 140,
  };
}

export function watchMacSettingsWindow(
  onChange: (window: SettingsWindow) => void,
  onUnavailable: () => void,
): () => void {
  const child = NodeChildProcess.spawn("/usr/bin/osascript", JXA_STDIN_ARGS, {
    stdio: ["pipe", "pipe", "ignore"],
  });
  sendJxaScript(child.stdin, settingsWindowScript);
  let pending = "";
  let closed = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    pending += chunk;
    let end: number;
    while ((end = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (closed) return;
      let settings: SettingsWindow;
      try {
        settings = decodeSettingsWindow(line);
      } catch {
        onUnavailable();
        continue;
      }
      onChange(settings);
    }
  });
  const onExit = () => {
    if (!closed) onUnavailable();
  };
  child.on("error", onExit);
  child.on("exit", onExit);
  return () => {
    closed = true;
    child.stdout.removeAllListeners("data");
    child.kill();
  };
}
