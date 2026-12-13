import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { codexRuntimeSource } from "@t3tools/shared/codexByok";
import {
  AntigravitySettings,
  CodexSettings,
  ClaudeSettings,
  ProviderDriverKind,
  type ProviderInstallCancelInput,
  type ProviderInstallState,
  type ProviderInstanceConfigMap,
  type ProviderInstanceId,
  type ProviderInstanceEnvironment,
  ProviderSetupError,
  type ProviderSetupInput,
} from "@t3tools/contracts";
import { makeProtectedBinaryPathSnapshot } from "./configuredBinaryPaths.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CodexInstallation from "./CodexInstallation.ts";
import * as ClaudeInstallation from "./ClaudeInstallation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { disallowedDriverReason } from "../policy/managedProviders.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";
import type { VendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);

export class ProviderInstallation extends Context.Service<
  ProviderInstallation,
  {
    readonly start: (
      input: ProviderSetupInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly cancel: (
      input: ProviderInstallCancelInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly subscribe: (
      input: ProviderSetupInput,
    ) => Stream.Stream<ProviderInstallState, ProviderSetupError>;
    readonly remove: (
      input: ProviderSetupInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
  }
>()("t3/provider/providerInstallation") {}

const make = Effect.fn("makeProviderInstallation")(function* () {
  const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
  const codexInstallation = yield* CodexInstallation.CodexInstallation;
  const claudeInstallation = yield* ClaudeInstallation.ClaudeInstallation;
  const vendorInstallation = yield* VendorCliInstallation.VendorCliInstallation;
  const secretResolver = yield* SecretResolver.SecretResolver;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const withProtectedBinaryPaths = yield* makeProtectedBinaryPathSnapshot();
  const scope = yield* Effect.scope;
  const resolveInstallEnvironment = Effect.fn("ProviderInstallation.resolveInstallEnvironment")(
    function* (instanceId: ProviderInstanceId, environment: ProviderInstanceEnvironment = []) {
      const references = environment.flatMap((variable) =>
        typeof variable.value === "string" ? [] : [variable.value],
      );
      const values = references.length > 0 ? yield* secretResolver.read(references) : [];
      let index = 0;
      const resolved = yield* Effect.forEach(
        environment,
        Effect.fnUntraced(function* (variable) {
          if (typeof variable.value === "string") return { ...variable, value: variable.value };
          const value = values[index++];
          if (value === undefined || value.trim() === "") {
            return yield* new ProviderSetupError({
              instanceId,
              operation: "install",
              detail: `Could not read ${variable.name} from its secret provider. Unlock it, then retry installation.`,
            });
          }
          return { ...variable, value };
        }),
      );
      return yield* mergeProviderInstanceEnvironment(resolved);
    },
  );

  /**
   * A vendor's own install script, for a setup that asks for a local CLI rather than
   * T3's managed runtime. It installs into the vendor CLI folders, so its verify step
   * and later probes look there too.
   */
  const vendorRoute = (
    driver: VendorCliInstallDriver,
    instanceId: ProviderInstanceId,
    environment: ProviderInstanceEnvironment,
  ) => ({
    start: resolveInstallEnvironment(instanceId, environment).pipe(
      Effect.flatMap(withVendorCliInstallPath),
      Effect.flatMap((env) => vendorInstallation.start({ driver, env })),
    ),
    cancel: (operationId: string) => vendorInstallation.cancel(driver, operationId),
    changes: vendorInstallation.changes(driver),
    state: vendorInstallation.state(driver),
    remove: () =>
      Effect.fail(
        new ProviderSetupError({
          instanceId,
          operation: "remove-install",
          detail:
            "T3 Code did not install this CLI, so it cannot remove it. Use the vendor's uninstall steps.",
        }),
      ),
  });

  const readEntries = Effect.fn("ProviderInstallation.readEntries")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId,
            operation,
            detail: "Could not read provider installation settings.",
            cause,
          }),
      ),
    );
    return deriveProviderInstanceConfigMap(current);
  });

  const requireInstance = Effect.fn("ProviderInstallation.requireInstance")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
    managedOnly = false,
    snapshotEntries?: ProviderInstanceConfigMap,
  ) {
    const entries = snapshotEntries ?? (yield* readEntries(instanceId, operation));
    // Settings remain available while a runtime switch rebuilds the live instance.
    const driver = entries[instanceId]?.driver;
    const isCodex = driver === ProviderDriverKind.make("codex");
    const isClaude = driver === ProviderDriverKind.make("claudeAgent");
    if (driver === undefined || (driver !== ANTIGRAVITY && !isCodex && !isClaude)) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "Managed installation is not available for this provider instance.",
      });
    }
    const blocked = disallowedDriverReason(settings.managedPolicy, driver);
    if (blocked) {
      return yield* new ProviderSetupError({ instanceId, operation, detail: blocked });
    }
    const claudeSetupMode = isClaude
      ? (entries[instanceId]?.config as { setupMode?: unknown })?.setupMode
      : undefined;
    const installation =
      isClaude && claudeSetupMode !== "managed"
        ? vendorRoute("claudeAgent", instanceId, entries[instanceId]?.environment ?? [])
        : isClaude
          ? {
              ...claudeInstallation,
              start: resolveInstallEnvironment(instanceId, entries[instanceId]?.environment).pipe(
                Effect.flatMap(claudeInstallation.start),
              ),
            }
          : isCodex
            ? {
                ...codexInstallation,
                start:
                  codexRuntimeSource(entries[instanceId]?.config) === "managed"
                    ? codexInstallation.startManaged
                    : codexInstallation.start,
              }
            : antigravityInstallation;
    const invalidConfig = () =>
      new ProviderSetupError({
        instanceId,
        operation,
        detail: "The provider instance configuration is invalid.",
      });
    const config = isClaude
      ? yield* decodeClaudeSettings(entries[instanceId]?.config ?? {}).pipe(
          Effect.mapError(invalidConfig),
        )
      : isCodex
        ? yield* decodeCodexSettings(entries[instanceId]?.config ?? {}).pipe(
            Effect.mapError(invalidConfig),
          )
        : yield* decodeAntigravitySettings(entries[instanceId]?.config ?? {}).pipe(
            Effect.mapError(invalidConfig),
          );
    if (isCodex && codexRuntimeSource(config) === "local" && operation !== "observe-install") {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "Choose managed setup to install Codex in T3 Code.",
      });
    }
    if (
      managedOnly &&
      !isClaude &&
      config.binaryPath &&
      (!isCodex || (codexRuntimeSource(config) !== "managed" && config.binaryPath !== "codex"))
    ) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail:
          "This instance uses a custom executable. Clear its binary path to manage installation in T3 Code.",
      });
    }
    if (isCodex && operation === "observe-install") {
      const source = codexRuntimeSource(config);
      const instanceEnvironment = yield* mergeProviderInstanceEnvironment(
        entries[instanceId]?.environment,
      );
      const binaryPath = expandHomePath(
        config.binaryPath ?? "codex",
        yield* HostProcess.HomeDirectory,
      );
      const projectState = (shared: ProviderInstallState) => {
        const state: ProviderInstallState =
          source === "local"
            ? {
                ...shared,
                source,
                phase: "idle",
                operationId: null,
                downloadedBytes: 0,
                totalBytes: null,
                message: null,
              }
            : shared;
        return source !== "local" &&
          ["downloading", "extracting", "verifying"].includes(state.phase)
          ? Effect.succeed(state)
          : codexInstallation.resolve(source, binaryPath, instanceEnvironment).pipe(
              Effect.match({
                onFailure: (error): ProviderInstallState => ({
                  ...state,
                  installedVersion: null,
                  executablePath: null,
                  canRemove: false,
                  message: error.detail,
                }),
                onSuccess: (executable): ProviderInstallState => ({
                  ...state,
                  source: executable.source,
                  installedVersion: executable.version,
                  executablePath: executable.executablePath,
                  canRemove: executable.source === "managed" && state.canRemove,
                }),
              }),
            );
      };
      return {
        installation: {
          ...installation,
          changes: (source === "local"
            ? Stream.fromEffect(codexInstallation.state)
            : codexInstallation.changes
          ).pipe(Stream.mapEffect(projectState)),
        },
        driver,
      };
    }
    return { installation, driver };
  });

  const failure =
    (instanceId: ProviderInstanceId) =>
    (
      error:
        | AntigravityInstallation.AntigravityInstallationError
        | CodexInstallation.CodexInstallationError
        | ClaudeInstallation.ClaudeInstallationError
        | VendorCliInstallation.VendorCliInstallationError
        | ProviderSetupError,
    ) =>
      new ProviderSetupError({ instanceId, operation: error.operation, detail: error.detail });

  // Every instance without a custom executable runs the one managed runtime, so an install
  // replaces the runtime behind all of their model lists, not only the instance that asked.
  const checkManagedRuntimeInstances = Effect.fn(
    "ProviderInstallation.checkManagedRuntimeInstances",
  )(function* () {
    const entries = deriveProviderInstanceConfigMap(yield* settings.getSettings);
    for (const instance of yield* instances.listInstances) {
      if (instance.driverKind !== ANTIGRAVITY || !instance.enabled || !instance.refreshModels) {
        continue;
      }
      const config = yield* decodeAntigravitySettings(
        entries[instance.instanceId]?.config ?? {},
      ).pipe(Effect.option);
      if (Option.isNone(config) || config.value.binaryPath) continue;
      yield* instance.refreshModels().pipe(Effect.ignore({ log: true }));
      yield* providers.refreshInstance(instance.instanceId);
    }
  });

  // Watched for the server's lifetime: the provider update flow starts installs too, and one
  // can finish while every client is disconnected. An operation is checked once.
  yield* antigravityInstallation.changes.pipe(
    Stream.filter((state) => state.operationId !== null && state.phase === "succeeded"),
    Stream.changesWith((previous, next) => previous.operationId === next.operationId),
    Stream.runForEach(() => checkManagedRuntimeInstances().pipe(Effect.ignore({ log: true }))),
    Effect.forkIn(scope),
  );

  const start = Effect.fn("ProviderInstallation.start")(function* (input: ProviderSetupInput) {
    const { installation } = yield* requireInstance(input.instanceId, "install", true);
    return yield* installation.start.pipe(Effect.mapError(failure(input.instanceId)));
  });

  const cancel = Effect.fn("ProviderInstallation.cancel")(function* (
    input: ProviderInstallCancelInput,
  ) {
    const { installation } = yield* requireInstance(input.instanceId, "cancel-install");
    return yield* installation
      .cancel(input.operationId)
      .pipe(Effect.mapError(failure(input.instanceId)));
  });

  // Watching an installation is when its owner can act on an update, so the
  // lookup runs then, in the background, unless update checks are off.
  const subscribeCurrent = (input: ProviderSetupInput) =>
    Stream.unwrap(
      requireInstance(input.instanceId, "observe-install").pipe(
        Effect.tap(({ installation }) =>
          settings.getSettings.pipe(
            Effect.flatMap((current) =>
              current.enableProviderUpdateChecks && "checkForUpdate" in installation
                ? Effect.forkDetach(installation.checkForUpdate)
                : Effect.void,
            ),
            Effect.ignore,
          ),
        ),
        Effect.map(({ installation }) => installation.changes),
      ),
    );

  const subscribe = (input: ProviderSetupInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        return Stream.concat(
          Stream.fromEffect(
            settings.getSettings.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSetupError({
                    instanceId: input.instanceId,
                    operation: "observe-install",
                    detail: "Could not read provider installation settings.",
                    cause,
                  }),
              ),
            ),
          ),
          changes,
        ).pipe(
          Stream.map((current) => {
            const entry = deriveProviderInstanceConfigMap(current)[input.instanceId];
            const config = entry?.config;
            const read = (key: string) =>
              config && typeof config === "object" ? Reflect.get(config, key) : undefined;
            return [
              entry?.driver,
              entry?.driver === "codex" ? codexRuntimeSource(config) : read("setupMode"),
              read("binaryPath"),
              ...(entry?.driver === "codex"
                ? (entry.environment
                    ?.filter((variable) => variable.name === "PATH")
                    .map((variable) => variable.value) ?? [])
                : []),
            ];
          }),
          Stream.changesWith(
            (before, after) =>
              before.length === after.length &&
              before.every((value, index) => value === after[index]),
          ),
          Stream.switchMap(() => subscribeCurrent(input)),
        );
      }),
    );

  const remove = Effect.fn("ProviderInstallation.remove")(function* (input: ProviderSetupInput) {
    const { installation, driver } = yield* withProtectedBinaryPaths((paths, current) =>
      Effect.gen(function* () {
        const target = yield* requireInstance(
          input.instanceId,
          "remove-install",
          true,
          deriveProviderInstanceConfigMap(current),
        );
        yield* target.installation.remove(paths).pipe(Effect.mapError(failure(input.instanceId)));
        return target;
      }),
    ).pipe(
      Effect.mapError((error) =>
        error._tag === "ProviderSetupError"
          ? error
          : new ProviderSetupError({
              instanceId: input.instanceId,
              operation: "remove-install",
              detail:
                error._tag === "UnresolvedBinaryPathEnvironment"
                  ? `Cannot confirm which provider runtime is in use while ${error.variable} comes from a secret provider.`
                  : "Could not read provider installation settings. Try again when settings are available.",
            }),
      ),
    );
    const allInstances = yield* instances.listInstances;
    yield* Effect.forEach(
      allInstances.filter((instance) => instance.driverKind === driver),
      (instance) => providers.refreshInstance(instance.instanceId),
      { discard: true },
    );
    return yield* installation.state;
  });

  return { start, cancel, subscribe, remove };
});

export const layer = Layer.effect(ProviderInstallation, make());
