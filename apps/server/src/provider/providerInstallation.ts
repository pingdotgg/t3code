import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  ProviderDriverKind,
  type ProviderInstallCancelInput,
  type ProviderInstallState,
  type ProviderInstanceId,
  ProviderSetupError,
  type ProviderSetupInput,
} from "@t3tools/contracts";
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

import {
  detectOpenCodeDatabaseGeneration,
  resolveOpenCodeDatabasePath,
} from "@t3tools/provider-opencode/server";
import { OpenCodeSettings } from "@t3tools/provider-opencode/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as OpenCodeInstallation from "./OpenCodeInstallation.ts";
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

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const OPENCODE = ProviderDriverKind.make("opencode");
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const decodeOpenCodeSettings = Schema.decodeUnknownEffect(OpenCodeSettings);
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
  | OpenCodeInstallation.OpenCodeInstallationError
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
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const scope = yield* Effect.scope;

  const readEntries = Effect.fn("ProviderInstallation.readEntries")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        () =>
          new ProviderSetupError({
            instanceId,
            operation,
            detail: "Could not read provider installation settings.",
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
    if (driver !== ANTIGRAVITY && driver !== CODEX && driver !== CLAUDE && driver !== OPENCODE) {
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
          "This instance uses a custom executable. Clear its binary path to manage installation in T3 Code.",
      });
    const instanceEnv = yield* mergeProviderInstanceEnvironment(entry?.environment);
    // The vendor scripts install into these folders, so their verify step must look there too.
    const env = yield* withVendorCliInstallPath(instanceEnv);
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
    if (driver === OPENCODE) {
      const config = yield* decodeOpenCodeSettings(entry?.config ?? {}).pipe(
        Effect.mapError(invalidConfig),
      );
      if (refuseCustomExecutable && config.serverUrl.trim().length > 0) {
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail:
            "This instance connects to an external OpenCode server. Clear its server URL to manage installation in T3 Code.",
        });
      }
      const binaryPath = config.binaryPath.trim();
      if (refuseCustomExecutable && binaryPath && binaryPath !== "opencode") {
        return yield* customExecutable();
      }
      const baseManaged = managedRoute(openCodeInstallation);
      if (operation !== "install") {
        return { driver, route: baseManaged };
      }
      // OpenCode 2 converts OpenCode 1's shared database in place, so re-check both database state
      // and any local OpenCode 1 executable sharing a database under the installer gate.
      const beforeAdmit = Effect.fn("beforeAdmit")(function* (hasManagedBinary: boolean) {
        const freshEntries = yield* readEntries(instanceId, operation).pipe(
          Effect.mapError(
            (cause) =>
              new OpenCodeInstallation.OpenCodeInstallationError({
                operation: "install",
                detail: cause.detail,
                cause,
              }),
          ),
        );
        const freshTargetEntry = freshEntries[instanceId];
        const freshTargetConfig = yield* decodeOpenCodeSettings(
          freshTargetEntry?.config ?? {},
        ).pipe(
          Effect.mapError(
            (cause) =>
              new OpenCodeInstallation.OpenCodeInstallationError({
                operation: "install",
                detail: "The provider instance configuration is invalid.",
                cause,
              }),
          ),
        );
        if (freshTargetConfig.serverUrl.trim().length > 0) {
          return yield* new OpenCodeInstallation.OpenCodeInstallationError({
            operation: "install",
            detail:
              "This instance connects to an external OpenCode server. Clear its server URL to manage installation in T3 Code.",
          });
        }
        const freshTargetBinary = freshTargetConfig.binaryPath.trim();
        if (freshTargetBinary && freshTargetBinary !== "opencode") {
          return yield* new OpenCodeInstallation.OpenCodeInstallationError({
            operation: "install",
            detail:
              "This instance uses a custom executable. Clear its binary path to manage installation in T3 Code.",
          });
        }
        const freshTargetEnv = yield* mergeProviderInstanceEnvironment(
          freshTargetEntry?.environment,
        );
        const targetDbPath = yield* resolveOpenCodeDatabasePath(freshTargetEnv, homeDirectory).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        const targetDbGeneration = yield* detectOpenCodeDatabaseGeneration(targetDbPath).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
        if (targetDbGeneration === "v1") {
          return yield* new OpenCodeInstallation.OpenCodeInstallationError({
            operation: "install",
            detail:
              "This instance's database is still on OpenCode 1. Managed installation installs OpenCode 2, which converts the database in place; upgrade OpenCode manually when ready to migrate.",
          });
        }
        if (targetDbGeneration === "unknown") {
          return yield* new OpenCodeInstallation.OpenCodeInstallationError({
            operation: "install",
            detail:
              "This instance's OpenCode database exists but could not be inspected (it may be locked by a running OpenCode process or unreadable). Close any running OpenCode processes and retry.",
          });
        }
        if (hasManagedBinary) return;

        const allInstances = yield* instances.listInstances;
        const localPeers: Array<{
          readonly env: NodeJS.ProcessEnv;
          readonly binaryPath: string;
          readonly usesDefaultBinary: boolean;
          readonly dbPath: string | null;
          readonly dbGeneration: "v1" | "v2" | "absent" | "unknown";
        }> = [];
        const managedDbPaths = new Set<string>(targetDbPath === null ? [] : [targetDbPath]);

        for (const other of allInstances) {
          if (other.driverKind !== OPENCODE || other.instanceId === instanceId || !other.enabled) {
            continue;
          }
          const otherEntry = freshEntries[other.instanceId];
          const otherConfig = yield* decodeOpenCodeSettings(otherEntry?.config ?? {}).pipe(
            Effect.option,
          );
          if (Option.isNone(otherConfig)) continue;
          if (otherConfig.value.serverUrl.trim().length > 0) continue;
          const otherEnv = yield* mergeProviderInstanceEnvironment(otherEntry?.environment);
          const otherBinary = otherConfig.value.binaryPath.trim();
          const otherUsesDefault = otherBinary.length === 0 || otherBinary === "opencode";
          const otherDbPath = yield* resolveOpenCodeDatabasePath(otherEnv, homeDirectory).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
          const otherDbGeneration = yield* detectOpenCodeDatabaseGeneration(otherDbPath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
          // Only non-v1 default-binary peers switch onto the managed v2 runtime.
          if (otherUsesDefault && otherDbGeneration !== "v1" && otherDbPath !== null) {
            managedDbPaths.add(otherDbPath);
          }
          localPeers.push({
            env: otherEnv,
            binaryPath: otherBinary || "opencode",
            usesDefaultBinary: otherUsesDefault,
            dbPath: otherDbPath,
            dbGeneration: otherDbGeneration,
          });
        }

        const executablesToCheck: Array<{
          readonly env: NodeJS.ProcessEnv;
          readonly binaryPath: string;
        }> = [{ env: freshTargetEnv, binaryPath: "opencode" }];

        for (const peer of localPeers) {
          const sharesManagedDb = peer.dbPath !== null && managedDbPaths.has(peer.dbPath);
          if (!sharesManagedDb && !(peer.usesDefaultBinary && peer.dbGeneration !== "v1")) {
            continue;
          }
          if (sharesManagedDb && peer.dbGeneration === "v1") {
            return yield* new OpenCodeInstallation.OpenCodeInstallationError({
              operation: "install",
              detail:
                "An enabled OpenCode instance sharing this database is still on OpenCode 1. Upgrade OpenCode manually when ready to migrate.",
            });
          }
          if (peer.dbGeneration === "unknown") {
            return yield* new OpenCodeInstallation.OpenCodeInstallationError({
              operation: "install",
              detail:
                "An enabled OpenCode instance's database exists but could not be inspected (it may be locked by a running OpenCode process or unreadable). Close any running OpenCode processes and retry.",
            });
          }
          executablesToCheck.push({ env: peer.env, binaryPath: peer.binaryPath });
        }

        for (const candidate of executablesToCheck) {
          const generation = yield* openCodeInstallation.probeLocalGeneration(
            candidate.env,
            candidate.binaryPath,
          );
          if (generation === "v1") {
            return yield* new OpenCodeInstallation.OpenCodeInstallationError({
              operation: "install",
              detail:
                "OpenCode 1 is installed on this machine. Managed installation installs OpenCode 2, which converts the shared OpenCode database in place; upgrade OpenCode manually when ready to migrate.",
            });
          }
          if (generation === "unknown") {
            return yield* new OpenCodeInstallation.OpenCodeInstallationError({
              operation: "install",
              detail:
                "An existing OpenCode executable was found, but its version could not be determined (the check timed out or returned unreadable output). Verify your OpenCode installation and retry.",
            });
          }
        }
      });
      return {
        driver,
        route: {
          ...baseManaged,
          start: openCodeInstallation.startWithGuard(beforeAdmit),
        },
      };
    }
    const config = yield* decodeAntigravitySettings(entry?.config ?? {}).pipe(
      Effect.mapError(invalidConfig),
    );
    if (refuseCustomExecutable && config.binaryPath) return yield* customExecutable();
    return { driver, route: antigravityRoute(env) };
  });

  const failure = (instanceId: ProviderInstanceId) => (error: InstallationError) =>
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
    const { route } = yield* requireRoute(input.instanceId, "install", true);
    return yield* route.start.pipe(Effect.mapError(failure(input.instanceId)));
  });

  const cancel = Effect.fn("ProviderInstallation.cancel")(function* (
    input: ProviderInstallCancelInput,
  ) {
    const { route } = yield* requireRoute(input.instanceId, "cancel-install");
    return yield* route.cancel(input.operationId).pipe(Effect.mapError(failure(input.instanceId)));
  });

  // Watching an installation is when its owner can act on an update, so the
  // lookup runs then, in the background, unless update checks are off.
  const subscribe = (input: ProviderSetupInput) =>
    Stream.unwrap(
      requireRoute(input.instanceId, "observe-install").pipe(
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
    );

  const remove = Effect.fn("ProviderInstallation.remove")(function* (input: ProviderSetupInput) {
    const { route, driver } = yield* requireRoute(input.instanceId, "remove-install", true);
    if (!route.remove) {
      return yield* new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "remove-install",
        detail:
          "T3 Code did not install this CLI, so it cannot remove it. Use the vendor's uninstall steps.",
      });
    }
    const entries = yield* readEntries(input.instanceId, "remove-install");
    const protectedPaths = yield* Effect.forEach(
      Object.values(entries),
      Effect.fnUntraced(function* (entry) {
        if (!hasBinaryPath(entry.config) || !entry.config.binaryPath.trim()) {
          return [];
        }
        const rawBinaryPath = entry.config.binaryPath.trim();
        const expandedBinaryPath = expandHomePath(rawBinaryPath, homeDirectory);
        const resolved = yield* resolveCommandPath(expandedBinaryPath, {
          env: yield* mergeProviderInstanceEnvironment(entry.environment),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        return [
          rawBinaryPath,
          ...(expandedBinaryPath !== rawBinaryPath ? [expandedBinaryPath] : []),
          ...(resolved === null ? [] : [resolved]),
        ];
      }),
    );
    // Close idle owned OpenCode servers before removal so they release active binary leases.
    if (driver === OPENCODE) {
      const all = yield* instances.listInstances;
      yield* Effect.forEach(
        all.filter((instance) => instance.driverKind === OPENCODE),
        (instance) => (instance.invalidateCaches ?? Effect.void).pipe(Effect.ignore),
        { discard: true },
      );
    }
    const state = yield* route
      .remove(protectedPaths.flat())
      .pipe(Effect.mapError(failure(input.instanceId)));
    yield* refreshDriverInstances(driver);
    return state;
  });

  return { start, cancel, subscribe, remove };
});

export const layer = Layer.effect(ProviderInstallation, make());
