import { parse as parseToml } from "smol-toml";
import type { codexDiscoveryRoute } from "./CodexProvider.ts";
import type { CodexSettings } from "@t3tools/contracts/settings";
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
const isCatalogError = Schema.is(ModelCatalogError);
const quotePath = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const compatible = (row: CatalogModel) =>
  row.id.trim().length > 0 && row.supportsChat !== false && row.supportsTools !== false;

export function explicitCatalog(args: string) {
  const value = tokenizeCliArgs(args)
    .map((arg) => arg.replace(/^(?:--config=|-c=?)/u, ""))
    .findLast((arg) => /^model_catalog_json\s*=/u.test(arg))
    ?.split(/=(.*)/su)[1]
    ?.trim();
  if (!value) return undefined;
  if (!value.startsWith("'") && !value.startsWith('"')) return value;
  const decoded = parseToml("path=" + value).path;
  if (typeof decoded !== "string") throw new ModelCatalogError({ reason: "Invalid catalog path." });
  return decoded;
}

const catalogFromArgs = (args: string) =>
  Effect.try({
    try: () => explicitCatalog(args),
    catch: () => new ModelCatalogError({ reason: "Invalid catalog path." }),
  });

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

function allowsDiscovery(config: CodexSettings, environment: NodeJS.ProcessEnv) {
  return (
    config.enabled &&
    config.autoDiscoverModels !== false &&
    config.setupMode !== "managed" &&
    !environment.T3CODE_CODEX_LAUNCH_ARGS?.trim()
  );
}

export const makeCodexDiscovery = Effect.fn("CodexDiscovery.make")(function* (input: {
  readonly config: CodexSettings;
  readonly instanceId: string;
  readonly cacheDir: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly credentials: NodeJS.ProcessEnv;
  readonly request?: typeof globalThis.fetch;
  readonly pinnedPath?: string;
}) {
  const { config, environment } = input;
  const fallback = (warning?: string) => ({
    settings: config,
    warning,
    transient: false,
    candidate: undefined,
  });
  if (!allowsDiscovery(config, environment) || !config.modelCatalogUrl) {
    return { enabled: false, refresh: Effect.succeed(fallback()) };
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  const identity = [
    input.instanceId,
    config.modelCatalogUrl,
    config.modelCatalogApiKeyEnv,
    config.launchArgs,
    config.homePath,
    input.pinnedPath,
  ].join("\0");
  const key = Hex.encode(
    yield* digest.digest(Digest.sha256, new TextEncoder().encode(identity)).pipe(Effect.orDie),
  );
  const cachePath = path.join(input.cacheDir, "codex-models", "accepted-" + key + ".json");
  const directory = yield* fs
    .makeTempDirectoryScoped({ prefix: "t3-codex-models-" })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (!directory)
    return {
      enabled: false,
      refresh: Effect.succeed(fallback("Cannot create the Codex catalog directory.")),
    };
  const stage = Effect.fn("CodexDiscovery.stage")(function* (contents: string) {
    const revision = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(contents)),
    );
    const filePath = path.join(directory, revision + ".json");
    const override = "model_catalog_json=" + (yield* quotePath(filePath));
    const settings = {
      ...config,
      launchArgs: config.launchArgs + ' -c "' + override.replace(/["\\$`]/gu, "\\$&") + '"',
    };
    if (!(yield* fs.exists(filePath))) yield* writeFileStringAtomically({ filePath, contents });
    return settings;
  });
  const read = (file: string) => fs.readFileString(file).pipe(Effect.flatMap(parseCatalog));
  const validCatalog = (models: readonly Readonly<Record<string, unknown>>[]) =>
    models.length > 0 &&
    models.every((model) => typeof model.slug === "string" && model.slug.trim().length > 0);
  // Protected catalogs live only for the lifetime of the resolved provider credentials.
  let active = config.modelCatalogApiKeyEnv
    ? undefined
    : yield* Effect.gen(function* () {
        const contents = yield* fs.readFileString(cachePath);
        const catalog = yield* parseCatalog(contents);
        return validCatalog(catalog.models) ? yield* stage(contents) : undefined;
      }).pipe(Effect.orElseSucceed(() => undefined));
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
    const pinnedPath = input.pinnedPath || (yield* catalogFromArgs(config.launchArgs));
    const pinned = pinnedPath ? (yield* read(pinnedPath)).models : [];
    if (pinnedPath && !validCatalog(pinned))
      return yield* new ModelCatalogError({ reason: "Invalid pinned catalog." });
    const instructions = pinned[0]?.base_instructions ?? bundledInstructions ?? (yield* bundled);
    if (typeof instructions !== "string" || !instructions)
      return yield* new ModelCatalogError({ reason: "Missing Codex instructions." });
    if (!pinned.length) bundledInstructions = instructions;
    const models = discoveredCodexModels(rows, pinned, instructions);
    const contents = yield* encodeCatalog({ models });
    const settings = yield* stage(contents);
    const accept = Effect.gen(function* () {
      if (!config.modelCatalogApiKeyEnv && settings.launchArgs !== active?.launchArgs)
        yield* writeFileStringAtomically({ filePath: cachePath, contents });
      active = settings;
    });
    return {
      settings,
      warning: undefined,
      transient: false,
      candidate: {
        accept,
        // model/list omits hidden entries even when Codex loaded the file successfully.
        slugs: models
          .filter((model) => model.visibility === undefined || model.visibility === "list")
          .map((model) => model.slug),
        previous: active ?? config,
      },
    };
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (isCatalogError(error) && error.authorizationFailed) {
          active = undefined;
          if (!config.modelCatalogApiKeyEnv)
            yield* fs.remove(cachePath, { force: true }).pipe(Effect.ignore);
          return fallback(
            "Model catalog authorization failed. Check HTTPS and the configured API key variable.",
          );
        }
        const transient = isCatalogError(error) && error.transient === true;
        return {
          ...fallback(
            active
              ? "Model discovery failed. Using the last saved catalog."
              : transient
                ? "Could not load the gateway's model list. Refresh to try again."
                : "Model discovery failed. Check the catalog URL, API key variable and Codex configuration.",
          ),
          settings: active ?? config,
          transient,
        };
      }),
    ),
  );
  return { enabled: true, refresh };
});

type Discovery = Effect.Success<ReturnType<typeof makeCodexDiscovery>>;

export const probeDiscoveredCatalog = Effect.fn("CodexDiscovery.probe")(function* <
  Draft extends { status: string; models: readonly { slug: string }[] },
  E,
  R,
>(
  discovery: Discovery,
  probe: (settings: CodexSettings) => Effect.Effect<Draft, E, R>,
  quiet = false,
) {
  const { settings, candidate, warning, transient } = yield* discovery.refresh;
  const draft = yield* probe(settings);
  if (candidate) {
    const reported = new Set(draft.models.map((model) => model.slug));
    if (
      draft.status === "ready" &&
      candidate.slugs.every((slug) => typeof slug === "string" && reported.has(slug))
    ) {
      const saved = yield* candidate.accept.pipe(Effect.isSuccess);
      if (saved) return { draft, settings };
    }
    const previous = yield* probe(candidate.previous);
    return {
      settings: candidate.previous,
      draft:
        !quiet && previous.status === "ready"
          ? {
              ...previous,
              status: "warning" as const,
              message:
                "Codex could not load the updated catalog. Keeping the previous configuration.",
            }
          : previous,
    };
  }
  return {
    settings,
    // A warning status would take the working pinned models out of the pickers.
    draft:
      !warning || draft.status !== "ready"
        ? draft
        : !quiet
          ? { ...draft, status: "warning" as const, message: warning }
          : transient
            ? { ...draft, message: warning, modelsIncomplete: true }
            : draft,
  };
});

type Route = ReturnType<typeof codexDiscoveryRoute>;

export function resolveDiscoveryTarget(config: CodexSettings, route: Route) {
  if (config.autoDiscoverModels === false || config.setupMode === "managed" || !config.enabled)
    return undefined;
  const url = config.modelCatalogUrl || route?.url;
  if (!url) return undefined;
  // A catalog override must never reroute the inference credential.
  const key = config.modelCatalogApiKeyEnv || (url === route?.url ? route.key : "");
  return { url, key, pinnedPath: route?.pinnedPath ?? "" };
}

export function makeCodexCatalogProbe(input: Parameters<typeof makeCodexDiscovery>[0]) {
  const { config } = input;
  let current:
    | { target: NonNullable<Route>; discovery: Discovery; settings: CodexSettings }
    | undefined;
  const allowed = () => allowsDiscovery(config, input.environment);
  const check = Effect.fn("CodexDiscovery.check")(function* <
    Draft extends { status: string; models: readonly { slug: string }[] },
    E,
    R,
  >(
    probe: (
      settings: CodexSettings,
      onRoute?: (route: Route) => void,
    ) => Effect.Effect<Draft, E, R>,
  ) {
    if (!allowed()) {
      current = undefined;
      return { draft: yield* probe(config), settings: config, active: false };
    }
    // A CLI pin is known without config/read. Probe the accepted catalog first so an
    // unchanged revision needs only one launch. Preserve the seed path for the next merge.
    const pin = yield* catalogFromArgs(config.launchArgs).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const previous = pin && config.modelCatalogUrl ? current : undefined;
    const initial = previous?.settings ?? config;
    let route: Route;
    let observedRoute = false;
    const original = yield* probe(initial, (value) => {
      observedRoute = true;
      route = value && previous ? { ...value, pinnedPath: previous.target.pinnedPath } : value;
    });
    // A failed check may leave the previous snapshot published. Its catalog still owns
    // those models until config/read confirms a route change or discovery is disabled.
    if (!observedRoute && original.status !== "ready" && allowed() && current) {
      return { draft: original, settings: initial, active: false };
    }
    const target = resolveDiscoveryTarget(config, route);
    if (!target || !allowed()) {
      current = undefined;
      return {
        draft: initial === config ? original : yield* probe(config),
        settings: config,
        active: false,
      };
    }
    if (
      !current ||
      current.target.url !== target.url ||
      current.target.key !== target.key ||
      current.target.pinnedPath !== target.pinnedPath
    ) {
      const discovery = yield* makeCodexDiscovery({
        ...input,
        pinnedPath: target.pinnedPath,
        config: { ...config, modelCatalogUrl: target.url, modelCatalogApiKeyEnv: target.key },
      });
      current = { target, discovery, settings: config };
    }
    const { discovery } = current;
    const result = yield* probeDiscoveredCatalog(
      discovery,
      (settings) =>
        settings.launchArgs === initial.launchArgs ? Effect.succeed(original) : probe(settings),
      !config.modelCatalogUrl,
    );
    current.settings = result.settings;
    return { ...result, active: discovery.enabled && allowed() };
  });
  return { check, enabled: () => allowed() && current?.discovery.enabled === true };
}
