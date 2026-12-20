import type { CodexSettings } from "@t3tools/contracts";
import {
  fetchConfiguredModels,
  ModelCatalogError,
  providerProbeEnvironment,
  spawnAndCollect,
  type CatalogModel,
} from "@t3tools/provider-core/server/snapshotProbe";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

const catalogSchema = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

const parseCatalog = Schema.decodeUnknownEffect(catalogSchema);
const encodeCatalog = Schema.encodeEffect(catalogSchema);
const quotePath = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const compatible = (row: CatalogModel) =>
  row.id.trim().length > 0 && row.supportsChat !== false && row.supportsTools !== false;

function explicitCatalog(args: string) {
  const value = tokenizeCliArgs(args)
    .map((arg) => arg.replace(/^(?:--config=|-c=?)/u, ""))
    .findLast((arg) => /^model_catalog_json\s*=/u.test(arg))
    ?.split(/=(.*)/su)[1]
    ?.trim();
  if (!value) return undefined;
  return value.replace(/^["']|["']$/gu, "").replaceAll("\\\\", "\\");
}

export function discoveredCodexModels(
  rows: readonly CatalogModel[],
  pinned: readonly Readonly<Record<string, unknown>>[],
  instructions: string,
) {
  const seen = new Set(pinned.map((m) => m.slug));
  const models = [...pinned];
  for (const row of rows) {
    if (seen.has(row.id) || !compatible(row)) continue;
    seen.add(row.id);
    models.push({
      slug: row.id,
      display_name: row.name,
      description: "",
      priority: models.length,
      visibility: "list",
      supported_in_api: true,
      shell_type: "unified_exec",
      base_instructions: instructions,
      supported_reasoning_levels: [],
      input_modalities: ["text"],
      support_verbosity: false,
      supports_search_tool: false,
      truncation_policy: { mode: "tokens", limit: 10000 },
      experimental_supported_tools: [],
      ...(row.contextLength
        ? { context_window: row.contextLength, max_context_window: row.contextLength }
        : {}),
    });
  }
  return models;
}

export const makeCodexDiscovery = Effect.fn("CodexDiscovery.make")(function* (input: {
  readonly config: CodexSettings;
  readonly instanceId: string;
  readonly cacheDir: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly credentials: NodeJS.ProcessEnv;
  readonly request?: typeof globalThis.fetch;
}) {
  const { config, environment } = input;
  const disabled = { settings: () => config, refresh: Effect.undefined };
  if (!config.enabled || !config.autoDiscoverModels || config.setupMode === "managed")
    return disabled;
  if (!config.modelCatalogUrl || environment.T3CODE_CODEX_LAUNCH_ARGS?.trim())
    return {
      ...disabled,
      refresh: Effect.succeed(
        !config.modelCatalogUrl
          ? "Set a model catalog URL to enable discovery."
          : "Codex launch arguments are overridden by the environment. Model discovery is disabled.",
      ),
    };
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const pinnedPath = explicitCatalog(config.launchArgs);
  const identity = [
    input.instanceId,
    config.modelCatalogUrl,
    config.modelCatalogApiKeyEnv,
    config.launchArgs,
    config.homePath,
  ].join("\0");
  const key = Hex.encode(
    yield* digest.digest(Digest.sha256, new TextEncoder().encode(identity)).pipe(Effect.orDie),
  );
  const filePath = path.join(input.cacheDir, "codex-models", key + ".json");
  const override = "model_catalog_json=" + (yield* quotePath(filePath).pipe(Effect.orDie));
  const discovered = {
    ...config,
    launchArgs: config.launchArgs + ' -c "' + override.replace(/["\\$`]/gu, "\\$&") + '"',
  };
  const read = (file: string) => fs.readFileString(file).pipe(Effect.flatMap(parseCatalog));
  const validCatalog = (models: readonly Readonly<Record<string, unknown>>[]) =>
    models.length > 0 &&
    models.every((model) => typeof model.slug === "string" && model.slug.trim().length > 0);
  let active = yield* read(filePath).pipe(
    Effect.map((c) => validCatalog(c.models)),
    Effect.orElseSucceed(() => false),
  );
  const bundled = Effect.gen(function* () {
    const binary = config.binaryPath || "codex";
    const result = yield* spawnAndCollect(
      binary,
      ChildProcess.make(binary, ["debug", "models", "--bundled"], {
        env: providerProbeEnvironment({
          ...environment,
          ...(config.homePath ? { CODEX_HOME: config.homePath } : {}),
        }),
        extendEnv: false,
      }),
    ).pipe(Effect.timeout("3 seconds"));
    const catalog = yield* parseCatalog(result.stdout);
    return catalog.models.find(
      (m) => m.visibility === "list" && typeof m.base_instructions === "string",
    )?.base_instructions;
  });
  let bundledInstructions: string | undefined;
  const refresh = Effect.gen(function* () {
    const rows = yield* fetchConfiguredModels(config, input.credentials, input.request);
    if (!rows.some(compatible))
      return yield* new ModelCatalogError({ reason: "No compatible models." });
    const pinned = pinnedPath ? (yield* read(pinnedPath)).models : [];
    if (pinnedPath && !validCatalog(pinned))
      return yield* new ModelCatalogError({ reason: "Invalid pinned catalog." });
    const instructions = pinned[0]?.base_instructions ?? bundledInstructions ?? (yield* bundled);
    if (typeof instructions !== "string" || !instructions)
      return yield* new ModelCatalogError({ reason: "Missing Codex instructions." });
    if (!pinned.length) bundledInstructions = instructions;
    const models = discoveredCodexModels(rows, pinned, instructions);
    const contents = yield* encodeCatalog({ models });
    const unchanged =
      active &&
      (yield* fs.readFileString(filePath).pipe(
        Effect.map((current) => current === contents),
        Effect.orElseSucceed(() => false),
      ));
    if (!unchanged) yield* writeFileStringAtomically({ filePath, contents });
    active = true;
    return undefined;
  }).pipe(
    Effect.orElseSucceed(() =>
      active
        ? "Model discovery failed. Using the last saved catalog."
        : "Model discovery failed. Check the catalog URL, API key variable and Codex configuration.",
    ),
  );
  return { settings: () => (active ? discovered : config), refresh };
});
