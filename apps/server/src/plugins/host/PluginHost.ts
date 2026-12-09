// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeURL from "node:url";

import {
  type ActivePluginDescriptor,
  type ActivePluginsResponse,
  type PluginBootReport,
  type PluginConfigSchema,
  type PluginConfigValues,
  PluginConfigValues as PluginConfigValuesSchema,
  type PluginInstallRecord,
  type PluginRenderFailure,
  type PluginSafeModeDisabledRecord,
  type RefreshPluginManifest,
  pluginClientRoutePath,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import type { PluginServerContext } from "../contracts.ts";
import { watchEnablementRequests } from "../enablement/commands.ts";
import * as HostVersion from "../hostVersion.ts";
import {
  pluginConfigPath,
  pluginDataDir,
  pluginPackageDir,
  pluginSqlitePath,
  pluginsRootDir,
} from "../paths.ts";
import { watchPluginRegistry } from "../registry.ts";
import { isPackageRelativePath, isPluginId, validateManifest } from "./manifest.ts";
import type { PluginStateBusyError } from "../stateLock.ts";
import { readRegistry, updateRegistry } from "./registryFile.ts";

type RouteHandler = Parameters<PluginServerContext["registerHttpRoute"]>[1];
type Dispose = Parameters<PluginServerContext["onDispose"]>[0];

type ClientPackage = {
  readonly packageRoot: string;
  readonly entry: string;
  readonly serverPath?: string | undefined;
};

class PluginLoadError extends Schema.TaggedError<
  PluginLoadError,
  { readonly brand: unique symbol }
>()("PluginLoadError", {
  detail: Schema.String,
  incompatible: Schema.optionalKey(Schema.Boolean),
}) {
  override get message() {
    return this.detail;
  }
}

type ActivePlugin = {
  readonly activationId: string;
  readonly record: PluginInstallRecord;
  readonly manifest: RefreshPluginManifest;
  readonly routes: ReadonlyMap<string, RouteHandler>;
  readonly client: ClientPackage | undefined;
  readonly scope: Scope.Closeable;
};

type PluginSnapshot = {
  readonly active: ReadonlyMap<string, ActivePlugin>;
  readonly records: ReadonlyArray<PluginInstallRecord>;
};

const disabledReason = (record: PluginInstallRecord) =>
  record.lastError ?? "Plugin was previously disabled in safe mode.";

const describePlugins = ({
  active,
  records,
}: PluginSnapshot): ReadonlyArray<ActivePluginDescriptor> =>
  records.map((record): ActivePluginDescriptor => {
    const plugin = active.get(record.id);
    if (plugin === undefined) {
      return {
        pluginId: record.id,
        title: record.title ?? record.packageName,
        slots: [],
        status: record.status,
        ...(record.status === "safe_disabled" ? { lastError: disabledReason(record) } : {}),
        ...(record.failureStage === undefined ? {} : { failureStage: record.failureStage }),
      };
    }
    const { manifest, client } = plugin;
    return {
      pluginId: record.id,
      title: manifest.title,
      slots: manifest.slots,
      status: "enabled",
      ...(manifest.icon === undefined ? {} : { icon: manifest.icon }),
      ...(manifest.configSchema === undefined ? {} : { configSchema: manifest.configSchema }),
      ...(client === undefined
        ? {}
        : {
            activationId: plugin.activationId,
            clientUrl: pluginClientRoutePath(
              record.id,
              client.entry.split("/").map(encodeURIComponent).join("/"),
            ),
          }),
    };
  });

function configValuesForSchema(schema: PluginConfigSchema, values: PluginConfigValues) {
  return Object.fromEntries(
    Object.entries(values).filter(([key, value]) => {
      const field = Object.hasOwn(schema, key) ? schema[key] : undefined;
      return field?.type === "enum"
        ? typeof value === "string" && field.options.includes(value)
        : field?.type === typeof value;
    }),
  );
}

const configDocument = Schema.fromJsonString(PluginConfigValuesSchema);
const decodeConfig = Schema.decodeUnknownEffect(configDocument);
const encodeConfig = Schema.encodeEffect(configDocument);

export class InvalidPluginConfig extends Schema.TaggedError<
  InvalidPluginConfig,
  { readonly brand: unique symbol }
>()("InvalidPluginConfig", {}) {}

const emptyReport: PluginBootReport = { active: [], disabled: [], safeModeDisabled: [] };
const decodePackageJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class PluginHost extends Context.Service<
  PluginHost,
  {
    readonly boot: Effect.Effect<PluginBootReport>;
    readonly list: Effect.Effect<ActivePluginsResponse>;
    readonly refresh: Effect.Effect<PluginBootReport>;
    readonly config: (
      pluginId: string,
      values?: PluginConfigValues,
    ) => Effect.Effect<
      PluginConfigValues | undefined,
      InvalidPluginConfig | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly setEnabled: (
      pluginId: string,
      enabled: boolean,
    ) => Effect.Effect<
      PluginInstallRecord,
      PluginLoadError | PluginStateBusyError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly reportRenderFailure: (
      pluginId: string,
      failure: PluginRenderFailure,
    ) => Effect.Effect<
      PluginInstallRecord,
      PluginLoadError | PluginStateBusyError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly findRoute: (
      pluginId: string,
      subPath: string,
    ) => Effect.Effect<RouteHandler | undefined>;
    readonly resolveClientFile: (
      pluginId: string,
      assetPath: string,
    ) => Effect.Effect<string | undefined>;
  }
>()("t3/plugins/host/PluginHost") {}

const activationTimeout = "5 seconds";
const cleanupTimeout = "1 second";

const errorMessage = (error: unknown) => {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Plugin code failed.";
};

const make = Effect.fn("PluginHost.make")(function* (
  stateDir: string,
  hostVersion: string,
  watch = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  const snapshot = yield* Ref.make<PluginSnapshot>({ active: new Map(), records: [] });
  const changes = yield* Semaphore.make(1);

  const isWithin = (root: string, file: string) => {
    const relative = path.relative(root, file);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };

  const resolvePackageFile = Effect.fn("PluginHost.resolvePackageFile")(function* (
    root: string,
    relative: string,
  ) {
    const file = yield* fs.realPath(path.resolve(root, relative));
    if (!isWithin(root, file) || (yield* fs.stat(file)).type !== "File") {
      return yield* new PluginLoadError({
        detail: "Plugin entry or asset is outside its package or is not a file.",
      });
    }
    return file;
  });

  const disposeCallbacks = (pluginId: string, callbacks: ReadonlyArray<Dispose>) =>
    Effect.forEach(
      [...callbacks].reverse(),
      (callback) =>
        Effect.tryPromise({
          try: async () => callback(),
          catch: (error) => new PluginLoadError({ detail: errorMessage(error) }),
        }).pipe(
          Effect.timeout(cleanupTimeout),
          Effect.catch((error) =>
            Effect.logWarning("Plugin cleanup failed", { pluginId, error: error.message }),
          ),
        ),
      { discard: true },
    );

  const activatePlugin = Effect.fn("PluginHost.activatePlugin")(function* (
    record: PluginInstallRecord,
    manifest: RefreshPluginManifest,
    packageRoot: string,
    pluginScope: Scope.Closeable,
  ) {
    const serverPath =
      manifest.server === undefined
        ? undefined
        : yield* resolvePackageFile(packageRoot, manifest.server);
    const entry = manifest.client?.replace(/^\.\//, "");
    if (entry !== undefined) yield* resolvePackageFile(packageRoot, entry);

    const dataDir = pluginDataDir(stateDir, record.id);
    yield* fs.makeDirectory(dataDir, { recursive: true, mode: 0o700 });
    let registering = true;
    const routes = new Map<string, RouteHandler>();
    const callbacks: Dispose[] = [];
    const ctx: PluginServerContext = Object.freeze({
      pluginId: record.id,
      dataDir,
      sqlitePath: pluginSqlitePath(stateDir, record.id),
      registerHttpRoute(subPath: string, handler: RouteHandler) {
        if (!registering) return;
        const route = subPath.replace(/^\/+/, "").replace(/^\.\//, "");
        if (route !== "" && !isPackageRelativePath(route)) {
          throw new Error("Invalid plugin HTTP route path.");
        }
        if (routes.has(route)) throw new Error(`Duplicate plugin HTTP route: ${subPath}`);
        routes.set(route, handler);
      },
      onDispose(callback: Dispose) {
        if (registering) callbacks.push(callback);
      },
    });
    if (serverPath !== undefined) {
      const entryRevision = NodeCrypto.createHash("sha256")
        .update(yield* fs.readFile(serverPath))
        .digest("hex");
      const serverUrl = NodeURL.pathToFileURL(serverPath);
      serverUrl.searchParams.set("refresh", entryRevision);
      yield* Effect.uninterruptibleMask((restore) =>
        restore(
          Effect.tryPromise({
            try: async () => {
              const module: { readonly activate?: (context: PluginServerContext) => unknown } =
                await import(serverUrl.href);
              if (!registering) return;
              if (typeof module.activate !== "function") {
                throw new Error("Plugin server module must export activate(ctx).");
              }
              await module.activate(ctx);
            },
            catch: (error) => new PluginLoadError({ detail: errorMessage(error) }),
          }).pipe(
            Effect.timeoutOrElse({
              duration: activationTimeout,
              orElse: () =>
                Effect.fail(
                  new PluginLoadError({
                    detail: `Plugin activation timed out after ${activationTimeout}.`,
                  }),
                ),
            }),
          ),
        ).pipe(
          Effect.onExit((exit) => {
            registering = false;
            // Failed activation never publishes its staged routes.
            const cleanup = disposeCallbacks(record.id, callbacks);
            return exit._tag === "Success" ? Scope.addFinalizer(pluginScope, cleanup) : cleanup;
          }),
        ),
      );
    }

    const client = entry === undefined ? undefined : { packageRoot, entry, serverPath };
    return {
      activationId: NodeCrypto.randomUUID(),
      record,
      manifest,
      routes,
      client,
      scope: pluginScope,
    } satisfies ActivePlugin;
  });

  const load = Effect.fn("PluginHost.load")(function* (record: PluginInstallRecord) {
    if (!isPluginId(record.id)) {
      return yield* new PluginLoadError({ detail: "Invalid registered plugin identifier." });
    }
    const packageRoot = yield* fs.realPath(pluginPackageDir(stateDir, record.id));
    const pkg = yield* fs.readFileString(path.join(packageRoot, "package.json"));
    const pkgJson = yield* decodePackageJson(pkg).pipe(
      Effect.mapError(
        () => new PluginLoadError({ detail: "Plugin package.json is not valid JSON." }),
      ),
    );
    const result = validateManifest(pkgJson, hostVersion, {
      acceptRisk: record.acceptedRisk === true,
    });
    if (!result.ok) {
      return yield* new PluginLoadError({
        detail: result.reason,
        ...(result.incompatible ? { incompatible: true } : {}),
      });
    }
    if (result.manifest.id !== record.id) {
      return yield* new PluginLoadError({
        detail: "Plugin manifest id does not match its install record.",
      });
    }
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const pluginScope = yield* Scope.fork(scope);
        return yield* restore(
          activatePlugin(record, result.manifest, packageRoot, pluginScope),
        ).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Scope.close(pluginScope, exit) : Effect.void,
          ),
        );
      }),
    );
  });

  const reconcile = changes.withPermits(1)(
    Effect.gen(function* () {
      const registry = yield* readRegistry(stateDir);
      const enabled = new Set(
        registry.plugins.filter((record) => record.status === "enabled").map((record) => record.id),
      );
      const active = new Map((yield* Ref.get(snapshot)).active);
      const removed: ActivePlugin[] = [];
      for (const [id, plugin] of active) {
        if (enabled.has(id)) continue;
        active.delete(id);
        removed.push(plugin);
      }
      if (removed.length > 0) {
        yield* Ref.set(snapshot, { active: new Map(active), records: registry.plugins });
        yield* Effect.forEach(removed, (plugin) => Scope.close(plugin.scope, Exit.void), {
          discard: true,
        });
      }

      const failures = new Map<string, Pick<PluginInstallRecord, "lastError" | "failureStage">>();
      for (const record of registry.plugins) {
        if (record.status !== "enabled" || active.has(record.id)) continue;
        const loaded = yield* load(record).pipe(Effect.result);
        if (loaded._tag === "Success") {
          active.set(record.id, loaded.success);
          continue;
        }
        const reason = loaded.failure.message;
        failures.set(record.id, {
          lastError: reason,
          failureStage:
            loaded.failure._tag === "PluginLoadError" && loaded.failure.incompatible
              ? "compatibility"
              : "activation",
        });
        yield* Effect.logWarning("Refresh plugin entered safe mode", {
          pluginId: record.id,
          reason,
        });
      }

      const markFailed = (plugins: ReadonlyArray<PluginInstallRecord>) =>
        plugins.map((record): PluginInstallRecord => {
          const failure = failures.get(record.id);
          return failure && record.status === "enabled"
            ? { ...record, status: "safe_disabled", ...failure }
            : record;
        });
      const records =
        failures.size === 0
          ? registry.plugins
          : yield* updateRegistry(stateDir, markFailed).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Failed to persist Refresh plugin safe mode", {
                  error: error.message,
                }).pipe(Effect.as(markFailed(registry.plugins))),
              ),
            );
      const safeModeDisabled: PluginSafeModeDisabledRecord[] = records
        .filter((record) => record.status === "safe_disabled")
        .map((record) => ({ ...record, reason: disabledReason(record) }));
      yield* Ref.set(snapshot, { active, records });
      return {
        active: Array.from(active.values(), (plugin) => plugin.record),
        disabled: records.filter((record) => record.status === "disabled"),
        safeModeDisabled,
      };
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Failed to read Refresh plugin registry", { error: error.message }).pipe(
          Effect.as(emptyReport),
        ),
      ),
    ),
  );

  const transition = Effect.fn("PluginHost.transition")(
    function* (pluginId: string, enabled: boolean, failure?: PluginRenderFailure) {
      const registry = yield* readRegistry(stateDir);
      const record = registry.plugins.find((entry) => entry.id === pluginId);
      const active = new Map((yield* Ref.get(snapshot)).active);
      const previous = active.get(pluginId);
      if (record === undefined) {
        return yield* new PluginLoadError({ detail: `Plugin "${pluginId}" is not installed.` });
      }
      if (failure && previous?.activationId !== failure.activationId) return record;
      if (enabled === (record.status === "enabled")) return record;

      const { lastError: _lastError, failureStage: _failureStage, ...metadata } = record;
      const title = previous?.manifest.title ?? metadata.title;
      const identity = { ...metadata, ...(title === undefined ? {} : { title }) };
      const next: PluginInstallRecord = failure
        ? {
            ...identity,
            status: "safe_disabled",
            lastError: failure.message,
            failureStage: "render",
          }
        : { ...identity, status: enabled ? "enabled" : "disabled" };
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const loaded = enabled ? yield* restore(load(next)) : undefined;
          const records = yield* updateRegistry(stateDir, (plugins) =>
            plugins.map((entry) => (entry.id === pluginId ? next : entry)),
          ).pipe(
            Effect.onError(() => (loaded ? Scope.close(loaded.scope, Exit.void) : Effect.void)),
          );
          if (loaded) {
            active.set(pluginId, loaded);
          } else {
            active.delete(pluginId);
          }
          yield* Ref.set(snapshot, { active, records });
          if (previous) yield* Scope.close(previous.scope, Exit.void);
          return next;
        }),
      );
    },
    (effect) =>
      changes
        .withPermits(1)(effect)
        .pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
  );

  const setEnabled = (pluginId: string, enabled: boolean) => transition(pluginId, enabled);
  const reportRenderFailure = (pluginId: string, failure: PluginRenderFailure) =>
    transition(pluginId, false, failure);

  const boot = yield* Effect.cached(
    Effect.gen(function* () {
      const report = yield* reconcile;
      if (watch) {
        yield* Effect.gen(function* () {
          const pending = yield* Queue.sliding<void>(1);
          yield* fs.makeDirectory(pluginsRootDir(stateDir), { mode: 0o700, recursive: true });
          yield* watchPluginRegistry(stateDir, () => Queue.offerUnsafe(pending, undefined));
          yield* watchEnablementRequests(stateDir, ({ pluginId, enabled }) =>
            setEnabled(pluginId, enabled),
          );
          yield* Queue.offer(pending, undefined);
          yield* Queue.take(pending).pipe(
            Effect.andThen(reconcile),
            Effect.forever,
            Effect.forkIn(scope),
          );
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to start Refresh plugin watchers", { error: error.message }),
          ),
        );
      }
      return report;
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(Scope.Scope, scope),
    ),
  );

  const findRoute = Effect.fn("PluginHost.findRoute")(function* (
    pluginId: string,
    subPath: string,
  ) {
    return (yield* Ref.get(snapshot)).active.get(pluginId)?.routes.get(subPath);
  });

  const resolveClientFile = Effect.fn("PluginHost.resolveClientFile")(function* (
    pluginId: string,
    assetPath: string,
  ) {
    const client = (yield* Ref.get(snapshot)).active.get(pluginId)?.client;
    if (
      !client ||
      !isPackageRelativePath(assetPath) ||
      assetPath
        .split("/")
        .some((part) => part.startsWith(".") || part === "node_modules" || part === "package.json")
    )
      return;
    const entryDir = path.dirname(client.entry);
    if (
      !isWithin(
        path.resolve(client.packageRoot, entryDir),
        path.resolve(client.packageRoot, assetPath),
      )
    )
      return;
    const file = yield* resolvePackageFile(client.packageRoot, assetPath).pipe(Effect.option);
    if (
      Option.isNone(file) ||
      file.value === client.serverPath ||
      !isWithin(path.resolve(client.packageRoot, entryDir), file.value)
    )
      return;
    return file.value;
  });

  const config = Effect.fn("PluginHost.config")(
    function* (pluginId: string, values?: PluginConfigValues) {
      const schema = (yield* Ref.get(snapshot)).active.get(pluginId)?.manifest.configSchema;
      if (schema === undefined) return;
      const filePath = pluginConfigPath(stateDir, pluginId);
      if (values !== undefined) {
        if (
          Object.keys(configValuesForSchema(schema, values)).length !== Object.keys(values).length
        ) {
          return yield* new InvalidPluginConfig();
        }
        yield* writeFileStringAtomically({ filePath, contents: yield* encodeConfig(values) });
        return values;
      }
      const saved = yield* fs.readFileString(filePath).pipe(
        Effect.flatMap(decodeConfig),
        Effect.catchIf(
          (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
          () => Effect.succeed({}),
        ),
      );
      return configValuesForSchema(schema, saved);
    },
    (effect) =>
      changes
        .withPermits(1)(effect)
        .pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
  );

  return PluginHost.of({
    boot,
    refresh: reconcile.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    ),
    config,
    list: Ref.get(snapshot).pipe(
      Effect.map((value) => ({ hostVersion, plugins: describePlugins(value) })),
    ),
    setEnabled,
    reportRenderFailure,
    findRoute,
    resolveClientFile,
  });
});

export const layer = Layer.effect(
  PluginHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const version = yield* HostVersion.RefreshHostVersion;
    return yield* make(config.stateDir, version.version, true);
  }),
);

export const setPluginEnabledOffline = Effect.fn("PluginHost.setEnabledOffline")(function* (
  stateDir: string,
  hostVersion: string,
  pluginId: string,
  enabled: boolean,
) {
  const host = yield* make(stateDir, hostVersion);
  return yield* host.setEnabled(pluginId, enabled);
});
