import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import { findVoiceDecoder } from "@t3tools/shared/m4a";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { MAX_SOCKET_ACK_WINDOW } from "@t3tools/shared/socketFrameParts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { resolveServerInstallation } from "../cli/invocation.ts";
import { readAlwaysOn } from "../cloud/alwaysOn.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  readAgentActivityPublishingActive,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import { resolveServerSelfUpdateCapability } from "../cloud/selfUpdate.ts";
import { resolveServiceLauncherMode } from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isSpeechPlatformSupported } from "../speech/platform.ts";
import { opensWindowsDrivePaths } from "../workspace/hostDrivePath.ts";
import { resolveServerEnvironmentLabel } from "./ServerEnvironmentLabel.ts";
import { detectServerEnvironmentMachineKind } from "./ServerEnvironmentMachine.ts";

export class ServerEnvironmentIdPersistenceError extends Schema.TaggedError<ServerEnvironmentIdPersistenceError>()(
  "ServerEnvironmentIdPersistenceError",
  {
    operation: Schema.Literals(["check", "read", "write", "initialize"]),
    environmentIdPath: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.operation === "initialize") {
      return `Server environment ID file is missing or empty after initialization at '${this.environmentIdPath}'.`;
    }
    return `Server environment ID ${this.operation} failed at '${this.environmentIdPath}'.`;
  }
}

export class ServerEnvironment extends Context.Service<
  ServerEnvironment,
  {
    readonly getEnvironmentId: Effect.Effect<EnvironmentId>;
    readonly getDescriptor: Effect.Effect<ExecutionEnvironmentDescriptor>;
    readonly agentActivityPublishingChanges?: Stream.Stream<boolean>;
  }
>()("t3/environment/ServerEnvironment") {}

export class ServerEnvironmentIdentity extends Context.Service<
  ServerEnvironmentIdentity,
  {
    readonly getEnvironmentId: Effect.Effect<EnvironmentId>;
  }
>()("t3/environment/ServerEnvironment/ServerEnvironmentIdentity") {}

function platformOs(platform: NodeJS.Platform): ExecutionEnvironmentDescriptor["platform"]["os"] {
  switch (platform) {
    case "darwin":
      return "darwin";
    case "linux":
      return "linux";
    case "win32":
      return "windows";
    default:
      return "unknown";
  }
}

function platformArch(
  architecture: NodeJS.Architecture,
): ExecutionEnvironmentDescriptor["platform"]["arch"] {
  switch (architecture) {
    case "arm64":
      return "arm64";
    case "x64":
      return "x64";
    default:
      return "other";
  }
}

const makeIdentity = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;

  const readPersistedEnvironmentId = Effect.gen(function* () {
    const exists = yield* fileSystem.exists(serverConfig.environmentIdPath).pipe(
      Effect.mapError(
        (cause) =>
          new ServerEnvironmentIdPersistenceError({
            operation: "check",
            environmentIdPath: serverConfig.environmentIdPath,
            cause,
          }),
      ),
    );
    if (!exists) {
      return null;
    }

    const raw = yield* fileSystem.readFileString(serverConfig.environmentIdPath).pipe(
      Effect.map((value) => value.trim()),
      Effect.mapError(
        (cause) =>
          new ServerEnvironmentIdPersistenceError({
            operation: "read",
            environmentIdPath: serverConfig.environmentIdPath,
            cause,
          }),
      ),
    );

    return raw.length > 0 ? raw : null;
  });

  const persistEnvironmentId = Effect.fn("ServerEnvironmentIdentity.persistEnvironmentId")(
    function* (value: string, mode: "create" | "recover") {
      const destinationPath =
        mode === "recover"
          ? `${serverConfig.environmentIdPath}.recovery`
          : serverConfig.environmentIdPath;
      const tempPath = yield* fileSystem.makeTempFileScoped({
        directory: serverConfig.stateDir,
        prefix: ".environment-id-",
      });
      yield* fileSystem.writeFileString(tempPath, `${value}\n`);
      // Publish the completed file without replacing an ID created by another process.
      yield* fileSystem.link(tempPath, destinationPath).pipe(
        Effect.catchIf(
          (cause) => cause.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
      );
      if (mode === "recover") {
        // Keep the recovery ID so delayed initializers also publish the same winner.
        yield* fileSystem.remove(tempPath);
        yield* fileSystem.copyFile(destinationPath, tempPath);
        yield* fileSystem.rename(tempPath, serverConfig.environmentIdPath);
      }
    },
    Effect.scoped,
    Effect.mapError(
      (cause) =>
        new ServerEnvironmentIdPersistenceError({
          operation: "write",
          environmentIdPath: serverConfig.environmentIdPath,
          cause,
        }),
    ),
  );

  let environmentIdRaw = yield* readPersistedEnvironmentId;
  if (!environmentIdRaw) {
    const generated = yield* random.uuidV4();
    yield* persistEnvironmentId(generated, "create");
    let winner = yield* readPersistedEnvironmentId;
    if (winner === null) {
      yield* persistEnvironmentId(generated, "recover");
      winner = yield* readPersistedEnvironmentId;
    }
    if (winner === null) {
      return yield* new ServerEnvironmentIdPersistenceError({
        operation: "initialize",
        environmentIdPath: serverConfig.environmentIdPath,
      });
    }
    environmentIdRaw = winner;
  }

  const environmentId = EnvironmentId.make(environmentIdRaw);
  return ServerEnvironmentIdentity.of({
    getEnvironmentId: Effect.succeed(environmentId),
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const identity = yield* ServerEnvironmentIdentity;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;
  const hostLibc = hostPlatform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
  const environmentId = yield* identity.getEnvironmentId;
  const cwdBaseName = path.basename(serverConfig.cwd).trim();
  // Host label and machine probes spawn OS commands; run them concurrently with startup and join on descriptor reads.
  const hostMetadataFiber = yield* Effect.all(
    {
      label: resolveServerEnvironmentLabel({ cwdBaseName }),
      machine: detectServerEnvironmentMachineKind(),
    },
    { concurrency: "unbounded" },
  ).pipe(Effect.forkScoped);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const launcher = yield* resolveServiceLauncherMode();
  const serverSelfUpdate = resolveServerSelfUpdateCapability({
    desktopManaged: serverConfig.mode === "desktop",
    launcherManaged: launcher.managed,
  });
  const serverInstallation = serverSelfUpdate === null ? yield* resolveServerInstallation : null;
  // The desktop reports whether it can install updates; requests travel over its control fd.
  const desktopAppUpdate =
    serverSelfUpdate === "desktop-managed" &&
    serverConfig.desktopAppUpdate === true &&
    serverConfig.desktopTelemetryControlFd !== undefined;

  const databaseMigration = databaseMigrationHead(serverConfig.dbPath);
  const windowsDrivePaths = yield* opensWindowsDrivePaths();
  const baseDescriptor: Omit<ExecutionEnvironmentDescriptor, "label" | "platform"> = {
    environmentId,
    serverVersion: packageJson.version,
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
    capabilities: {
      repositoryIdentity: true,
      connectionProbe: true,
      attachmentUploads: true,
      accessTokenRenewal: true,
      connectSessionRenewal: true,
      sessionKeyPairing: true,
      questionAttachments: true,
      fileAttachments: { maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES },
      pullRequests: true,
      pullRequestChecks: true,
      issues: true,
      linkedThreadRefreshes: true,
      issueLinkedThreads: true,
      gitHubIssueSummaries: true,
      guestShareList: true,
      gitLabIssueSummaries: true,
      reviewFileGroups: true,
      issueTrackerAccounts: true,
      sideChats: true,
      vcsBranchStatus: true,
      inlineMessageContext: true,
      requiredWorktreeBootstrap: true,
      worktreeLaunchWithoutBaseRef: true,
      threadSettlement: true,
      threadAutoSettlement: true,
      storageCleanup: true,
      storageCleanupRun: true,
      deleteOldToolCalls: true,
      databaseStorage: true,
      otlpEndpointCheck: true,
      textGeneratorUpdates: true,
      agentMcpServerUpdates: true,
      projectMcpServerEdits: true,
      secretSourceCheck: true,
      projectWorktreeCleanup: true,
      settledWorktreeCleanup: true,
      worktreesDirectory: true,
      fastWorktreeCheckout: true,
      // A Mac clones its cached checkout instead, which is about as fast.
      ...(hostPlatform === "darwin" ? {} : { createWorktreeAhead: true }),
      threadAutoSettlementScope: true,
      threadRestartContinuation: true,
      projectSettingsOverrides: true,
      projectProviderInstanceOverrides: true,
      threadSnooze: true,
      threadForceStop: true,
      hostPressure: true,
      environmentThemes: true,
      usageLimitSources: true,
      providerWorkspaceSnapshotsOnDemand: true,
      modelCatalogRefresh: true,
      usagePriceOverrides: true,
      usageModelAliases: true,
      threadPinning: true,
      threadPinReorder: true,
      threadActiveReorder: true,
      threadAutoSettleOptOut: true,
      threadProjectFromScratch: true,
      threadTitleRegeneration: true,
      commandOutputStreaming: true,
      threadVisitedTracking: true,
      threadPullRequests: true,
      threadPullRequestWatch: true,
      pullRequestStackActions: true,
      threadPullRequestLinking: true,
      serverResolvedCommandContext: true,
      threadStop: true,
      threadWorkspaceMoves: true,
      ...(hostPlatform === "win32" ? {} : { localServerStop: true }),
      previewTunnelSetting: true,
      environmentIcon: true,
      environmentName: true,
      projectCloneTracking: true,
      projectOrganization: true,
      ignoredFileListing: true,
      ignoredFileSearch: true,
      base64FileTransfer: true,
      windowsDrivePaths,
      triage: true,
      oneTimeSchedules: true,
      freshContext: true,
      scheduledTaskThreadModes: true,
      scheduledTaskSendMode: true,
      scheduledTaskGateScripts: true,
      npmReleaseLookup: true,
      voiceTranscription: isSpeechPlatformSupported(hostPlatform, hostArchitecture, hostLibc),
      cloudVoiceTranscription: true,
      voicePcm16: true,
      voiceM4a: (yield* findVoiceDecoder) ? "decode" : "passthrough",
      ...(serverSelfUpdate === null ? {} : { serverSelfUpdate }),
      ...(serverInstallation === null ? {} : { serverInstallation }),
      ...(serverSelfUpdate === "boot-service" || desktopAppUpdate
        ? { serverSelfUpdateProgress: true }
        : {}),
      ...(serverSelfUpdate === "boot-service" ? { serverUpdateStaging: true } : {}),
      ...(desktopAppUpdate ? { desktopAppUpdate: true, desktopAppChannelSwitch: true } : {}),
      serverBrowser: true,
      peerLinks: true,
      threadHandoffBlocked: true,
      threadGroups: true,
      mcpModeLimitHeader: true,
      linkFence: true,
      linkThreadStream: true,
      linkClientPairing: true,
      linkPairingForLink: true,
      threadImport: true,
      scratchHandoffGzip: true,
      runScopedThreadWait: true,
      mcpApprovalCodes: true,
      peerLinkPairingCodes: true,
      mcpHostedApproval: true,
      shellThreadFamilies: true,
      shellOlderSettled: true,
      wrappedHistory: true,
      htmlPreviewTheme: true,
      agentFeedback: true,
      cloudMintKeyManifests: true,
      telemetryTiers: true,
      wsAckWindow: MAX_SOCKET_ACK_WINDOW,
    },
  };

  // Publishing opt-in, relay links and uptime change at runtime (also from the `t3 connect` CLI),
  // so they are read per request. The descriptor is the clients' liveness probe: when file I/O
  // stalls, answer with the last values read and keep one shared read in flight instead of hanging.
  const scope = yield* Effect.scope;
  const readRuntimeFields = Effect.all({
    agentActivityPublishing: readAgentActivityPublishingActive(secrets),
    alwaysOn: readAlwaysOn(secrets),
  });
  type RuntimeFields = Effect.Success<typeof readRuntimeFields>;
  let lastRuntimeFields: RuntimeFields = { agentActivityPublishing: false, alwaysOn: undefined };
  let pendingRead: Deferred.Deferred<RuntimeFields> | undefined;
  const startRead = Effect.suspend(() => {
    if (pendingRead !== undefined) return Effect.succeed(pendingRead);
    const read = Deferred.makeUnsafe<RuntimeFields>();
    pendingRead = read;
    return readRuntimeFields.pipe(
      Effect.tap((fields) =>
        Effect.sync(() => {
          lastRuntimeFields = fields;
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          pendingRead = undefined;
        }),
      ),
      Deferred.into(read),
      Effect.forkIn(scope),
      Effect.as(read),
    );
  }).pipe(Effect.uninterruptible);
  const runtimeFields = startRead.pipe(
    Effect.flatMap((read) => Deferred.await(read).pipe(Effect.timeoutOption("1 second"))),
    Effect.map(Option.getOrElse(() => lastRuntimeFields)),
  );

  // A settings `environmentName` renames this environment live; empty uses the machine's name.
  // Settings are cached in memory, but a reload can wait on disk, so a stall keeps the last name.
  let lastEnvironmentName = "";
  const environmentName = serverSettings.getSettings.pipe(
    Effect.map((settings) => {
      lastEnvironmentName = settings.environmentName.trim();
      return lastEnvironmentName;
    }),
    Effect.timeoutOption("1 second"),
    Effect.map(Option.getOrElse(() => lastEnvironmentName)),
    Effect.orElseSucceed(() => lastEnvironmentName),
  );

  // The CLI writes outside the server process. Read after each registration to catch
  // changes made between the initial snapshot and subscription or during backoff.
  const publishingFiles = new Set(
    [PUBLISH_AGENT_ACTIVITY_SECRET, RELAY_URL_SECRET, RELAY_ENVIRONMENT_CREDENTIAL_SECRET].map(
      (name) => `${name}.bin`,
    ),
  );
  const watchPublishing = (directory: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const onReady = () => Deferred.doneUnsafe(ready, Exit.void);
        const changes = fileSystem.watch(directory, { onReady }).pipe(
          Stream.filter((event) => publishingFiles.has(path.basename(event.path))),
          Stream.as(undefined),
          Stream.ignoreCause({ log: true }),
          Stream.ensuring(Effect.sync(onReady)),
        );
        return Stream.merge(changes, Stream.fromEffect(Deferred.await(ready)));
      }),
    ).pipe(
      Stream.repeat(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")])),
    );
  // Replay the signal so each subscriber reads current state. During watch backoff
  // a new descriptor can already be newer than the last observed change.
  const publishingSignals = yield* (
    secrets.directory === undefined ? Stream.empty : watchPublishing(secrets.directory)
  ).pipe(Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }));
  const agentActivityPublishingChanges = publishingSignals.pipe(
    Stream.mapEffect(() => readAgentActivityPublishingActive(secrets)),
    Stream.changes,
  );

  return ServerEnvironment.of({
    agentActivityPublishingChanges,
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.gen(function* () {
      const [{ label: machineLabel, machine }, { agentActivityPublishing, alwaysOn }, name] =
        yield* Effect.all([Fiber.join(hostMetadataFiber), runtimeFields, environmentName], {
          concurrency: "unbounded",
        });
      return {
        ...baseDescriptor,
        label: name || machineLabel,
        platform: {
          os: platformOs(hostPlatform),
          arch: platformArch(hostArchitecture),
          ...(machine === null ? {} : { machine }),
        },
        ...(alwaysOn === undefined ? {} : { alwaysOn }),
        capabilities: { ...baseDescriptor.capabilities, agentActivityPublishing },
      };
    }),
  });
});

export const layerIdentity = Layer.effect(ServerEnvironmentIdentity, makeIdentity);

export const layer = Layer.effect(ServerEnvironment, make).pipe(
  Layer.provideMerge(layerIdentity),
  Layer.provide(ProcessRunner.layer),
);
