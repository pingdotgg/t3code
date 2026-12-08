import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const macExecutable = "Google Chrome.app/Contents/MacOS/Google Chrome";

export const makeStagehandChrome = Effect.fn("StagehandChrome.make")(function* () {
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  const candidates = () => {
    switch (platform) {
      case "darwin":
        return [
          path.join("/Applications", macExecutable),
          ...(path.isAbsolute(home) ? [path.join(home, "Applications", macExecutable)] : []),
        ];
      case "win32":
        return [
          environment.ProgramW6432,
          environment.ProgramFiles,
          environment["ProgramFiles(x86)"],
          environment.LOCALAPPDATA,
        ].flatMap((root) =>
          root && path.isAbsolute(root)
            ? [path.join(root, "Google", "Chrome", "Application", "chrome.exe")]
            : [],
        );
      case "linux":
        return [
          "/usr/bin/google-chrome-stable",
          "/opt/google/chrome/chrome",
          "/usr/bin/google-chrome",
        ];
      default:
        return [];
    }
  };

  const isExecutable = (executable: string) =>
    fs.stat(executable).pipe(
      Effect.option,
      Effect.map(
        (stat) =>
          Option.isSome(stat) &&
          stat.value.type === "File" &&
          (platform === "win32" || (stat.value.mode & 0o111) !== 0),
      ),
    );

  const installed = Effect.gen(function* () {
    for (const executable of new Set(candidates())) {
      if (yield* isExecutable(executable)) return executable;
    }
    return undefined;
  });

  return { isExecutable, installed };
});
