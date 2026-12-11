import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  SLACK_DEFAULT_COMMAND,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
<<<<<<< HEAD
import { isCommandAvailable } from "@t3tools/shared/shell";
import * as Config from "effect/Config";
||||||| 163c174803
=======
import { MAX_SOCKET_ACK_WINDOW } from "@t3tools/shared/socketFrameParts";
>>>>>>> 48308f146c
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { resolveServerInstallation } from "../cli/invocation.ts";
import { readAlwaysOn } from "../cloud/alwaysOn.ts";
import { readAgentActivityPublishingActive } from "../cloud/config.ts";
import { resolveServerSelfUpdateCapability } from "../cloud/selfUpdate.ts";
import { resolveServiceLauncherMode } from "../cloud/serviceLauncherClient.ts";
import { claudeTerminalSessionsDefault as resolveClaudeTerminalSessionsDefault } from "../cliSessions/terminalSessionsDefault.ts";
import * as ServerConfig from "../config.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import * as ProcessRunner from "../processRunner.ts";
<<<<<<< HEAD
import { ServerSettingsService } from "../serverSettings.ts";
import { SlackFixtureState } from "../slack/SlackFixture.ts";
import { SLACK_FIXTURE_ENV } from "../slack/SlackLayer.ts";
||||||| 163c174803
=======
import * as ServerSettings from "../serverSettings.ts";
>>>>>>> 48308f146c
import { isSpeechPlatformSupported } from "../speech/platform.ts";
import { makeStaleWhileRevalidate } from "./staleWhileRevalidate.ts";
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
  }
>()("t3/environment/ServerEnvironment") {}

export class ServerEnvironmentIdentity extends Context.Service<
  ServerEnvironmentIdentity,
  {
    readonly getEnvironmentId: Effect.Effect<EnvironmentId>;
  }
>()("t3/environment/ServerEnvironment/ServerEnvironmentIdentity") {}

const decodeSlackFixture = Schema.decodeUnknownOption(SlackFixtureState);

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

  const environmentIdRaw = yield* Effect.gen(function* () {
    const persisted = yield* readPersistedEnvironmentId;
    if (persisted) {
      return persisted;
    }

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
    return winner;
  });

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

  const claudeTerminalSessionsDefault = yield* resolveClaudeTerminalSessionsDefault(
    serverConfig.baseDir,
  );
  const databaseMigration = databaseMigrationHead(serverConfig.dbPath);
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
      sessionKeyPairing: true,
      questionAttachments: true,
      fileAttachments: { maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES },
      pullRequests: true,
      pullRequestChecks: true,
      issues: true,
      linkedThreadRefreshes: true,
      issueLinkedThreads: true,
      issueTrackerAccounts: true,
      sideChats: true,
      vcsBranchStatus: true,
      inlineMessageContext: true,
      requiredWorktreeBootstrap: true,
      threadSettlement: true,
      threadAutoSettlement: true,
      storageCleanup: true,
      storageCleanupRun: true,
      databaseStorage: true,
      bootServiceControl: true,
      otlpEndpointCheck: true,
      secretSourceCheck: true,
      projectWorktreeCleanup: true,
      settledWorktreeCleanup: true,
      worktreesDirectory: true,
      ...(hostPlatform === "darwin" ? { fastWorktreeCheckout: true } : {}),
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
      claudeTerminalSessionsDefault,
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
      triage: true,
      oneTimeSchedules: true,
      freshContext: true,
      scheduledTaskThreadModes: true,
      npmReleaseLookup: true,
      voiceTranscription: isSpeechPlatformSupported(hostPlatform, hostArchitecture, hostLibc),
      cloudVoiceTranscription: true,
      ...(serverSelfUpdate === null ? {} : { serverSelfUpdate }),
      ...(serverInstallation === null ? {} : { serverInstallation }),
      ...(serverSelfUpdate === "boot-service" || desktopAppUpdate
        ? { serverSelfUpdateProgress: true }
        : {}),
      ...(serverSelfUpdate === "boot-service" ? { serverUpdateStaging: true } : {}),
      ...(desktopAppUpdate ? { desktopAppUpdate: true, desktopAppChannelSwitch: true } : {}),
      serverBrowser: true,
      peerLinks: true,
      threadGroups: true,
      mcpModeLimitHeader: true,
      linkFence: true,
      linkThreadStream: true,
      linkClientPairing: true,
      linkPairingForLink: true,
      threadImport: true,
      runScopedThreadWait: true,
      mcpApprovalCodes: true,
      peerLinkPairingCodes: true,
      mcpHostedApproval: true,
      shellThreadFamilies: true,
      shellOlderSettled: true,
      htmlPreviewTheme: true,
      agentFeedback: true,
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

  // Same gate the Slack layer applies, so a fixture-backed dev server reports a gateway.
  const slackFixtureActive =
    serverConfig.devUrl !== undefined &&
    (yield* Config.option(Config.String(SLACK_FIXTURE_ENV)).pipe(
      Effect.map((fixture) => Option.flatMap(fixture, decodeSlackFixture).pipe(Option.isSome)),
      Effect.orElseSucceed(() => false),
    ));
  // Settings are read from the requesting fiber: this layer is built before the settings service
  // exists in server.ts, so a build-time lookup would never see it.
  const slackGatewayAvailable = Effect.fn("ServerEnvironment.slackGateway")(function* () {
    if (slackFixtureActive) return true;
    const settings = yield* Effect.serviceOption(ServerSettingsService);
    const command = Option.isNone(settings)
      ? SLACK_DEFAULT_COMMAND
      : yield* settings.value.getSettings.pipe(
          Effect.map((current) => current.slack.command),
          Effect.catchTags({
            ServerSettingsError: (cause) =>
              Effect.logWarning("Failed to read the Slack command setting", { cause }).pipe(
                Effect.as(SLACK_DEFAULT_COMMAND),
              ),
          }),
        );
    return yield* isCommandAvailable(command);
  });
  const cachedSlackGateway = yield* makeStaleWhileRevalidate(
    slackGatewayAvailable().pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
    "1 minute",
  );
  const slackGateway = cachedSlackGateway.pipe(
    Effect.timeoutOption("1 second"),
    Effect.map(Option.getOrElse(() => false)),
  );

  return ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(environmentId),
<<<<<<< HEAD
    getDescriptor: Effect.all(
      { agentActivityPublishing, slackGateway },
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((dynamic) => ({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, ...dynamic },
      })),
    ),
||||||| 163c174803
    getDescriptor: agentActivityPublishing.pipe(
      Effect.map((agentActivityPublishing) => ({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, agentActivityPublishing },
      })),
    ),
=======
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
>>>>>>> 48308f146c
  });
});

export const layerIdentity = Layer.effect(ServerEnvironmentIdentity, makeIdentity);

export const layer = Layer.effect(ServerEnvironment, make).pipe(
  Layer.provideMerge(layerIdentity),
  Layer.provide(ProcessRunner.layer),
);
