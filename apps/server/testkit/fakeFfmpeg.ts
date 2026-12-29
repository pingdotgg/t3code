import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/**
 * Runs `effect` with an ffmpeg that writes the concat list it was given as the "video", so a test
 * sees which frames went in and needs no libx264.
 */
export const withFakeFfmpeg = <A, E, R>(effect: Effect.Effect<A, E, R>, encoder = "libx264") =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fake-ffmpeg-" });
      const node = yield* HostProcess.ExecutablePath;
      const script = path.join(dir, "ffmpeg.mjs");
      yield* fs.writeFileString(
        script,
        `#!${node}
import fs from "node:fs";
const args = process.argv;
if (args.includes("-encoders")) {
  console.log(" V....D ${encoder} H.264");
  process.exit(0);
}
fs.writeFileSync(args.at(-1), fs.readFileSync(args[args.indexOf("-i") + 1]));
`,
        { mode: 0o755 },
      );
      // Windows runs no shebang.
      const launcher = path.join(dir, "ffmpeg.cmd");
      yield* fs.writeFileString(launcher, `@"${node}" "%~dp0ffmpeg.mjs" %*\r\n`);
      const environment = yield* HostProcess.Environment;
      return yield* effect.pipe(
        Effect.provideService(HostProcess.Environment, {
          ...environment,
          SERVE_EMU_FFMPEG: (yield* HostProcess.Platform) === "win32" ? launcher : script,
        }),
      );
    }),
  );
