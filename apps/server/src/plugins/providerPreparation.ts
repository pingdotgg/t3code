import {
  ProviderPreparationDeclaration,
  ProviderPreparationPatch,
  type ProviderPreparationImplementation,
} from "@t3tools/plugin-api/provider-preparation";
import type { ProviderPluginIdentity, ProviderPluginRelease } from "@t3tools/plugin-api/release";
import type {
  AnyProviderDriver,
  ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { isProviderPreparationVariable } from "@t3tools/contracts";
import type {
  ModelSelection,
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { providerSecretFieldsOf, SECRET_REDACTED } from "../settingsSecrets.ts";
import {
  availablePreparations,
  preparationEnvironmentName,
  providerPreparationSelection,
} from "./providerPreparationSelection.ts";

const Preparation = Schema.Struct({
  declaration: ProviderPreparationDeclaration,
  prepare: Schema.declare(Predicate.isFunction),
  listPresets: Schema.optionalKey(Schema.declare(Predicate.isFunction)),
});
const decodePreparations = Schema.decodeUnknownSync(Schema.Array(Preparation));
const equivalentDeclaration = Schema.toEquivalence(ProviderPreparationDeclaration);
const decodePatch = Schema.decodeUnknownEffect(ProviderPreparationPatch);
const decodeConfig = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json));
const decodeRecord = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));

export function validateProviderPreparations(input: unknown, release: ProviderPluginRelease): void {
  const implementations = decodePreparations(input === undefined ? [] : input, {
    onExcessProperty: "error",
  });
  const declarations = release.preparations ?? [];
  if (implementations.length !== declarations.length)
    throw new Error("A provider plugin exported a different preparation catalog.");
  const seen = new Set<string>();
  const driverKinds = new Set<ProviderDriverKind>();
  for (const implementation of implementations) {
    const declaration = declarations.find(
      ({ localId }) => localId === implementation.declaration.localId,
    );
    if (
      declaration === undefined ||
      seen.has(declaration.localId) ||
      declaration.driverKinds.some((driver) => driverKinds.has(driver)) ||
      (declaration.presets === true) !== (implementation.listPresets !== undefined) ||
      !equivalentDeclaration(declaration, implementation.declaration)
    )
      throw new Error("A provider plugin exported an undeclared preparation.");
    seen.add(declaration.localId);
    for (const driver of declaration.driverKinds) driverKinds.add(driver);
  }
}

export interface ProviderPreparationBinding<R> extends ProviderPluginIdentity {
  readonly declaration: ProviderPreparationDeclaration;
  readonly presets: ReadonlyArray<{ readonly id: string }>;
  readonly implementation: ProviderPreparationImplementation<R>;
}

export const preparationSource = Symbol("preparationSource");

interface PreparedInput {
  readonly input: ProviderDriverCreateInput<unknown>;
  readonly fingerprint: string;
  readonly source: ProviderInstanceConfig | undefined;
}

const sameSource = (a: ProviderInstanceConfig, b: ProviderInstanceConfig) =>
  a.driver === b.driver &&
  stableStringify([a.config, a.environment]) === stableStringify([b.config, b.environment]);

export interface PreparedProviderInputs {
  readonly get: (
    driverKind: ProviderDriverKind,
    instanceId: ProviderInstanceId,
    source: ProviderInstanceConfig,
  ) => PreparedInput | undefined;
}

export function createPreparedProviderInputs() {
  const live = new Map<ProviderInstanceId, PreparedInput>();
  return {
    get: (
      driverKind: ProviderDriverKind,
      instanceId: ProviderInstanceId,
      source: ProviderInstanceConfig,
    ) => {
      const entry = live.get(instanceId);
      return entry?.source?.driver === driverKind && sameSource(entry.source, source)
        ? entry
        : undefined;
    },
    publish: (entry: PreparedInput) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          live.set(entry.input.instanceId, entry);
        }),
        () =>
          Effect.sync(() => {
            if (live.get(entry.input.instanceId) === entry) live.delete(entry.input.instanceId);
          }),
      ),
  };
}

export function withProviderPreparations<R, UsageR>(
  driver: AnyProviderDriver<R, UsageR>,
  bindings: ReadonlyArray<ProviderPreparationBinding<R>>,
  inputs: ReturnType<typeof createPreparedProviderInputs>,
): AnyProviderDriver<R, UsageR> {
  const available = new Map<string, ProviderPreparationBinding<R> | undefined>();
  for (const binding of bindings) {
    if (!binding.declaration.driverKinds.includes(driver.driverKind)) continue;
    for (const value of binding.declaration.presets
      ? binding.presets.map(({ id }) => `${binding.pluginId}#${id}`)
      : [binding.pluginId]) {
      available.set(value, available.has(value) ? undefined : binding);
    }
  }
  if (available.size === 0) return driver;

  const preparations = { driverKind: driver.driverKind, [availablePreparations]: available };
  const secretFields = new Set(providerSecretFieldsOf(driver.configSchema));
  const decodeDriverConfig = Schema.decodeUnknownEffect(Schema.toType(driver.configSchema));
  const encodeDriverConfig = Schema.encodeEffect(driver.configSchema);
  return {
    ...driver,
    ...preparations,
    create: Effect.fn("ProviderPreparation.create")(function* (
      supplied: ProviderDriverCreateInput<unknown> & {
        readonly [preparationSource]?: ProviderInstanceConfig;
      },
    ) {
      const { [preparationSource]: source, ...input } = supplied;
      const platform = yield* HostProcess.Platform;
      const marker = providerPreparationSelection(
        preparations,
        { driver: driver.driverKind, config: input.config, environment: input.environment },
        platform,
      );
      if (marker.kind === "unselected") return yield* driver.create(input);
      const fail = (detail: string) =>
        new ProviderDriverError({
          driver: driver.driverKind,
          instanceId: input.instanceId,
          detail,
        });
      if (marker.kind === "blocked") return yield* fail(marker.reason);
      if (!input.enabled) return yield* fail("This provider preparation is disabled.");
      const { binding, environmentNames: declaredEnvironment } = marker;
      const { declaration, implementation } = binding;
      const environmentName = (name: string) => preparationEnvironmentName(name, platform);
      const environment = input.environment.filter(
        ({ name }) => !isProviderPreparationVariable(name),
      );
      const prepared = yield* Effect.gen(function* () {
        if (declaredEnvironment.size !== declaration.environmentNames.length) {
          return yield* Effect.fail("Ambiguous preparation environment.");
        }
        const record = yield* decodeRecord(input.config);
        const visibleConfig = yield* decodeConfig(
          Object.fromEntries(
            Object.entries(record).filter(
              ([field, value]) =>
                value !== undefined &&
                declaration.configFields.includes(field) &&
                !secretFields.has(field),
            ),
          ),
        );
        const scope = yield* Effect.acquireRelease(Scope.make(), (child) =>
          Scope.close(child, Exit.void).pipe(Effect.ignoreCause),
        );
        const patch = yield* Effect.suspend(() =>
          implementation.prepare({
            driverKind: driver.driverKind,
            ...(marker.presetId === undefined ? {} : { presetId: marker.presetId }),
            instanceId: input.instanceId,
            config: structuredClone(visibleConfig),
            environment: environment
              .filter(
                ({ name, value, valueRedacted, sensitive }) =>
                  !sensitive &&
                  !valueRedacted &&
                  value !== SECRET_REDACTED &&
                  declaredEnvironment.has(environmentName(name)),
              )
              .map(({ name, value }) => ({
                name: declaredEnvironment.get(environmentName(name))!,
                value,
              })),
          }),
        ).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.mapError(() => "Provider preparation failed."),
          Effect.flatMap(decodePatch),
          Effect.timeout("10 seconds"),
        );
        const replacedNames = new Set(patch.environment.map(({ name }) => environmentName(name)));
        if (
          Object.keys(patch.config).some(
            (field) =>
              !declaration.configFields.includes(field) ||
              secretFields.has(field) ||
              ["enabled", "setupMode", "__proto__", "prototype", "constructor"].includes(field),
          ) ||
          patch.environment.some(
            ({ name }) =>
              isProviderPreparationVariable(name) ||
              !declaredEnvironment.has(environmentName(name)),
          ) ||
          replacedNames.size !== patch.environment.length
        )
          return yield* Effect.fail("Provider preparation exceeded its declared fields.");
        const config = yield* decodeDriverConfig({
          ...record,
          ...patch.config,
          ...(patch.catalog && Object.hasOwn(record, "customModels") ? { customModels: [] } : {}),
        });
        const modelIds =
          patch.catalog === undefined ? undefined : [...new Set(patch.catalog.models)];
        const effectiveEnvironment = [
          ...environment.filter(({ name }) => !replacedNames.has(environmentName(name))),
          ...patch.environment,
        ];
        const encodedConfig = yield* encodeDriverConfig(config);
        const identity = stableStringify({
          pluginId: binding.pluginId,
          releaseId: binding.releaseId,
          localId: declaration.localId,
          selection: marker.value,
          continuationKey: patch.continuationKey,
          config: encodedConfig,
          environment: effectiveEnvironment,
          catalog: patch.catalog,
        });
        const fingerprint = yield* Effect.promise(async () =>
          Hex.encode(
            new Uint8Array(
              await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)),
            ),
          ),
        );
        return {
          input: {
            ...input,
            config,
            environment: effectiveEnvironment,
            ...(modelIds === undefined ? {} : { preparedModelIds: modelIds }),
          },
          fingerprint,
          catalog: patch.catalog,
        };
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.fail(
                fail("Provider preparation failed. Refresh to retry or choose another route."),
              ),
        ),
      );
      const instance = yield* driver
        .create(prepared.input)
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.fail(
                  fail(
                    "Could not start the prepared provider. Check the account's launch settings and refresh.",
                  ),
                ),
          ),
        );
      yield* inputs.publish({ ...prepared, source });
      const continuationKey = `${instance.continuationIdentity.continuationKey}:preparation:${prepared.fingerprint}`;
      const { catalog } = prepared;
      const exactModels = prepared.input.preparedModelIds;
      const projectModels = (
        snapshot: ServerProvider,
        workspaceModels?: ReadonlyArray<ServerProviderModel>,
      ): ReadonlyArray<ServerProviderModel> => {
        if (exactModels === undefined) return snapshot.models;
        const byId = new Map(
          [...snapshot.models, ...(workspaceModels ?? [])].map((model) => [model.slug, model]),
        );
        return exactModels.map((slug) => {
          const model = byId.get(slug);
          return {
            slug,
            name: slug,
            isCustom: false,
            capabilities: model?.capabilities ?? null,
            ...(model?.supportsTextGeneration === undefined
              ? {}
              : { supportsTextGeneration: model.supportsTextGeneration }),
            ...(model?.supportsAudioInput === undefined
              ? {}
              : { supportsAudioInput: model.supportsAudioInput }),
          };
        });
      };
      const restamp = <S extends ServerProvider>(snapshot: S): S => {
        const models = projectModels(snapshot);
        return {
          ...snapshot,
          models,
          ...(catalog === undefined
            ? {}
            : {
                preparationCatalog: {
                  selection: marker.value,
                  endpoint: catalog.endpoint,
                  modelCount: models.length,
                },
                updateRequiredModels: [],
              }),
          continuation: { groupKey: continuationKey },
        };
      };
      const { orchestrationAdapter } = instance;
      const modelIds = exactModels === undefined ? undefined : new Set(exactModels);
      const guard =
        <I extends { readonly modelSelection?: ModelSelection }, A, E, R>(
          run: (input: I) => Effect.Effect<A, E, R>,
        ) =>
        (input: I): Effect.Effect<A, E | ProviderAdapterProtocolError, R> =>
          input.modelSelection === undefined || modelIds?.has(input.modelSelection.model)
            ? run(input)
            : Effect.fail(
                new ProviderAdapterProtocolError({
                  driver: driver.driverKind,
                  detail: "Choose a model from the prepared provider catalog",
                }),
              );
      const { snapshot, snapshotForCwd } = instance;
      return {
        ...instance,
        ...(modelIds === undefined
          ? {}
          : {
              orchestrationAdapter: {
                ...orchestrationAdapter,
                openSession: (input) =>
                  guard(orchestrationAdapter.openSession)(input).pipe(
                    Effect.map((runtime) => ({
                      ...runtime,
                      ensureThread: guard(runtime.ensureThread),
                      resumeThread: guard(runtime.resumeThread),
                      startTurn: guard(runtime.startTurn),
                      steerTurn: guard(runtime.steerTurn),
                      ...(runtime.resumeTurn ? { resumeTurn: guard(runtime.resumeTurn) } : {}),
                      ...(runtime.compactThread
                        ? { compactThread: guard(runtime.compactThread) }
                        : {}),
                      ...(runtime.applyModelSelection
                        ? { applyModelSelection: guard(runtime.applyModelSelection) }
                        : {}),
                      ...(runtime.prepareCompaction
                        ? { prepareCompaction: guard(runtime.prepareCompaction) }
                        : {}),
                      ...(runtime.applyPreparedCompaction
                        ? { applyPreparedCompaction: guard(runtime.applyPreparedCompaction) }
                        : {}),
                    })),
                  ),
              },
            }),
        continuationIdentity: { ...instance.continuationIdentity, continuationKey },
        snapshot: {
          ...snapshot,
          getSnapshot: Effect.suspend(() => snapshot.getSnapshot).pipe(Effect.map(restamp)),
          refresh: Effect.suspend(() => snapshot.refresh).pipe(Effect.map(restamp)),
          streamChanges: Stream.suspend(() => snapshot.streamChanges).pipe(Stream.map(restamp)),
        },
        ...(snapshotForCwd === undefined
          ? {}
          : {
              snapshotForCwd: (cwd: string) =>
                snapshotForCwd(cwd).pipe(
                  Effect.map((workspace) => ({
                    ...restamp(workspace),
                    ...(exactModels === undefined || workspace.workspaceModels === undefined
                      ? {}
                      : { workspaceModels: projectModels(workspace, workspace.workspaceModels) }),
                  })),
                ),
            }),
      };
    }),
  };
}
