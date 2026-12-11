// oxlint-disable effecttsgo/node-builtin-import -- This native boundary keeps one JXA process open while the permission helper tracks System Settings.
import * as NodeChildProcess from "node:child_process";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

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

// Window bounds/PIDs need no Screen Recording grant. Match the bundle id to avoid localized titles.
// Keep one osascript process while Settings moves.
const SETTINGS_WINDOW_SCRIPT = `
ObjC.import("CoreGraphics");
ObjC.import("AppKit");
ObjC.import("unistd");
function run() {
  let previous = "";
  while ($.getppid() !== 1) {
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("com.apple.systempreferences");
    let result = null;
    if (apps.count > 0) {
      const pid = apps.objectAtIndex(0).processIdentifier;
      const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
      const list = $.CGWindowListCopyWindowInfo(
        $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements,
        $.kCGNullWindowID
      );
      if (list) {
        $.CFMakeCollectable(list);
        const count = $.CFArrayGetCount(list);
        for (let i = 0; i < count; i++) {
          const w = ObjC.castRefToObject($.CFArrayGetValueAtIndex(list, i));
          if (w.objectForKey("kCGWindowOwnerPID").js !== pid || w.objectForKey("kCGWindowLayer").js !== 0) continue;
          const b = ObjC.deepUnwrap(w.objectForKey("kCGWindowBounds"));
          if (b.Width < 500 || b.Height < 350) continue;
          result = { x: b.X, y: b.Y, width: b.Width, height: b.Height, frontmost: !front.isNil() && front.processIdentifier === pid };
          break;
        }
      }
    }
    const line = JSON.stringify(result);
    if (line !== previous) {
      const data = $(line + "\\n").dataUsingEncoding($.NSUTF8StringEncoding);
      $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
      previous = line;
    }
    $.NSThread.sleepForTimeInterval(result && result.frontmost ? 0.5 : 1);
  }
}`;

export function settingsHelperPlacement(
  settings: NonNullable<SettingsWindow>,
  area: Electron.Rectangle,
) {
  const gap = 8;
  const right = area.x + area.width;
  const bottom = area.y + area.height;
  const leftSpace = settings.x - gap - area.x;
  const rightSpace = right - (settings.x + settings.width + gap);
  const sideSpace = Math.max(leftSpace, rightSpace);
  const beside = sideSpace >= 280;
  const width = Math.min(360, area.width, beside ? sideSpace : area.width);
  const height = Math.min(140, area.height);
  let x = settings.x + (settings.width - width) / 2;
  let y = settings.y + (settings.height - height) / 2;
  let arrow = "";
  if (beside && rightSpace >= leftSpace) {
    x = settings.x + settings.width + gap;
    arrow = "←";
  } else if (beside) {
    x = settings.x - gap - width;
    arrow = "→";
  } else if (settings.y + settings.height + gap + height <= bottom) {
    y = settings.y + settings.height + gap;
    arrow = "↑";
  } else if (settings.y - gap - height >= area.y) {
    y = settings.y - gap - height;
    arrow = "↓";
  } else {
    // Cover the lower sidebar first, keeping the permission list available for the drop.
    x = settings.x;
    y = settings.y + settings.height - height;
  }
  return {
    arrow,
    bounds: {
      x: Math.round(Math.max(area.x, Math.min(x, right - width))),
      y: Math.round(Math.max(area.y, Math.min(y, bottom - height))),
      width: Math.floor(width),
      height,
    },
  };
}

export function watchMacSettingsWindow(
  onChange: (window: SettingsWindow) => void,
  onUnavailable: () => void,
): () => void {
  const child = NodeChildProcess.spawn(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", SETTINGS_WINDOW_SCRIPT],
    {
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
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
