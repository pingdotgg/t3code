import { pstackPackEntries } from "@t3tools/pstack";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

class PstackBuildError extends Schema.TaggedError<PstackBuildError>()("PstackBuildError", {
  sourceRoot: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Unable to read the native pstack build content.";
  }
}

export const stagePstackPack = Effect.fn("stagePstackPack")(function* (input: {
  readonly sourceRoot: string;
  readonly outputDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* Effect.try({
    try: () => pstackPackEntries(input.sourceRoot),
    catch: (cause) => new PstackBuildError({ sourceRoot: input.sourceRoot, cause }),
  });
  yield* fs.remove(input.outputDir, { recursive: true, force: true });
  for (const entry of entries) {
    const destination = path.join(
      input.outputDir,
      ...(entry.packPath === "pack.json" ? [] : ["content"]),
      entry.packPath,
    );
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
    yield* fs.copyFile(entry.sourcePath, destination);
    yield* fs.chmod(destination, entry.executable ? 0o755 : 0o644);
  }
});
