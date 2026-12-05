import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const macFontFamiliesQuery = ChildProcess.make(
  "/usr/bin/osascript",
  [
    "-l",
    "JavaScript",
    "-e",
    'ObjC.import("AppKit"); ObjC.deepUnwrap($.NSFontManager.sharedFontManager.availableFontFamilies).join("\\n")',
  ],
  { stdin: "ignore", stderr: "ignore" },
);

// Chromium answers queryLocalFonts() from a snapshot it takes once per process, so a font installed
// while the app runs is only visible to a new process. Only macOS is asked: there the renderer can
// draw such a font at once, while on Windows and Linux it cannot until the app restarts.
export const listSystemFontFamilies = Effect.fn("DesktopSystemFonts.listSystemFontFamilies")(
  function* () {
    if ((yield* HostProcess.Platform) !== "darwin") return [];
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* spawner.string(macFontFamiliesQuery);
    return output
      .split("\n")
      .map((family) => family.trim())
      .filter((family) => family.length > 0);
  },
  Effect.timeout("5 seconds"),
  Effect.orElseSucceed((): string[] => []),
);
