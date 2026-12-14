import * as NodeURL from "node:url";

import { SourceControlClientDefinition } from "@t3tools/contracts";
import {
  SOURCE_CONTROL_PLUGIN_API_VERSION,
  type SourceControlPlugin,
} from "@t3tools/source-control-core/server/plugin";
import {
  toClientSourceControlDefinition,
  type SourceControlDefinition,
} from "@t3tools/source-control-core/shared/definition";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { sourceControlPluginApi } from "./pluginApi.ts";

const decodeClientDefinition = Schema.decodeUnknownOption(SourceControlClientDefinition);

class SourceControlPluginLoadError extends Schema.TaggedError<SourceControlPluginLoadError>()(
  "SourceControlPluginLoadError",
  { entry: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Cannot load the source control plugin at ${this.entry}.`;
  }
}

type PluginFactory = (api: typeof sourceControlPluginApi) => unknown;

const isPluginFactory = (value: unknown): value is PluginFactory => typeof value === "function";

function validateDefinition(
  definition: Partial<SourceControlDefinition> | undefined,
): string | null {
  if (definition === undefined || definition === null || typeof definition !== "object") {
    return "The plugin definition is missing.";
  }
  if (
    typeof definition.label !== "string" ||
    typeof definition.pickerLabel !== "string" ||
    typeof definition.repositoryPathHint !== "string" ||
    typeof definition.publishDescription !== "string" ||
    definition.changeRequest === undefined ||
    definition.changeRequest === null ||
    typeof definition.changeRequest !== "object" ||
    !(definition.changeRequestActions instanceof Set) ||
    typeof definition.parseChangeRequestUrl !== "function" ||
    typeof definition.changeRequestUrl !== "function" ||
    typeof definition.recognizeRemote !== "function"
  ) {
    return "The plugin definition is incomplete; build it from UNKNOWN_SOURCE_CONTROL_CLIENT or fromClientSourceControlDefinition.";
  }
  try {
    const clientData = toClientSourceControlDefinition(definition as SourceControlDefinition);
    if (Option.isNone(decodeClientDefinition(clientData))) {
      return "The plugin definition failed client metadata schema validation.";
    }
  } catch {
    return "The plugin definition could not be serialized for clients.";
  }
  return null;
}

/** Why the plugin in directory `name` cannot load, or null when it can. */
function rejection(
  name: string,
  plugin: Partial<SourceControlPlugin>,
  taken: ReadonlySet<string>,
): string | null {
  if (plugin.apiVersion !== SOURCE_CONTROL_PLUGIN_API_VERSION) {
    return `Expected plugin API version ${SOURCE_CONTROL_PLUGIN_API_VERSION}.`;
  }
  if (typeof plugin.loadDriver !== "function") return "The plugin has no loadDriver function.";
  const kind = plugin.definition?.kind;
  if (kind !== name) return "The definition's kind must be the plugin's directory name.";
  if (kind === "unknown" || taken.has(kind)) return `Another host is already named ${kind}.`;
  // Host settings and their secrets are read at startup, before installed plugins join.
  if (plugin.definition?.settings !== undefined) {
    return "Installed plugins cannot declare host settings; configure credentials on the server.";
  }
  return validateDefinition(plugin.definition);
}

/**
 * The plugins in `<baseDir>/plugins/source-control/<kind>/plugin.mjs`, whose default export is a
 * factory taking `sourceControlPluginApi`. One that fails to load is logged and skipped.
 */
export const readInstalledPlugins = Effect.fn("SourceControlPlugins.read")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(baseDir, "plugins", "source-control");
  const names = yield* fs
    .readDirectory(root)
    .pipe(
      Effect.catch((error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed([])
          : Effect.logWarning("Cannot read source control plugins directory", { root }).pipe(
              Effect.as([]),
            ),
      ),
    );
  const taken = new Set<string>(
    builtInSourceControlDefinitions.definitions.map(({ kind }) => kind),
  );
  const plugins: Array<SourceControlPlugin> = [];
  for (const name of names.filter((entry) => !entry.startsWith(".")).toSorted()) {
    const entry = path.join(root, name, "plugin.mjs");
    const loaded = yield* Effect.tryPromise({
      try: async () => {
        const module: { readonly default?: unknown } = await import(
          /* @vite-ignore */ NodeURL.pathToFileURL(entry).href
        );
        return isPluginFactory(module.default)
          ? (module.default(sourceControlPluginApi) as Partial<SourceControlPlugin> | null)
          : null;
      },
      catch: (cause) => new SourceControlPluginLoadError({ entry, cause }),
    }).pipe(
      Effect.tapError((error) => Effect.logWarning("Skipping source control plugin", error)),
      Effect.orElseSucceed(() => undefined),
    );
    if (loaded === undefined) continue;
    const reason =
      loaded === null
        ? "plugin.mjs must export a default factory function."
        : rejection(name, loaded, taken);
    if (reason !== null) {
      yield* Effect.logWarning("Skipping invalid source control plugin", { entry, reason });
      continue;
    }
    const plugin = loaded as SourceControlPlugin;
    taken.add(plugin.definition.kind);
    plugins.push(plugin);
  }
  return plugins;
});
