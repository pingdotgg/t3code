import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ProviderInstallCancelInput,
  type ProviderInstallState,
  type ProviderSetupInput,
  ProviderSetupError,
} from "@t3tools/contracts/providerSetup";
import { AntigravitySettings, ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import { resolveCommandPath } from "@t3tools/shared/shell";
import type { VendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CodexInstallation from "./CodexInstallation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as OpenCodeInstallation from "./OpenCodeInstallation.ts";
import { defaultInstanceIdForDriver } from "@t3tools/contracts/providerInstance";

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const OPENCODE = ProviderDriverKind.make("opencode");
const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const isTerminal = (state: ProviderInstallState) =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";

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

type InstallationError =
  | AntigravityInstallation.AntigravityInstallationError
  | CodexInstallation.CodexInstallationError
  | VendorCliInstallation.VendorCliInstallationError;

/** One instance's installer: T3's managed download, or the vendor's own script. */
interface InstallRoute {
  readonly start: Effect.Effect<ProviderInstallState, InstallationError>;
  readonly cancel: (operationId: string) => Effect.Effect<ProviderInstallState, InstallationError>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly checkForUpdate: Effect.Effect<void>;
  readonly remove:
    | ((
        protectedPaths: ReadonlyArray<string>,
      ) => Effect.Effect<ProviderInstallState, InstallationError>)
    | undefined;
}

const make = Effect.fn("makeProviderInstallation")(function* () {
  const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
  const codexInstallation = yield* CodexInstallation.CodexInstallation;
  const openCodeInstallation = yield* OpenCodeInstallation.OpenCodeInstallation;
  const vendorInstallation = yield* VendorCliInstallation.VendorCliInstallation;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;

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

  const managedRoute = <E extends InstallationError>(installation: {
    readonly start: Effect.Effect<ProviderInstallState, E>;
    readonly cancel: (operationId: string) => Effect.Effect<ProviderInstallState, E>;
    readonly changes: Stream.Stream<ProviderInstallState>;
    readonly checkForUpdate: Effect.Effect<void>;
    readonly state: Effect.Effect<ProviderInstallState>;
    readonly remove: (protectedPaths?: ReadonlyArray<string>) => Effect.Effect<void, E>;
  }): InstallRoute => ({
    start: installation.start,
    cancel: installation.cancel,
    changes: installation.changes,
    checkForUpdate: installation.checkForUpdate,
    remove: (protectedPaths) =>
      installation.remove(protectedPaths).pipe(Effect.andThen(installation.state)),
  });

  const vendorRoute = (driver: VendorCliInstallDriver, env: NodeJS.ProcessEnv): InstallRoute => ({
    start: vendorInstallation.start({ driver, env }),
    cancel: (operationId) => vendorInstallation.cancel(driver, operationId),
    changes: vendorInstallation.changes(driver),
    checkForUpdate: Effect.void,
    remove: undefined,
  });

  // Google's script first, so `agy` lands on PATH like a manual install; the managed runtime
  // when the script fails or its CLI cannot run here. Clients see one operation either way.
  // A managed runtime that is already there keeps its own updates and reinstalls, and a compatible
  // `agy` already on PATH means the user asked for the managed runtime (the script would stop there).
  const antigravityRoute = (env: NodeJS.ProcessEnv): InstallRoute => {
    const managed = managedRoute(antigravityInstallation);
    const compatiblePath = antigravityInstallation.resolveCompatiblePath(env);
    const vendorStart = vendorInstallation.start({
      driver: "antigravity",
      env,
      verify: compatiblePath.pipe(
        Effect.mapError(
          (cause) =>
            new VendorCliInstallation.VendorCliInstallationError({
              driver: "antigravity",
              operation: "verify",
              detail: cause.detail,
              cause,
            }),
        ),
        Effect.filterOrFail(
          (executable) => executable !== null,
          () =>
            new VendorCliInstallation.VendorCliInstallationError({
              driver: "antigravity",
              operation: "verify",
              detail: "No compatible Antigravity CLI is on PATH.",
            }),
        ),
      ),
      fallback: antigravityInstallation,
    });
    return {
      ...managed,
      // A running vendor install owns the work, even after its fallback made a managed runtime.
      start: Effect.all([
        vendorInstallation.state("antigravity"),
        antigravityInstallation.state,
      ]).pipe(
        Effect.flatMap(([vendor, runtime]) => {
          if (vendor.phase !== "idle" && !isTerminal(vendor)) return vendorStart;
          if (runtime.canRemove) return managed.start;
          return compatiblePath.pipe(
            Effect.orElseSucceed(() => null),
            Effect.flatMap((executable) => (executable === null ? vendorStart : managed.start)),
          );
        }),
      ),
      // The vendor service refuses only ids it does not own (running or current).
      cancel: (operationId) =>
        vendorInstallation.cancel("antigravity", operationId).pipe(
          Effect.catchTags({
            VendorCliInstallationError: () => antigravityInstallation.cancel(operationId),
          }),
        ),
      // The vendor operation is the newest news until the managed state changes and sets it to idle.
      changes: Stream.zipLatest(
        vendorInstallation.changes("antigravity"),
        antigravityInstallation.changes,
      ).pipe(Stream.map(([vendor, runtime]) => (vendor.phase === "idle" ? runtime : vendor))),
    };
  };

  const requireRoute = Effect.fn("ProviderInstallation.requireRoute")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
    refuseCustomExecutable = false,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    const driver = instance?.driverKind;
    if (driver !== ANTIGRAVITY && driver !== CODEX && driver !== CLAUDE) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "Installation is not available for this provider instance.",
      });
    }
    const entries = yield* readEntries(instanceId, operation);
    const entry = entries[instanceId];
    const invalidConfig = () =>
      new ProviderSetupError({
        instanceId,
        operation,
        detail: "The provider instance configuration is invalid.",
      });
    const customExecutable = () =>
      new ProviderSetupError({
        instanceId,
        operation,
        detail:
          "This provider runs a custom executable. Clear Command in its settings to manage installation in Cue.",
      });
    // The vendor scripts install into these folders, so their verify step must look there too.
    const env = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(entry?.environment),
    );
    if (driver === CODEX) {
      const config = yield* decodeCodexSettings(entry?.config ?? {}).pipe(
        Effect.mapError(invalidConfig),
      );
      const binaryPath = config.binaryPath.trim();
      if (refuseCustomExecutable && binaryPath && binaryPath !== "codex") {
        return yield* customExecutable();
      }
      // Managed setup keeps T3's private download; any other Codex uses OpenAI's script.
      return config.setupMode === "managed"
        ? { driver, route: managedRoute(codexInstallation) }
        : { driver, route: vendorRoute("codex", env) };
    }
    if (driver === CLAUDE) {
      const config = yield* decodeClaudeSettings(entry?.config ?? {}).pipe(
        Effect.mapError(invalidConfig),
      );
      const binaryPath = config.binaryPath.trim();
      if (refuseCustomExecutable && binaryPath && binaryPath !== "claude") {
        return yield* customExecutable();
      }
      return { driver, route: vendorRoute("claudeAgent", env) };
    }
    const config = yield* decodeAntigravitySettings(entry?.config ?? {}).pipe(
      Effect.mapError(invalidConfig),
    );
    if (refuseCustomExecutable && config.binaryPath) return yield* customExecutable();
    return { driver, route: antigravityRoute(env) };
  });

  /**
   * Cue: a new user's first agent. Only the default instance installs,
   * since a finished install turns that instance on (`layerOpenCodeActivation`).
   */
  const requireOpenCodeInstance = Effect.fn("ProviderInstallation.requireOpenCodeInstance")(
    function* (instanceId: ProviderInstanceId, operation: string) {
      const instance = yield* instances.getInstance(instanceId);
      if (instance?.driverKind !== OPENCODE || instanceId !== defaultInstanceIdForDriver(OPENCODE))
        return undefined;
      const config = (yield* readEntries(instanceId, operation))[instanceId]?.config;
      const binaryPath = hasBinaryPath(config) ? config.binaryPath.trim() : "";
      if (
        binaryPath !== "" &&
        binaryPath !== "opencode" &&
        !binaryPath.startsWith(openCodeInstallation.managedDirectory)
      ) {
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail:
            "This instance uses a custom executable. Clear its binary path to install OpenCode in Cue.",
        });
      }
      return openCodeInstallation;
    },
  );

  const failure =
    (instanceId: ProviderInstanceId) =>
    (error: InstallationError | OpenCodeInstallation.OpenCodeInstallationError) =>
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

  const refreshDriverInstances = Effect.fn("ProviderInstallation.refreshDriverInstances")(
    function* (driver: ProviderDriverKind) {
      const all = yield* instances.listInstances;
      yield* Effect.forEach(
        all.filter((instance) => instance.driverKind === driver),
        (instance) => providers.refreshInstance(instance.instanceId),
        { discard: true },
      );
    },
  );

  const succeededOnce = (changes: Stream.Stream<ProviderInstallState>) =>
    changes.pipe(
      Stream.filter((state) => state.operationId !== null && state.phase === "succeeded"),
      Stream.changesWith((previous, next) => previous.operationId === next.operationId),
    );

  // Watched for the server's lifetime: the provider update flow starts installs too, and one
  // can finish while every client is disconnected. An operation is checked once.
  yield* antigravityInstallation.changes.pipe(
    succeededOnce,
    Stream.runForEach(() => checkManagedRuntimeInstances().pipe(Effect.ignore({ log: true }))),
    Effect.forkIn(scope),
  );
  // A vendor script finished: re-probe so instances report the new CLI without a restart. A
  // managed fallback for Antigravity is already covered by the watch above.
  yield* vendorInstallation.changes("antigravity").pipe(
    succeededOnce,
    Stream.filter((state) => state.source === "local"),
    Stream.runForEach(() => checkManagedRuntimeInstances().pipe(Effect.ignore({ log: true }))),
    Effect.forkIn(scope),
  );
  for (const [vendorDriver, driver] of [
    ["claudeAgent", CLAUDE],
    ["codex", CODEX],
  ] as const) {
    yield* vendorInstallation.changes(vendorDriver).pipe(
      succeededOnce,
      Stream.runForEach(() => refreshDriverInstances(driver).pipe(Effect.ignore({ log: true }))),
      Effect.forkIn(scope),
    );
  }

  const start = Effect.fn("ProviderInstallation.start")(function* (input: ProviderSetupInput) {
    const openCode = yield* requireOpenCodeInstance(input.instanceId, "install");
    if (openCode) return yield* openCode.start.pipe(Effect.mapError(failure(input.instanceId)));
    const { route } = yield* requireRoute(input.instanceId, "install", true);
    return yield* route.start.pipe(Effect.mapError(failure(input.instanceId)));
  });

  const cancel = Effect.fn("ProviderInstallation.cancel")(function* (
    input: ProviderInstallCancelInput,
  ) {
    const openCode = yield* requireOpenCodeInstance(input.instanceId, "cancel-install");
    if (openCode) {
      return yield* openCode
        .cancel(input.operationId)
        .pipe(Effect.mapError(failure(input.instanceId)));
    }
    const { route } = yield* requireRoute(input.instanceId, "cancel-install");
    return yield* route.cancel(input.operationId).pipe(Effect.mapError(failure(input.instanceId)));
  });

  // Watching an installation is when its owner can act on an update, so the
  // lookup runs then, in the background, unless update checks are off.
  const subscribe = (input: ProviderSetupInput) =>
    Stream.unwrap(
      requireOpenCodeInstance(input.instanceId, "observe-install").pipe(
        Effect.flatMap((openCode) =>
          openCode
            ? Effect.succeed(openCode.changes)
            : requireRoute(input.instanceId, "observe-install").pipe(
                Effect.tap(({ route }) =>
                  settings.getSettings.pipe(
                    Effect.flatMap((current) =>
                      current.enableProviderUpdateChecks
                        ? Effect.forkDetach(route.checkForUpdate)
                        : Effect.void,
                    ),
                    Effect.ignore,
                  ),
                ),
                Effect.map(({ route }) => route.changes),
              ),
        ),
      ),
    );

  const remove = Effect.fn("ProviderInstallation.remove")(function* (input: ProviderSetupInput) {
    const { route, driver } = yield* requireRoute(input.instanceId, "remove-install", true);
    if (!route.remove) {
      return yield* new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "remove-install",
        detail:
          "Cue did not install this CLI, so it cannot remove it. Use the vendor's uninstall steps.",
      });
    }
    const entries = yield* readEntries(input.instanceId, "remove-install");
    const protectedPaths = yield* Effect.forEach(
      Object.values(entries),
      Effect.fnUntraced(function* (entry) {
        if (!hasBinaryPath(entry.config) || !entry.config.binaryPath.trim()) {
          return [];
        }
        const binaryPath = entry.config.binaryPath.trim();
        const resolved = yield* resolveCommandPath(binaryPath, {
          env: yield* mergeProviderInstanceEnvironment(entry.environment),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        return resolved === null ? [binaryPath] : [binaryPath, resolved];
      }),
    );
    const state = yield* route
      .remove(protectedPaths.flat())
      .pipe(Effect.mapError(failure(input.instanceId)));
    yield* refreshDriverInstances(driver);
    return state;
  });

  return { start, cancel, subscribe, remove };
});

export const layer = Layer.effect(ProviderInstallation, make());
