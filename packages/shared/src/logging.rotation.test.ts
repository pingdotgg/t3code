// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { expect, vi } from "vite-plus/test";

import { makeAsyncRotatingFileSink, RotatingFileSink, RotatingFileSinkError } from "./logging.ts";

vi.mock("node:fs", { spy: true });
const { renameSync, rmSync } = await vi.importActual<typeof NodeFS>("node:fs");
const modes = ["synchronous", "asynchronous"] as const;
const isRotatingFileSinkError = Schema.is(RotatingFileSinkError);

const openSink = Effect.fnUntraced(function* (
  mode: (typeof modes)[number],
  filePath: string,
  maxBytes: number,
  maxFiles: number,
  deny: (source: string, target: string) => boolean = () => false,
  { throwOnError = true, denyRemove = (_path: string) => false } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const denied = (source: string) =>
    PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "rename",
      pathOrDescriptor: source,
    });
  if (mode === "synchronous") {
    const spy = vi.mocked(NodeFS.renameSync);
    const removeSpy = vi.mocked(NodeFS.rmSync);
    const run = <A>(action: () => A) => {
      try {
        spy.mockImplementation((source, target) => {
          if (deny(String(source), String(target))) throw denied(String(source));
          renameSync(source, target);
        });
        removeSpy.mockImplementation((path, options) => {
          if (denyRemove(String(path))) throw denied(String(path));
          rmSync(path, options);
        });
        return action();
      } finally {
        spy.mockReset();
        removeSpy.mockReset();
      }
    };
    const sink = run(() => new RotatingFileSink({ filePath, maxBytes, maxFiles, throwOnError }));
    return {
      write: (chunk: string) =>
        Effect.try({
          try: () => run(() => sink.write(chunk)),
          catch: (cause) =>
            isRotatingFileSinkError(cause)
              ? cause
              : new RotatingFileSinkError({ operation: "write", filePath, cause }),
        }),
    };
  }
  return yield* makeAsyncRotatingFileSink({ filePath, maxBytes, maxFiles }).pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      rename: (source, target) =>
        deny(source, target) ? Effect.fail(denied(source)) : fs.rename(source, target),
      remove: (name, options) =>
        denyRemove(name) ? Effect.fail(denied(name)) : fs.remove(name, options),
    }),
  );
});

effectIt.layer(NodeServices.layer)("log rotation recovery", (it) => {
  it.effect.each(
    modes.flatMap((mode) => [
      { mode, active: false, backup: false },
      { mode, active: true, backup: true },
    ]),
  )(
    "$mode sink recovers staged history with active=$active and backup=$backup",
    ({ mode, active, backup }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const filePath = path.join(directory, "provider.log");
        yield* fs.writeFileString(`${filePath}.rotating`, "staged");
        if (active) yield* fs.writeFileString(filePath, "active");
        if (backup) yield* fs.writeFileString(`${filePath}.1`, "backup");

        const sink = yield* openSink(mode, filePath, 6, 3);
        yield* sink.write("next");

        expect(yield* fs.exists(`${filePath}.rotating`)).toBe(false);
        expect(yield* fs.readFileString(filePath)).toBe("next");
        expect(yield* fs.readFileString(`${filePath}.1`)).toBe(active ? "active" : "staged");
        if (active) expect(yield* fs.readFileString(`${filePath}.2`)).toBe("staged");
        if (backup) expect(yield* fs.readFileString(`${filePath}.3`)).toBe("backup");
      }),
  );

  it.effect.each(modes.map((mode) => ({ mode })))(
    "$mode sink rotates past a directory in the oldest backup slot",
    ({ mode }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const filePath = path.join(directory, "provider.log");
        yield* fs.writeFileString(filePath, "active");
        yield* fs.writeFileString(`${filePath}.1`, "one");
        // Something other than a log backup took the oldest slot's name.
        yield* fs.makeDirectory(`${filePath}.2`);
        yield* fs.writeFileString(path.join(`${filePath}.2`, "stray.txt"), "x");

        const sink = yield* openSink(mode, filePath, 4, 2);
        yield* sink.write("next");

        expect(yield* fs.readFileString(filePath)).toBe("next");
        expect(yield* fs.readFileString(`${filePath}.1`)).toBe("active");
        // The stray directory is gone and the shifted backup now holds the oldest content.
        expect(yield* fs.readFileString(`${filePath}.2`)).toBe("one");
      }),
  );
});
