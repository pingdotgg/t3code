import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  ProviderDriverKind,
  ProviderSetupError,
  TextGenerationError,
  settingsSecretLiteral,
  type ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { OpenCodeSettings } from "../settings.ts";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as OpenCode2TextGeneration from "./v2/textGeneration.ts";
import { makeOpenCodeTextGeneration } from "./textGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as OpenCodeAdapterV2 from "./adapter.ts";
import * as OpenCode2AdapterV2 from "./v2/adapter.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { openCodeUsageReader, type OpenCodeUsageReaderEnv } from "./usage.ts";
import { withUsageAccess } from "@t3tools/provider-core/server/usageLimits";
import { readOpenCodeGoUsageLimits } from "./usageLimits.ts";
import { loadOpenCode2Catalog, loadOpenCode2DirectoryCatalog } from "./openCode2Catalog.ts";
import {
  checkOpenCodeProviderStatus,
  followOpenCode2Scans,
  loadOpenCode2Workspace,
  makeOpenCode2CatalogWatch,
  makeOpenCode2ModelLoader,
  makePendingOpenCodeProvider,
  openCode2CommandsToServerProviderSlashCommands,
  openCode2ProviderModels,
  openCode2SkillsToServerProviderSkills,
  openCodeSkillsToServerProviderSkills,
  openCodeCommandsToServerProviderSlashCommands,
  openCodeProviderModels,
  readSettledOpenCode2Catalog,
  withOpenCode2Catalog,
  type OpenCode2Model,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import {
  makeOpenCodeRuntimeProbe,
  probeOpenCodeRuntime,
  probeOpenCodeBinary,
  type ProbedOpenCode,
} from "./versionProbe.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";
import { OpenCodeManagedBinary } from "./OpenCodeManagedBinary.ts";
import { detectOpenCodeDatabaseGeneration, resolveOpenCodeDatabasePath } from "./database.ts";
import * as OpenCode2Client from "./v2/OpenCode2Client.ts";
import * as OpenCode2Server from "./v2/OpenCode2Server.ts";
import { makeOpenCode2Auth, type OpenCode2Auth } from "./v2/auth.ts";
import { replaceOutdatedService } from "./v2/OpenCode2Service.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { providerProbeEnvironment } from "@t3tools/provider-core/server/snapshotProbe";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);
const isTextGenerationError = Schema.is(TextGenerationError);

const DRIVER_KIND = ProviderDriverKind.make("opencode");

interface SharedCredentialPeer {
  readonly instanceId: ProviderInstanceId;
  readonly refresh: Effect.Effect<void>;
  readonly auth: OpenCode2Auth["controller"];
}

const sharedCredentialPeers = new WeakMap<object, Map<string, Set<SharedCredentialPeer>>>();

// A loopback server runs on this environment, but can outlive its CLI installation.
// Its reported version may therefore differ from the installed executable after an update.
function isLocalOpenCodeServerUrl(serverUrl: string): boolean {
  const url = URL.parse(serverUrl.trim());
  if (url?.protocol !== "http:" && url?.protocol !== "https:") return false;
  return (
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(url.hostname)
  );
}

function isOpenCodeNativeCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.endsWith("/.opencode/bin/opencode") ||
    normalized.endsWith("/.opencode/bin/opencode.exe")
  );
}

function openCodeNativeHome(commandPath: string): string | null {
  const slashed = commandPath.replaceAll("\\", "/");
  const match = /\/\.opencode\/bin\/opencode(?:\.exe)?$/i.exec(slashed);
  if (!match) return null;
  return match.index === 0 ? "/" : slashed.slice(0, match.index);
}

/** Update only within the installed package generation; 2.x converts the shared database in place. */
export const openCodeUpdateFor = (generation: ProbedOpenCode["generation"]) =>
  makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER_KIND,
    npmPackageName: generation === "v2" ? "@opencode/cli" : "opencode-ai",
    nativeUpdate: {
      // `isOpenCodeNativeCommandPath` is the curl installer's own binary. Name the
      // method so OpenCode does not have to infer it from `process.execPath`, which
      // fails when the binary is launched through a wrapper or shim.
      args: ["upgrade", "--method", "curl"],
      isCommandPath: isOpenCodeNativeCommandPath,
      requiresCommandPath: true,
      // The curl installer writes to `$HOME/.opencode/bin`, so point HOME at the install it replaces.
      env: (context) => {
        const home =
          openCodeNativeHome(context.realCommandPath) ??
          openCodeNativeHome(context.resolvedCommandPath);
        return home ? { HOME: home } : {};
      },
    },
    // mise's `opencode` follows releases into 2.x, so it would upgrade 1.x across that line.
    mise: { tool: "opencode", upgrade: generation === "v2" },
  });

type OpenCodeRuntimeProbe = Effect.Success<
  ReturnType<typeof makeOpenCodeRuntimeProbe<OpenCodeRuntime.OpenCodeRuntimeError>>
>;

function byOpenCodeRuntime<A, E, R, PE>(
  probed: Effect.Effect<ProbedOpenCode | undefined, PE>,
  paths: { readonly v1: Effect.Effect<A, E, R>; readonly v2: Effect.Effect<A, E, R> },
): Effect.Effect<A, E, R> {
  return probed.pipe(
    Effect.orElseSucceed(() => undefined),
    Effect.flatMap((result) => (result?.generation === "v2" ? paths.v2 : paths.v1)),
  );
}

// An unread catalog keeps what the registry found before rather than the machine catalog.
function workspaceModelsFor(
  machineModels: ReadonlyArray<ServerProviderModel>,
  cwdModels: Option.Option<ReadonlyArray<ServerProviderModel>>,
) {
  if (Option.isNone(cwdModels)) return { workspaceModelsPending: true };
  return Equal.equals(cwdModels.value, machineModels)
    ? {}
    : { models: cwdModels.value, workspaceModels: cwdModels.value };
}

// Hot reads use the last successful probe; session opens await it to select the correct protocol.
function selectOpenCodeRuntimeAdapter(input: {
  readonly probe: OpenCodeRuntimeProbe;
  readonly resolve: Effect.Effect<ProbedOpenCode, OpenCodeRuntime.OpenCodeRuntimeError>;
  readonly v1: ProviderAdapter.ProviderAdapterV2["Service"];
  readonly v2: ProviderAdapter.ProviderAdapterV2["Service"];
}): ProviderAdapter.ProviderAdapterV2["Service"] {
  const pick = <PE>(probed: Effect.Effect<ProbedOpenCode | undefined, PE>) =>
    byOpenCodeRuntime(probed, { v1: Effect.succeed(input.v1), v2: Effect.succeed(input.v2) });
  const hot = pick(Effect.map(input.probe.lastSuccess, Option.getOrUndefined));
  return {
    instanceId: input.v1.instanceId,
    driver: DRIVER_KIND,
    getCapabilities: Effect.fn("OpenCodeDriver.getCapabilities")(function* () {
      const probed = Option.getOrUndefined(yield* input.probe.lastSuccess);
      const adapter = yield* pick(Effect.succeed(probed));
      const capabilities = yield* adapter.getCapabilities();
      return {
        ...capabilities,
        turns: {
          ...capabilities.turns,
          supportsNativeGoals:
            capabilities.turns.supportsNativeGoals ??
            (probed?.generation === "v2" && compareSemverVersions(probed.version, "2.2.5") >= 0),
        },
      };
    }),
    planSelectionTransition: (transition) =>
      Effect.flatMap(hot, (adapter) => adapter.planSelectionTransition(transition)),
    openSession: (session) =>
      Effect.flatMap(pick(input.resolve), (adapter) => adapter.openSession(session)),
  };
}

function selectOpenCodeRuntimeTextGeneration(
  resolve: Effect.Effect<ProbedOpenCode, OpenCodeRuntime.OpenCodeRuntimeError>,
  v1: ProviderTextGeneration,
  v2: ProviderTextGeneration,
): ProviderTextGeneration {
  return {
    generateCommitMessage: (input) =>
      byOpenCodeRuntime(resolve, {
        v1: v1.generateCommitMessage(input),
        v2: v2.generateCommitMessage(input),
      }),
    generatePrContent: (input) =>
      byOpenCodeRuntime(resolve, {
        v1: v1.generatePrContent(input),
        v2: v2.generatePrContent(input),
      }),
    generateBranchName: (input) =>
      byOpenCodeRuntime(resolve, {
        v1: v1.generateBranchName(input),
        v2: v2.generateBranchName(input),
      }),
    generateThreadTitle: (input) =>
      byOpenCodeRuntime(resolve, {
        v1: v1.generateThreadTitle(input),
        v2: v2.generateThreadTitle(input),
      }),
    generateReviewGuide: (input) =>
      byOpenCodeRuntime(resolve, {
        v1: v1.generateReviewGuide(input),
        v2: v2.generateReviewGuide(input),
      }),
    generateTranscriptionPostProcessing: (input) =>
      byOpenCodeRuntime(resolve, {
        v1: v1.generateTranscriptionPostProcessing(input),
        v2: v2.generateTranscriptionPostProcessing(input),
      }),
  };
}

export type OpenCodeDriverEnv =
  | OpenCodeAdapterV2.OpenCodeAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | OpenCodeRuntime.OpenCodeRuntime
  | Path.Path;

export const OpenCodeDriver: ProviderDriver<
  OpenCodeSettings,
  OpenCodeDriverEnv,
  OpenCodeUsageReaderEnv
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "OpenCode",
    supportsMultipleInstances: true,
  },
  configSchema: OpenCodeSettings,
  defaultConfig: (): OpenCodeSettings => decodeOpenCodeSettings({}),
  usage: openCodeUsageReader,
  create: Effect.fn("OpencodeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess = Effect.succeed(false),
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const openCodeRuntime = yield* OpenCodeRuntime.OpenCodeRuntime;
    const agentScope = yield* AgentScope;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const digest = yield* Digest.Digest;
    const host = yield* ProviderHost.ProviderHost;
    const managedBinary = yield* Effect.serviceOption(OpenCodeManagedBinary);
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDirectory),
      // The instance registry has already read a referenced password from its secret provider.
      serverPassword: settingsSecretLiteral(config.serverPassword),
    } satisfies OpenCodeSettings;
    const usesDefaultBinary =
      config.binaryPath.trim().length === 0 || config.binaryPath.trim() === "opencode";
    const usesLocalServer = effectiveConfig.serverUrl.trim().length === 0;
    const canInstallManaged =
      Option.isSome(managedBinary) &&
      managedBinary.value.canInstall &&
      usesDefaultBinary &&
      usesLocalServer;
    const localDatabasePath = usesLocalServer
      ? yield* resolveOpenCodeDatabasePath(processEnv, homeDirectory)
      : null;
    const isUnmigratedV1Database = !usesLocalServer
      ? Effect.succeed(false)
      : resolveOpenCodeDatabasePath(processEnv, homeDirectory).pipe(
          Effect.flatMap(detectOpenCodeDatabaseGeneration),
          Effect.map((generation) => generation !== "v2" && generation !== "absent"),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
        );
    const resolveManagedBinaryPath: Effect.Effect<string | null> =
      usesDefaultBinary && usesLocalServer && Option.isSome(managedBinary)
        ? Effect.gen(function* () {
            if (yield* isUnmigratedV1Database) return null;
            return yield* managedBinary.value.resolveBinaryPath;
          })
        : Effect.succeed(null);
    const resolveBinaryPath: Effect.Effect<string> = resolveManagedBinaryPath.pipe(
      Effect.map((resolved) => resolved ?? effectiveConfig.binaryPath),
    );
    const leaseManagedBinary =
      Option.isSome(managedBinary) && managedBinary.value.acquireLease
        ? managedBinary.value.acquireLease
        : undefined;
    const probeRuntimeFor = (binaryPath: string, probeEnv: NodeJS.ProcessEnv) =>
      probeOpenCodeRuntime({ ...effectiveConfig, binaryPath }, probeEnv).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
      );
    const runtimeProbe = yield* makeOpenCodeRuntimeProbe(
      (binaryPath) => probeRuntimeFor(binaryPath, providerProbeEnvironment(processEnv)),
      resolveBinaryPath,
    );
    // A mise shim cannot install OpenCode offline; a session or text generation the user started
    // may, so without a cached result it probes once online and caches what mise installed.
    const resolveRuntime =
      effectiveConfig.serverUrl.trim().length > 0
        ? runtimeProbe.get
        : Effect.gen(function* () {
            const cached = yield* runtimeProbe.lastSuccess;
            if (Option.isSome(cached)) return cached.value;
            const binaryPath = yield* resolveBinaryPath;
            const probed = yield* probeRuntimeFor(binaryPath, processEnv);
            yield* runtimeProbe.record(binaryPath, probed);
            return probed;
          });
    const noUpdate = makeManualOnlyProviderMaintenanceCapabilities({
      provider: DRIVER_KIND,
      packageName: null,
    });
    let cachedMaintenanceBinaryPath: string | undefined;
    const maintenanceFor = Effect.fn("OpenCodeDriver.maintenanceFor")(
      function* (probed: typeof runtimeProbe.get) {
        const managedPath = yield* resolveManagedBinaryPath;
        const resolvedPath = managedPath ?? effectiveConfig.binaryPath;
        const generation = yield* probed.pipe(
          Effect.map((result) => result.generation),
          Effect.option,
        );
        if (Option.isNone(generation)) {
          cachedMaintenanceBinaryPath = resolvedPath;
          return noUpdate;
        }
        if (managedPath !== null && Option.isSome(managedBinary)) {
          cachedMaintenanceBinaryPath = resolvedPath;
          return {
            ...makeManualOnlyProviderMaintenanceCapabilities({
              provider: DRIVER_KIND,
              packageName: "@opencode/cli",
              installPath: managedPath,
            }),
            ...(managedBinary.value.runManagedUpdate
              ? {
                  managedUpdate: {
                    lockKey: `${DRIVER_KIND}-managed`,
                    run: managedBinary.value.runManagedUpdate,
                  },
                }
              : {}),
          };
        }
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          openCodeUpdateFor(generation.value),
          {
            binaryPath: effectiveConfig.binaryPath,
            env: processEnv,
            npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
          },
        );
        cachedMaintenanceBinaryPath = resolvedPath;
        return capabilities;
      },
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const cachedMaintenance = yield* makeCachedProviderMaintenanceResolution(
      maintenanceFor(
        isLocalOpenCodeServerUrl(effectiveConfig.serverUrl)
          ? probeOpenCodeBinary(
              effectiveConfig.binaryPath,
              providerProbeEnvironment(processEnv),
            ).pipe(
              Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
              Effect.catch(() => runtimeProbe.get),
            )
          : runtimeProbe.get,
      ),
    );
    const resolveMaintenance = (options?: { readonly fresh?: boolean }) =>
      !effectiveConfig.enabled
        ? Effect.succeed(noUpdate)
        : Effect.gen(function* () {
            const currentBinaryPath = yield* resolveBinaryPath;
            const pathChanged =
              cachedMaintenanceBinaryPath !== undefined &&
              cachedMaintenanceBinaryPath !== currentBinaryPath;
            const fresh = options?.fresh === true || pathChanged;
            if (fresh) {
              yield* runtimeProbe.refresh.pipe(Effect.ignore);
            }
            return yield* cachedMaintenance({ fresh });
          });
    const openCodeV1Adapter = yield* OpenCodeAdapterV2.OpenCodeAdapterV2Driver.create({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config: effectiveConfig,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build OpenCode orchestration adapter.",
            cause,
          }),
      ),
    );
    const openCode2Server = yield* OpenCode2Server.make({
      binaryPath: resolveBinaryPath,
      serverUrl: effectiveConfig.serverUrl,
      serverPassword: effectiveConfig.serverPassword,
      directory: host.paths.cwd,
      environment: processEnv,
      ...(leaseManagedBinary ? { leaseBinary: leaseManagedBinary } : {}),
    }).pipe(
      Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
      Effect.provideService(
        OpenCode2Client.OpenCode2Client,
        yield* OpenCode2Client.make.pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
      ),
    );
    // An external server may not have the host's cwd; without a location it uses its own default.
    const machineDirectory = (connection: OpenCode2Server.OpenCode2Connection) =>
      connection.external ? undefined : host.paths.cwd;
    // OpenCode's /api/info does not expose an external server's database path, and a loopback URL
    // can also point to an SSH tunnel or a custom-env server, so URL-configured instances bind by URL.
    const resolveCredentialBindingKey = Effect.sync(() => {
      const configuredUrl = effectiveConfig.serverUrl.trim();
      if (configuredUrl.length > 0) {
        const parsed = URL.parse(configuredUrl);
        const normalized = parsed
          ? `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`
          : configuredUrl.replace(/\/+$/, "");
        return `opencode:server:${normalized}`;
      }
      if (localDatabasePath === null) {
        return `opencode:memory:${instanceId}`;
      }
      return `opencode:db:${localDatabasePath}`;
    });
    const credentialBinding = {
      owner: "provider" as const,
      key: yield* resolveCredentialBindingKey,
    };
    const isV2Ready: Effect.Effect<boolean> = !effectiveConfig.enabled
      ? Effect.succeed(false)
      : runtimeProbe.lastSuccess.pipe(
          Effect.map((probed) => Option.isSome(probed) && probed.value.generation === "v2"),
        );
    const ensureV2Ready = Effect.fn("ensureV2Ready")(function* (operation: string) {
      if (!effectiveConfig.enabled) {
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail: "Enable OpenCode before managing sign-in.",
        });
      }
      const cached = yield* runtimeProbe.lastSuccess;
      if (Option.isSome(cached)) {
        if (cached.value.generation === "v2") return;
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail: "In-app sign-in requires OpenCode 2.",
        });
      }
      const probed = yield* runtimeProbe.get.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation,
              detail: "OpenCode 2 must be installed and reachable before signing in.",
              cause,
            }),
        ),
      );
      if (probed.generation !== "v2") {
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail: "In-app sign-in requires OpenCode 2.",
        });
      }
    });
    let triggerSnapshotRefresh: Effect.Effect<void> = Effect.void;
    const refreshSharedPeers = Effect.suspend(() => {
      const peers = sharedCredentialPeers.get(host)?.get(credentialBinding.key);
      if (!peers) return Effect.void;
      return Effect.forEach(
        Array.from(peers).filter((peer) => peer.instanceId !== instanceId),
        (peer) => peer.refresh.pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      );
    });
    const openCode2Auth = yield* makeOpenCode2Auth({
      instanceId,
      credentialBinding,
      server: openCode2Server,
      directoryForConnection: machineDirectory,
      isEnabled: () => effectiveConfig.enabled,
      isV2Ready,
      ensureV2Ready,
      onAuthChanged: Effect.suspend(() =>
        Effect.all([triggerSnapshotRefresh, refreshSharedPeers], {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    });
    const orchestrationAdapter = selectOpenCodeRuntimeAdapter({
      probe: runtimeProbe,
      resolve: resolveRuntime,
      v1: openCodeV1Adapter,
      v2: yield* OpenCode2AdapterV2.make(instanceId).pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, openCode2Server),
      ),
    });
    const catalogWatch = yield* makeOpenCode2CatalogWatch(processEnv);
    const followMachineCatalog = (connection: OpenCode2Server.OpenCode2Connection) =>
      catalogWatch.follow(
        connection.url,
        connection.events,
        loadOpenCode2DirectoryCatalog(connection.client, machineDirectory(connection)),
      );
    // Locations whose scan T3 saw end on the current server; a scan is announced only once.
    let scans = { url: "", scanned: new Set<string>() };
    // Skills that appear after a location's scan, such as a new SKILL.md or an MCP server's skills,
    // are announced by another skill.updated.
    const skillRescans = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(skillRescans));
    const skillUpdates = new Map<string, number>();
    // Locations T3 has listed, by the cwd the registry asked for.
    const listed = new Map<string, string>();
    const driverScope = yield* Effect.scope;
    // A configured server keeps one connection, so a dropped event stream is resubscribed on read.
    let following:
      | { readonly url: string; readonly subscribed: Deferred.Deferred<void> }
      | undefined;
    const followScans = Effect.fn("OpenCodeDriver.followScans")(function* (
      connection: OpenCode2Server.OpenCode2Connection,
    ) {
      if (following?.url === connection.url) return yield* Deferred.await(following.subscribed);
      const current = { url: connection.url, subscribed: yield* Deferred.make<void>() };
      following = current;
      const stopFollowing = Effect.sync(() => {
        if (following === current) following = undefined;
      }).pipe(Effect.andThen(Deferred.succeed(current.subscribed, undefined)));
      // Resubscribing to the same server keeps the scans it already announced.
      if (scans.url !== connection.url) scans = { url: connection.url, scanned: new Set() };
      const { scanned } = scans;
      const noteSkillUpdate = (event: {
        readonly type: string;
        readonly location?: { readonly directory?: string } | undefined;
      }) => {
        const directory = event.location?.directory;
        // The skill.updated that ends a scan is covered by the read that waits for that scan.
        if (
          event.type !== "skill.updated" ||
          directory === undefined ||
          !(scanned.has(directory) || listed.has(directory))
        ) {
          return Effect.void;
        }
        skillUpdates.set(directory, (skillUpdates.get(directory) ?? 0) + 1);
        const cwd = listed.get(directory);
        return cwd === undefined ? Effect.void : Queue.offer(skillRescans, cwd);
      };
      // Subscribe before the caller reads: OpenCode sends no events from before a subscription.
      const scope = yield* Scope.fork(driverScope);
      const release = stopFollowing.pipe(Effect.andThen(Scope.close(scope, Exit.void)));
      const events = yield* connection.events.pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.option,
        Effect.onInterrupt(() => release),
      );
      if (events._tag === "None") return yield* release;
      yield* Deferred.succeed(current.subscribed, undefined);
      yield* Effect.forkIn(
        followOpenCode2Scans(events.value.pipe(Stream.tap(noteSkillUpdate)), (directory) =>
          Effect.sync(() => scanned.add(directory)),
        ).pipe(Effect.ensuring(release)),
        driverScope,
      );
    });
    // A session or text generation can start the server too, and reads no catalog when it does.
    yield* Stream.runForEach(openCode2Server.connections, (connection) =>
      followScans(connection).pipe(Effect.andThen(followMachineCatalog(connection))),
    ).pipe(Effect.forkScoped);
    const loadOpenCode2Models = yield* makeOpenCode2ModelLoader(
      openCode2Server.withConnection((connection) =>
        followMachineCatalog(connection).pipe(
          Effect.andThen(loadOpenCode2Catalog(connection.client, machineDirectory(connection))),
        ),
      ),
      processEnv,
    );
    const listOpenCode2Workspace = (cwd: string) =>
      openCode2Server.withConnection((connection) =>
        Effect.gen(function* () {
          const { client, events, url } = connection;
          const [, stream] = yield* Effect.all(
            [followScans(connection), events.pipe(Effect.option)],
            {
              concurrency: "unbounded",
            },
          );
          // OpenCode names a location by its resolved path (no trailing slash or `..`).
          const directory = pathService.resolve(cwd);
          const location = { directory };
          if (scans.url !== url) scans = { url, scanned: new Set() };
          const { scanned: seen } = scans;
          const scanned = yield* Deferred.make<void>();
          if (stream._tag === "Some") {
            yield* followOpenCode2Scans(stream.value, (scannedDirectory) =>
              scannedDirectory === directory
                ? Deferred.succeed(scanned, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ).pipe(Effect.forkScoped);
          }
          const wasListed = listed.has(directory);
          let skillUpdatesBeforeRead = 0;
          const workspace = yield* loadOpenCode2Workspace(
            Effect.sync(() => {
              skillUpdatesBeforeRead = skillUpdates.get(directory) ?? 0;
            }).pipe(
              Effect.andThen(
                Effect.all(
                  {
                    skills: client.skill.list({ location }).pipe(Effect.map((list) => list.data)),
                    commands: client.command
                      .list({ location })
                      .pipe(Effect.map((list) => list.data)),
                  },
                  { concurrency: "unbounded" },
                ),
              ),
            ),
            Deferred.await(scanned),
            // Without events no scan can be awaited, so trust the first read as before.
            stream._tag === "None" || seen.has(directory),
            processEnv,
          );
          // A location loaded before T3 watched never announces its scan; wait for it only once.
          seen.add(directory);
          listed.set(directory, cwd);
          // The listener rescans a listed location itself; a first read may miss what it announced.
          if (!wasListed && (skillUpdates.get(directory) ?? 0) !== skillUpdatesBeforeRead) {
            yield* Queue.offer(skillRescans, cwd);
          }
          return workspace;
        }).pipe(Effect.scoped),
      );
    const serverOwner = yield* OpenCodeServerOwner.make({
      binaryPath: resolveBinaryPath,
      directory: host.paths.cwd,
      ...(effectiveConfig.serverPassword ? { serverPassword: effectiveConfig.serverPassword } : {}),
      environment: processEnv,
      ...(leaseManagedBinary ? { leaseBinary: leaseManagedBinary } : {}),
    });
    const rawOpenCode2TextGeneration = yield* OpenCode2TextGeneration.make().pipe(
      Effect.provideService(OpenCode2Server.OpenCode2Server, openCode2Server),
    );
    const protectOpenCode2TextGeneration = Effect.fn(
      "OpenCodeDriver.protectOpenCode2TextGeneration",
    )(
      function* <A>(_operation: string, effect: Effect.Effect<A, TextGenerationError>) {
        const registered = sharedCredentialPeers.get(host)?.get(credentialBinding.key);
        const peerAuths = new Map<ProviderInstanceId, OpenCode2Auth["controller"]>([
          [instanceId, openCode2Auth.controller],
        ]);
        if (registered) {
          for (const peer of registered) {
            peerAuths.set(peer.instanceId, peer.auth);
          }
        }
        const orderedPeers = Array.from(peerAuths.entries()).toSorted(([left], [right]) =>
          left < right ? -1 : left > right ? 1 : 0,
        );
        for (const [, peerAuth] of orderedPeers) {
          if (peerAuth.isChangingCredentials && (yield* peerAuth.isChangingCredentials)) {
            return yield* new ProviderSetupError({
              instanceId,
              operation: "session",
              detail: "Provider sign-in is changing. Try again after it finishes.",
            });
          }
        }
        let admitted: Effect.Effect<A, TextGenerationError | ProviderSetupError, Scope.Scope> =
          effect;
        // Acquire peer access gates in deterministic instanceId order so sibling credential
        // changes block and interrupt shared text generation without lock-order cycles.
        for (const [, peerAuth] of orderedPeers.toReversed()) {
          if (peerAuth.withAccess) {
            admitted = peerAuth.withAccess(admitted);
          }
        }
        return yield* admitted;
      },
      (self, operation) =>
        self.pipe(
          Effect.scoped,
          Effect.mapError((cause) =>
            isTextGenerationError(cause)
              ? cause
              : new TextGenerationError({
                  operation,
                  detail: "detail" in cause ? cause.detail : "OpenCode text generation failed.",
                  cause,
                }),
          ),
        ),
    );
    const guardedOpenCode2TextGeneration: ProviderTextGeneration = {
      generateCommitMessage: (input) =>
        protectOpenCode2TextGeneration(
          "generateCommitMessage",
          rawOpenCode2TextGeneration.generateCommitMessage(input),
        ),
      generatePrContent: (input) =>
        protectOpenCode2TextGeneration(
          "generatePrContent",
          rawOpenCode2TextGeneration.generatePrContent(input),
        ),
      generateBranchName: (input) =>
        protectOpenCode2TextGeneration(
          "generateBranchName",
          rawOpenCode2TextGeneration.generateBranchName(input),
        ),
      generateThreadTitle: (input) =>
        protectOpenCode2TextGeneration(
          "generateThreadTitle",
          rawOpenCode2TextGeneration.generateThreadTitle(input),
        ),
      generateReviewGuide: (input) =>
        protectOpenCode2TextGeneration(
          "generateReviewGuide",
          rawOpenCode2TextGeneration.generateReviewGuide(input),
        ),
      generateTranscriptionPostProcessing: (input) =>
        protectOpenCode2TextGeneration(
          "generateTranscriptionPostProcessing",
          rawOpenCode2TextGeneration.generateTranscriptionPostProcessing(input),
        ),
    };
    const textGeneration = selectOpenCodeRuntimeTextGeneration(
      resolveRuntime,
      yield* makeOpenCodeTextGeneration(effectiveConfig).pipe(
        Effect.provideService(OpenCodeServerOwner.OpenCodeServerOwner, serverOwner),
      ),
      guardedOpenCode2TextGeneration,
    );

    // Reads OpenCode's auth.json and credential table for the Go key.
    const legacyUsageLimits = withUsageAccess(
      usageAccess,
      readOpenCodeGoUsageLimits({
        enabled: effectiveConfig.enabled,
        serverUrl: effectiveConfig.serverUrl,
        environment: processEnv,
      }),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(Digest.Digest, digest),
    );
    let unsupportedUsageVersion: string | undefined;
    const checkUsageLimits = Effect.gen(function* () {
      if (!effectiveConfig.enabled) return yield* legacyUsageLimits;
      const runtime = yield* runtimeProbe.get;
      if (runtime.generation === "v1" || runtime.version === unsupportedUsageVersion)
        return yield* legacyUsageLimits;
      const limits = yield* openCode2Server.withConnection((connection) =>
        connection.usageLimits(machineDirectory(connection)),
      );
      if (limits === undefined) unsupportedUsageVersion = runtime.version;
      if (limits !== undefined && limits.unavailable?.reason !== "unsupported") return limits;
      // Without a Console workspace the server reports nothing, but a local Go key still has usage.
      const legacy = yield* legacyUsageLimits;
      return limits !== undefined && legacy.unavailable?.reason === "unsupported" ? limits : legacy;
    }).pipe(
      // Each inner stage (version probe, server startup/verify, usage HTTP reads) bounds itself,
      // so cold starts and T3CODE_OPENCODE_PROBE_TIMEOUT_MS overrides are not cut off at 10s.
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) => ({
          checkedAt: DateTime.formatIso(now),
          windows: [],
          unavailable: {
            reason: "probeFailed" as const,
            message: "OpenCode could not read workspace usage.",
          },
        })),
      ),
    );
    let confirmedZeroAccounts = false;
    let lastCheckedIsV2 = false;
    const checkProvider = Effect.gen(function* () {
      let latestProbed: ProbedOpenCode | undefined;
      const { provider, usageLimits, installedVersion } = yield* Effect.all(
        {
          // A configured loopback server reports its running version. Probe the local
          // CLI separately so a completed npm update is not mistaken for a failure
          // while that independently managed server still runs the previous binary.
          installedVersion:
            effectiveConfig.enabled && isLocalOpenCodeServerUrl(effectiveConfig.serverUrl)
              ? probeOpenCodeBinary(
                  effectiveConfig.binaryPath,
                  providerProbeEnvironment(processEnv),
                ).pipe(
                  Effect.map((probed) => probed.version),
                  Effect.orElseSucceed(() => undefined),
                )
              : Effect.void,
          provider: checkOpenCodeProviderStatus(
            effectiveConfig,
            host.paths.cwd,
            runtimeProbe.refresh.pipe(
              Effect.tap((probed) =>
                Effect.sync(() => {
                  latestProbed = probed;
                }),
              ),
            ),
            loadOpenCode2Models,
            processEnv,
            host.compatibility,
          ).pipe(
            Effect.annotateLogs({ providerInstanceId: instanceId }),
            Effect.annotateSpans({ providerInstanceId: instanceId }),
          ),
          usageLimits: checkUsageLimits,
        },
        { concurrency: "unbounded" },
      );
      const probed = latestProbed ?? Option.getOrUndefined(yield* runtimeProbe.lastSuccess);
      const isV1 = probed?.generation === "v1";
      const isV2 = probed?.generation === "v2";
      lastCheckedIsV2 = isV2;
      const hasV1Database = yield* isUnmigratedV1Database;
      const authSummary =
        isV2 && provider.enabled && provider.installed
          ? yield* openCode2Auth.readAuthSummary
          : null;
      if (provider.status !== "error") {
        confirmedZeroAccounts =
          isV2 &&
          provider.enabled &&
          provider.installed &&
          authSummary !== null &&
          authSummary.connectedCount === 0;
      }
      const auth =
        isV2 && provider.enabled && provider.installed
          ? authSummary !== null
            ? authSummary.connectedCount > 0
              ? {
                  ...provider.auth,
                  status: "authenticated" as const,
                  type: "opencode",
                  label: authSummary.labels.join(", "),
                  canLogout: authSummary.canLogout,
                }
              : provider.status === "ready"
                ? {
                    ...provider.auth,
                    status: "authenticated" as const,
                    type: "opencode-free",
                    label: "Free models",
                    canLogout: false,
                  }
                : {
                    ...provider.auth,
                    canLogout: false,
                  }
            : {
                ...provider.auth,
                status: "unknown" as const,
                canLogout: false,
              }
          : provider.auth;
      return {
        ...provider,
        auth,
        setup: {
          canAuthenticate: effectiveConfig.enabled && provider.installed && isV2,
          canInstall: !isV1 && !hasV1Database && canInstallManaged,
        },
        usageLimits,
        ...(installedVersion === undefined ? {} : { installedVersion }),
      };
    }).pipe(
      Effect.map(stampIdentity),
      Effect.provideService(OpenCodeServerOwner.OpenCodeServerOwner, serverOwner),
      Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
    );
    // The CLI writes its full JSON inventory to stdout, but the Bun-compiled binary does not
    // flush more than one 64KB pipe buffer to a non-TTY stdout, so the piped output arrives
    // truncated and unparseable — which degrades to an empty skill list and poisons the workspace
    // snapshot the `$` picker reads.
    const loadWorkspaceInventory = (
      client: Parameters<typeof OpenCodeRuntime.loadOpenCodeCommands>[0],
    ) =>
      Effect.all(
        {
          skills: openCodeRuntime.loadOpenCodeSkills(client),
          commandInventory: OpenCodeRuntime.loadOpenCodeCommands(client).pipe(
            Effect.timeoutOption(resolveProviderProbeTimeoutMs("opencode", 10_000, processEnv)),
            Effect.map((commands) => ({
              commands: Option.getOrElse(commands, () => []),
              slashCommandsPending: Option.isNone(commands),
            })),
            // SDK errors leave command discovery to the provider's health.
            Effect.orElseSucceed(() => ({
              commands: [],
              slashCommandsPending: undefined,
            })),
          ),
          // A project's opencode.jsonc can define its own providers.
          models: OpenCodeRuntime.loadOpenCodeProviderCatalog(client).pipe(
            Effect.timeoutOption("10 seconds"),
            Effect.map(
              Option.flatMapNullishOr((catalog) =>
                openCodeProviderModels(effectiveConfig, catalog),
              ),
            ),
            Effect.orElseSucceed(() => Option.none<ReadonlyArray<ServerProviderModel>>()),
          ),
        },
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map(({ skills, commandInventory, models }) => ({
          skills,
          models,
          ...commandInventory,
        })),
      );
    const loadWorkspaceForCwd = (cwd: string) =>
      effectiveConfig.serverUrl.trim().length > 0
        ? Effect.scoped(
            Effect.gen(function* () {
              const server = yield* openCodeRuntime.connectToOpenCodeServer({
                binaryPath: effectiveConfig.binaryPath,
                directory: cwd,
                serverUrl: effectiveConfig.serverUrl,
                ...(effectiveConfig.serverPassword
                  ? { serverPassword: effectiveConfig.serverPassword }
                  : {}),
                environment: processEnv,
              });
              const client = openCodeRuntime.createOpenCodeSdkClient({
                baseUrl: server.url,
                directory: cwd,
                ...(effectiveConfig.serverPassword
                  ? { serverPassword: effectiveConfig.serverPassword }
                  : {}),
              });
              return yield* loadWorkspaceInventory(client);
            }),
          )
        : serverOwner.withServer((server) =>
            loadWorkspaceInventory(
              openCodeRuntime.createOpenCodeSdkClient({
                baseUrl: server.url,
                directory: cwd,
                ...(server.serverPassword !== undefined
                  ? { serverPassword: server.serverPassword }
                  : {}),
              }),
            ),
          );

    const serverUrl = effectiveConfig.serverUrl.trim();
    const retireOwnedServers = openCode2Server.forget.pipe(Effect.andThen(serverOwner.retire));
    const afterUpdate =
      serverUrl.length > 0
        ? replaceOutdatedService({
            binaryPath: effectiveConfig.binaryPath,
            serverUrl,
            environment: processEnv,
          }).pipe(
            Effect.ensuring(openCode2Server.forget),
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: "Failed to replace the OpenCode service after an update.",
                  cause,
                }),
            ),
            Effect.provideService(AgentScope, agentScope),
            Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, pathService),
          )
        : retireOwnedServers;

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<OpenCodeSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      checkProviderOnSettingsChange: () => false,
      // A failed or still-loading catalog or unreadable auth summary must recover
      // without a manual refresh. Healthy instances need no recurring server starts.
      refreshOnInterval: (snapshot) =>
        snapshot.enabled &&
        snapshot.installed &&
        (snapshot.auth.status === "unknown" ||
          (snapshot.status !== "ready" && snapshot.auth.status !== "unauthenticated")),
      initialSnapshot: (settings) =>
        Effect.all([makePendingOpenCodeProvider(settings.provider), isUnmigratedV1Database]).pipe(
          Effect.map(([draft, hasV1Database]) => ({
            ...draft,
            setup: {
              canAuthenticate: false,
              canInstall: !hasV1Database && canInstallManaged,
            },
          })),
          Effect.map(stampIdentity),
        ),
      checkProvider,
      checkUsageLimits,
      recoverUsageOnInterval: true,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: Effect.fn("enrichSnapshot")(function ({
        settings,
        snapshot,
        publishSnapshot,
        signalEnriched,
      }) {
        const freeOnly = confirmedZeroAccounts;
        const snapshotIsV2 = lastCheckedIsV2;
        let enriched = snapshot;
        let catalog: ReadonlyArray<OpenCode2Model> | undefined;
        let advisoryReady = false;
        // Each publication replaces the whole snapshot, so both sources publish their combination.
        const publishing = Semaphore.makeUnsafe(1);
        const publish = publishing.withPermit(
          Effect.suspend(() =>
            publishSnapshot(
              !snapshotIsV2 || catalog === undefined
                ? enriched
                : withOpenCode2Catalog(enriched, effectiveConfig, catalog, { freeOnly }),
            ),
          ),
        );
        return Effect.all(
          [
            resolveMaintenance().pipe(
              Effect.flatMap((maintenanceCapabilities) =>
                enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
                  enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
                }),
              ),
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
              Effect.flatMap((enrichedSnapshot) => {
                enriched = enrichedSnapshot;
                advisoryReady = true;
                return publish;
              }),
              Effect.onExit((exit) =>
                Exit.hasInterrupts(exit)
                  ? Effect.void
                  : Effect.suspend(() => {
                      const shouldPublishCatalog =
                        snapshotIsV2 && !advisoryReady && catalog !== undefined;
                      advisoryReady = true;
                      return shouldPublishCatalog
                        ? publish.pipe(Effect.andThen(signalEnriched))
                        : signalEnriched;
                    }),
              ),
            ),
            snapshotIsV2
              ? Stream.runForEach(catalogWatch.changes, (listed) => {
                  catalog = listed;
                  return advisoryReady ? publish : Effect.void;
                })
              : Effect.void,
          ],
          { concurrency: "unbounded", discard: true },
        );
      }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build OpenCode snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );

    triggerSnapshotRefresh = snapshot.refresh.pipe(Effect.asVoid, Effect.ignore);

    const peerEntry: SharedCredentialPeer = {
      instanceId,
      auth: openCode2Auth.controller,
      refresh: !effectiveConfig.enabled
        ? Effect.void
        : (openCode2Auth.controller.refreshMethods ?? Effect.void).pipe(
            Effect.andThen(snapshot.refresh),
            Effect.asVoid,
            Effect.ignore,
          ),
    };
    let hostPeers = sharedCredentialPeers.get(host);
    if (!hostPeers) {
      hostPeers = new Map();
      sharedCredentialPeers.set(host, hostPeers);
    }
    let bindingPeers = hostPeers.get(credentialBinding.key);
    if (!bindingPeers) {
      bindingPeers = new Set();
      hostPeers.set(credentialBinding.key, bindingPeers);
    }
    bindingPeers.add(peerEntry);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        const map = sharedCredentialPeers.get(host);
        const set = map?.get(credentialBinding.key);
        if (!set) return;
        set.delete(peerEntry);
        if (set.size === 0) map?.delete(credentialBinding.key);
      }),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      auth: openCode2Auth.controller,
      // A scan never installs OpenCode: without an offline probe result it fails and keeps the
      // last inventory rather than guessing 1.x.
      snapshotForCwd: (cwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : runtimeProbe.get.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail: `Failed to probe OpenCode for '${cwd}'`,
                    cause,
                  }),
              ),
              Effect.flatMap((probed) =>
                byOpenCodeRuntime(Effect.succeed(probed), {
                  v2: Effect.all(
                    [
                      snapshot.getSnapshot,
                      // A project's opencode.jsonc can define its own providers.
                      openCode2Server
                        .withConnection(({ client, events, url }) => {
                          const read = loadOpenCode2DirectoryCatalog(client, cwd);
                          return readSettledOpenCode2Catalog(read, processEnv).pipe(
                            Effect.tap((settled) =>
                              catalogWatch.follow(url, events, read, {
                                cwd,
                                ...Option.match(settled, {
                                  onNone: () => ({}),
                                  onSome: (catalog) => ({ settled: catalog }),
                                }),
                              }),
                            ),
                          );
                        })
                        .pipe(
                          Effect.orElseSucceed(() => Option.none<ReadonlyArray<OpenCode2Model>>()),
                          Effect.map(
                            Option.map((catalog) =>
                              openCode2ProviderModels(effectiveConfig, catalog),
                            ),
                          ),
                        ),
                      listOpenCode2Workspace(cwd).pipe(
                        // Leaves room for the reads around the scan wait, which uses the same override.
                        Effect.timeout(
                          2 * resolveProviderProbeTimeoutMs("opencode", 10_000, processEnv),
                        ),
                        Effect.mapError(
                          (cause) =>
                            new ProviderDriverError({
                              driver: DRIVER_KIND,
                              instanceId,
                              detail: `Failed to list OpenCode commands and skills for '${cwd}'`,
                              cause,
                            }),
                        ),
                      ),
                    ],
                    { concurrency: "unbounded" },
                  ).pipe(
                    Effect.map(([machineSnapshot, cwdModels, { skills, commands }]) => ({
                      ...machineSnapshot,
                      ...workspaceModelsFor(machineSnapshot.models, cwdModels),
                      skills: openCode2SkillsToServerProviderSkills(skills),
                      slashCommands: openCode2CommandsToServerProviderSlashCommands(commands),
                      // A finished scan lists at least the built-ins. None means it
                      // timed out, so the registry decides from the provider's health.
                      slashCommandsPending: commands.length > 0 ? false : undefined,
                    })),
                  ),
                  v1: Effect.all([
                    snapshot.getSnapshot,
                    loadWorkspaceForCwd(cwd).pipe(
                      // Leaves room for connection setup before the command fallback below.
                      Effect.timeout(
                        2 * resolveProviderProbeTimeoutMs("opencode", 10_000, processEnv),
                      ),
                    ),
                  ]).pipe(
                    Effect.map(
                      ([machineSnapshot, { skills, models, commands, slashCommandsPending }]) => ({
                        ...machineSnapshot,
                        ...workspaceModelsFor(machineSnapshot.models, models),
                        skills: openCodeSkillsToServerProviderSkills(skills),
                        slashCommands: openCodeCommandsToServerProviderSlashCommands(commands),
                        slashCommandsPending,
                      }),
                    ),
                    Effect.mapError(
                      (cause) =>
                        new ProviderDriverError({
                          driver: DRIVER_KIND,
                          instanceId,
                          detail: `Failed to probe OpenCode commands and skills for '${cwd}'`,
                          cause,
                        }),
                    ),
                  ),
                }),
              ),
            ),
      workspaceRescans: Stream.merge(catalogWatch.rescans, Stream.fromQueue(skillRescans)),
      invalidateCaches: retireOwnedServers.pipe(Effect.andThen(runtimeProbe.invalidate)),
      // On Windows a running server locks the executable the installer must replace.
      beforeUpdate: Effect.all([serverOwner.closeIdle, openCode2Server.closeIdle], {
        concurrency: "unbounded",
        discard: true,
      }),
      afterUpdate,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
