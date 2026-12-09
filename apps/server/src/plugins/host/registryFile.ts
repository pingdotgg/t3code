import { PluginRegistryDocument } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { pluginRegistryPath } from "../paths.ts";

const decodeRegistry = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginRegistryDocument));
const encodeRegistry = Schema.encodeEffect(Schema.fromJsonString(PluginRegistryDocument));

export const readRegistry = Effect.fn("PluginHost.readRegistry")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(pluginRegistryPath(stateDir)).pipe(
    Effect.flatMap(decodeRegistry),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed({
              schemaVersion: 1,
              updatedAt: "",
              plugins: [],
            } satisfies PluginRegistryDocument)
          : Effect.fail(error),
    }),
  );
});

export const writeRegistry = Effect.fn("PluginHost.writeRegistry")(function* (
  stateDir: string,
  plugins: PluginRegistryDocument["plugins"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registryPath = pluginRegistryPath(stateDir);
  const document: PluginRegistryDocument = {
    schemaVersion: 1,
    updatedAt: DateTime.formatIso(yield* DateTime.now),
    plugins,
  };
  const temporary = yield* fs.makeTempFileScoped({
    directory: path.dirname(registryPath),
    prefix: ".registry-",
  });
  yield* fs.writeFileString(temporary, (yield* encodeRegistry(document)) + "\n", {
    mode: 0o600,
  });
  yield* fs.rename(temporary, registryPath);
}, Effect.scoped);
