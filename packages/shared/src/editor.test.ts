import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EDITORS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { resolveEditorCommand } from "./editor.ts";
import * as HostProcess from "./HostProcess.ts";

const cursor = EDITORS.find((editor) => editor.id === "cursor")!;
const baseArgs = ["--classic"] as const;
const posixHost = HostProcess.Platform.defaultValue() !== "win32";

// Fixed system directories point at a temp directory so an editor installed on the host cannot
// satisfy the lookup.
const withSystemBin = (path: Path.Path, systemBin: string): Path.Path => ({
  ...path,
  join: (...parts) =>
    path.join(
      ...parts.map((part) =>
        ["/Applications", "/usr/local/bin", "/usr/bin", "/snap/bin"].includes(part)
          ? systemBin
          : part,
      ),
    ),
});

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-editor-cursor-" });
  const install = (relative: string, script: string) =>
    Effect.gen(function* () {
      const file = path.join(home, relative);
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, script);
      yield* fs.chmod(file, 0o755);
      return file;
    });
  const resolve = (platform: NodeJS.Platform, pathEntries: ReadonlyArray<string> = []) =>
    resolveEditorCommand(cursor, {
      HOME: home,
      LOCALAPPDATA: home,
      PATH: pathEntries.join(platform === "win32" ? ";" : ":"),
      PATHEXT: ".CMD",
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(Path.Path, withSystemBin(path, path.join(home, "system-bin"))),
    );
  return { home, path, install, resolve };
});

const ok = "#!/bin/sh\necho 'Grok Build 1.0'\n";
const broken = "#!/bin/sh\nexit 1\n";
const mac = (app: string, name: string) =>
  `Applications/${app}.app/Contents/Resources/app/bin/${name}`;

it.live.skipIf(!posixHost)("macOS prefers Grok Build.app over a working legacy cursor", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { path, home, install, resolve } = yield* setup;
      const legacyBin = path.dirname(yield* install("legacy/cursor", ok));
      yield* install(mac("Cursor", "cursor"), ok);
      const grok = yield* install(mac("Grok Build", "grok-build"), ok);
      assert.deepEqual(
        yield* resolve("darwin", [legacyBin]),
        Option.some({ command: grok, baseArgs }),
      );

      yield* install(mac("Grok Build", "grok-build"), broken);
      const legacyApp = path.join(home, mac("Cursor", "cursor"));
      assert.deepEqual(yield* resolve("darwin"), Option.some({ command: legacyApp, baseArgs }));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live.skipIf(!posixHost)(
  "macOS tries grok-build on PATH before the app, then falls through",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { path, install, resolve } = yield* setup;
        const grokApp = yield* install(mac("Grok Build", "grok-build"), ok);
        const failing = yield* install("a/grok-build", broken);
        assert.deepEqual(
          yield* resolve("darwin", [path.dirname(failing)]),
          Option.some({ command: grokApp, baseArgs }),
        );
        const working = yield* install("b/grok-build", ok);
        assert.deepEqual(
          yield* resolve("darwin", [path.dirname(failing), path.dirname(working)]),
          Option.some({ command: working, baseArgs }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.live.skipIf(!posixHost)("macOS skips a failing cursor shim for a later PATH entry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { path, install, resolve } = yield* setup;
      const failing = path.dirname(yield* install("a/cursor", broken));
      const working = path.dirname(yield* install("b/cursor", ok));
      assert.deepEqual(
        yield* resolve("darwin", [failing, working]),
        Option.some({ command: path.join(working, "cursor"), baseArgs }),
      );
      assert.deepEqual(yield* resolve("darwin", [failing]), Option.none());
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("Windows resolves grok-build on PATH, then Grok Build, then legacy Cursor", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { path, install, resolve } = yield* setup;
      const legacy = yield* install(
        "Programs/Cursor/resources/app/bin/cursor.cmd",
        "@echo off\r\n",
      );
      assert.deepEqual(yield* resolve("win32"), Option.some({ command: legacy, baseArgs }));

      const shim = path.dirname(yield* install("shim/cursor.cmd", "@echo off\r\n"));
      const grok = yield* install(
        "Programs/Grok Build/resources/app/bin/grok-build.cmd",
        "@echo off\r\n",
      );
      assert.deepEqual(yield* resolve("win32", [shim]), Option.some({ command: grok, baseArgs }));

      const onPath = path.dirname(yield* install("elsewhere/grok-build.cmd", "@echo off\r\n"));
      assert.deepEqual(
        yield* resolve("win32", [shim, onPath]),
        Option.some({ command: "grok-build", baseArgs }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);
