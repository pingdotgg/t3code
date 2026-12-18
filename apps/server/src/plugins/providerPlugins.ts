import {
  ProviderDriverKind,
  ProviderPreparationPresets,
  UsageProviderKind,
  type ServerProviderPlugin,
} from "@t3tools/contracts";
import {
  decodeProviderPluginSelection,
  planProviderOwnership,
  validateProviderPluginIdentity,
  validateProviderReleaseCompatibility,
  type ProviderOwnership,
  type ProviderPluginRelease,
  type ProviderPluginSelection,
} from "@t3tools/plugin-api/release";
import type { ServerProviderPlugin as ServerProviderContribution } from "@t3tools/plugin-api/server";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { providerSecretFieldsOf, rememberProviderSecretFields } from "../settingsSecrets.ts";
import {
  BUILT_IN_DRIVERS,
  BUILT_IN_USAGE_DRIVERS,
  type BuiltInDriversEnv,
  type BuiltInUsageReadersEnv,
} from "../provider/builtInDrivers.ts";
import { loadNodePluginArtifact, validateNodePluginArtifact } from "./nodeArtifact.ts";
import { ProviderPluginError } from "./ProviderPluginError.ts";
import {
  createPreparedProviderInputs,
  validateProviderPreparations,
  withProviderPreparations,
  type ProviderPreparationBinding,
} from "./providerPreparation.ts";

const Callable = Schema.declare(Predicate.isFunction);
const Driver = Schema.Struct({
  driverKind: ProviderDriverKind,
  metadata: Schema.Struct({
    displayName: Schema.NonEmptyString,
    snapshotOmitsDisplayName: Schema.optionalKey(Schema.Boolean),
    supportsMultipleInstances: Schema.optionalKey(Schema.Boolean),
    hasDefaultInstance: Schema.optionalKey(Schema.Boolean),
  }),
  configSchema: Schema.declare<Schema.Top>(Schema.isSchema),
  defaultConfig: Callable,
  create: Callable,
  usage: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("transcripts"),
        provider: UsageProviderKind,
        directories: Callable,
        format: Schema.Struct({
          selectFields: Schema.Record(Schema.String, Schema.Unknown),
          usageMarkers: Schema.NonEmptyArray(Schema.String),
          parseLine: Callable,
          parseProjected: Callable,
        }),
      }),
      Schema.Struct({
        kind: Schema.Literal("scan"),
        provider: UsageProviderKind,
        scan: Callable,
      }),
    ]),
  ),
});
const decodeDriver = Schema.decodeUnknownSync(Driver);
const decodePresets = Schema.decodeUnknownEffect(ProviderPreparationPresets);

type ProviderRemoteLoader = (release: ProviderPluginRelease) => Promise<unknown>;

const loadRemote: ProviderRemoteLoader = async (release) => {
  const { providerNodeShares } = await import("./providerShares.ts");
  return loadNodePluginArtifact(
    { pluginId: release.pluginId, releaseId: release.releaseId, artifact: release.artifacts.node },
    providerNodeShares,
  );
};

const loadRelease = Effect.fn("ProviderPlugins.loadRelease")(function* (
  release: ProviderPluginRelease,
  loader: ProviderRemoteLoader,
) {
  yield* Effect.try({
    try: () => {
      validateProviderReleaseCompatibility(release, providerHostCompatibility);
      validateNodePluginArtifact(release.artifacts.node);
    },
    catch: (cause) => new ProviderPluginError({ stage: "compatibility", cause }),
  });
  const remote = yield* Effect.tryPromise({
    try: () => loader(release),
    catch: (cause) => new ProviderPluginError({ stage: "load", cause }),
  });
  const contribution = yield* Effect.try({
    try: () => {
      validateProviderPluginIdentity(remote, release, "node");
      const { providerPlugin } = remote as {
        providerPlugin: ServerProviderContribution<BuiltInDriversEnv, BuiltInUsageReadersEnv>;
      };
      for (const { driver } of providerPlugin.providers) decodeDriver(driver);
      validateProviderPreparations(providerPlugin.preparations, release);
      return providerPlugin;
    },
    catch: (cause) => new ProviderPluginError({ stage: "exports", cause }),
  });
  for (const { localId, driver } of contribution.providers) {
    const declaration = release.providers.find((provider) => provider.localId === localId)!;
    if (declaration.usageOrder !== undefined && driver.usage === undefined) {
      return yield* new ProviderPluginError({
        stage: "exports",
        cause: new Error("The selected usage reader is missing."),
      });
    }
    yield* Effect.try({
      try: () => {
        // oxlint-disable-next-line t3code/no-inline-schema-compile -- Each independently loaded driver codec is compiled once before catalog publication.
        return Schema.decodeEffect(driver.configSchema)(driver.defaultConfig());
      },
      catch: (cause) => new ProviderPluginError({ stage: "exports", cause }),
    }).pipe(
      Effect.flatten,
      Effect.mapError((cause) => new ProviderPluginError({ stage: "exports", cause })),
    );
  }
  return contribution;
}, Effect.timeout("10 seconds"));

export const loadProviderPlugins = Effect.fn("ProviderPlugins.loadProviderPlugins")(function* (
  input: ProviderPluginSelection,
  loader: ProviderRemoteLoader = loadRemote,
  retainedOwners: ReadonlyArray<ProviderOwnership> = [],
  source?: {
    readonly stateDir: string;
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
  },
) {
  const { selection, owners } = yield* Effect.try({
    try: () => {
      const selection = decodeProviderPluginSelection(input);
      const owners = planProviderOwnership(
        selection,
        retainedOwners,
        BUILT_IN_DRIVERS.map((driver) => driver.driverKind),
      );
      return { selection, owners };
    },
    catch: (cause) => new ProviderPluginError({ stage: "selection", cause }),
  });
  const drivers = new Map(
    BUILT_IN_DRIVERS.map((driver, order) => [driver.driverKind, { driver, order }]),
  );
  const usageDrivers = new Map(
    BUILT_IN_USAGE_DRIVERS.map((driver, order) => [driver.driverKind, { driver, order }]),
  );
  const providerPlugins: Array<ServerProviderPlugin> = [];
  const preparations: Array<ProviderPreparationBinding<BuiltInDriversEnv>> = [];
  const secretFields = new Map<string, ReadonlyArray<string>>();

  for (const { enabled, release } of selection.plugins) {
    const driverKinds = release.providers.map(({ driverKind }) => driverKind);
    // Selection owns the slot even when disabled, incompatible or unavailable.
    for (const provider of release.providers) {
      drivers.delete(provider.driverKind);
      usageDrivers.delete(provider.driverKind);
    }
    const contribution = enabled
      ? yield* loadRelease(release, loader).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Selected provider plugin is unavailable", {
              pluginId: release.pluginId,
              stage: error._tag === "ProviderPluginError" ? error.stage : "timeout",
            }).pipe(Effect.as(undefined)),
          ),
        )
      : undefined;
    if (contribution !== undefined) {
      for (const { localId, driver } of contribution.providers) {
        const declaration = release.providers.find((provider) => provider.localId === localId)!;
        const fields = providerSecretFieldsOf(driver.configSchema);
        rememberProviderSecretFields(driver.driverKind, fields);
        secretFields.set(driver.driverKind, fields);
        drivers.set(driver.driverKind, { driver, order: declaration.driverOrder });
        if (declaration.usageOrder !== undefined) {
          usageDrivers.set(driver.driverKind, { driver, order: declaration.usageOrder });
        }
      }
      yield* Effect.logInfo("Loaded provider plugin", {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        driverKinds,
      });
    }
    const preparationPresets: NonNullable<ServerProviderPlugin["preparationPresets"]>[number][] =
      [];
    for (const implementation of contribution?.preparations ?? []) {
      const { declaration, listPresets } = implementation;
      const choices =
        listPresets && source
          ? yield* Effect.suspend(() => listPresets({ stateDir: source.stateDir })).pipe(
              Effect.provideService(FileSystem.FileSystem, source.fs),
              Effect.provideService(Path.Path, source.path),
              Effect.flatMap(decodePresets),
              Effect.map((rows) =>
                new Set(rows.map(({ id }) => id)).size === rows.length ? rows : [],
              ),
              Effect.timeout("1 second"),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed([]),
              ),
            )
          : [];
      if (declaration.presets) {
        preparationPresets.push({ driverKinds: declaration.driverKinds, choices });
      }
      preparations.push({ ...release, declaration, presets: choices, implementation });
    }
    providerPlugins.push({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      driverKinds,
      available: contribution !== undefined,
      ...(preparationPresets.length ? { preparationPresets } : {}),
    });
  }
  const ordered = <R, UsageR>(
    catalog: ReadonlyMap<
      ProviderDriverKind,
      { readonly driver: AnyProviderDriver<R, UsageR>; readonly order: number }
    >,
  ) =>
    Array.from(catalog.values())
      .sort(
        (a, b) =>
          a.order - b.order ||
          (a.driver.driverKind < b.driver.driverKind
            ? -1
            : a.driver.driverKind > b.driver.driverKind
              ? 1
              : 0),
      )
      .map(({ driver }) => driver);
  const preparedInputs = createPreparedProviderInputs();
  return {
    drivers: ordered(drivers).map((driver) =>
      withProviderPreparations(driver, preparations, preparedInputs),
    ),
    preparedInputs,
    usageDrivers: ordered(usageDrivers),
    providerPlugins: Object.freeze(providerPlugins),
    // Owners carry what the loaded artifact declared, so the ledger outlives the artifact.
    owners: owners.map((owner) => {
      const fields = secretFields.get(owner.driverKind);
      return fields === undefined ? owner : Object.freeze({ ...owner, secretFields: fields });
    }),
  };
});
