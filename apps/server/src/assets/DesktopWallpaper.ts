import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const desktopWallpaperSource = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "darwin" || platform === "win32") return platform;
  const env = yield* HostProcess.Environment;
  return platform === "linux" && env.XDG_CURRENT_DESKTOP?.split(":").includes("GNOME")
    ? ("gnome" as const)
    : null;
});

const readSetting = Effect.fn("DesktopWallpaper.readSetting")(function* (
  command: string,
  args: readonly string[],
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const value = yield* spawner.string(
    ChildProcess.make(command, args, {
      stdin: "ignore",
      stderr: "ignore",
      forceKillAfter: "1 second",
    }),
  );
  return value.trim();
});

export const readDesktopWallpaperPath = Effect.fn("DesktopWallpaper.readPath")(
  function* () {
    const source = yield* desktopWallpaperSource;
    if (source === null) return null;
    const path = yield* Path.Path;
    if (source === "win32") {
      const env = yield* HostProcess.Environment;
      const root = env.SYSTEMROOT || env.windir || "C:\\Windows";
      const output = yield* readSetting(`${root}\\System32\\reg.exe`, [
        "query",
        "HKCU\\Control Panel\\Desktop",
        "/v",
        "WallPaper",
      ]);
      const file = /^\s*WallPaper[ \t]+REG_SZ[ \t]+(.+)$/im.exec(output)?.[1]?.trim();
      return file && /^[a-z]:[\\/]/i.test(file) ? file : null;
    }

    let uri: string;
    if (source === "darwin") {
      // NSWorkspace reads the image URL without capturing the screen or automating Finder.
      uri = yield* readSetting("/usr/bin/osascript", [
        "-l",
        "JavaScript",
        "-e",
        "ObjC.import('AppKit'); $.NSWorkspace.sharedWorkspace.desktopImageURLForScreen($.NSScreen.mainScreen).absoluteString.js",
      ]);
    } else {
      const color = yield* readSetting("/usr/bin/gsettings", [
        "get",
        "org.gnome.desktop.interface",
        "color-scheme",
      ]);
      const background = yield* readSetting("/usr/bin/gsettings", [
        "get",
        "org.gnome.desktop.background",
        color === "'prefer-dark'" ? "picture-uri-dark" : "picture-uri",
      ]);
      uri = background.slice(1, -1);
    }
    const url = URL.parse(uri);
    if (url?.protocol !== "file:" || url.hostname) return null;
    const file = yield* path.fromFileUrl(url);
    return path.isAbsolute(file) && !isNetworkPath(file) ? file : null;
  },
  Effect.timeout("3 seconds"),
  Effect.orElseSucceed(() => null),
);
