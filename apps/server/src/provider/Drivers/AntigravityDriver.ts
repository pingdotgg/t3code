import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  AntigravitySettings,
  ProviderDriverKind,
  ProviderSetupError,
  RuntimeMode,
  settingsSecretLiteral,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  NodeRuntimeUnavailableError,
  nodeRuntimeUnavailableMessage,
  resolveNodeExecutable,
  resolveSelfInvocation,
} from "@t3tools/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  isAntigravityTextGenerationAvailable,
  makeAntigravityTextGeneration,
} from "../../textGeneration/AntigravityTextGeneration.ts";
import {
  antigravityCredentialBinding,
  cleanAntigravityAccountData,
  hasPersistedAntigravityOauthBusinessSession,
  readAntigravityStoredAuthMethod,
} from "../antigravityAccountCleanup.ts";
import { makeAntigravityAuth, type AntigravityAuth } from "../AntigravityAuth.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import { brokenRuntimeError } from "../providerCompatibility.ts";
import {
  ANTIGRAVITY_HELPER_RESOURCE_MESSAGE,
  AntigravityHelperResourceError,
  antigravityAuthConfigIssue,
  antigravityAuthLabel,
  antigravityAuthUsesBrowser,
  buildAntigravityAcpSpawnInput,
  isAntigravitySignInRequiredError,
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
  type AntigravityAuthConfig,
} from "../antigravityAuthSupport.ts";
import {
  antigravityExpandsSkillsConfigHome,
  antigravityServesT3Code,
  antigravitySessionMode,
  legacyAntigravityFamily,
  makeAntigravityAcpRuntime,
  OPEN_MODEL_ACCESS_RELEASE,
  readAntigravityProfileMcpNames,
  type AntigravityAcpRuntimeInput,
} from "../acp/AntigravityAcpSupport.ts";
import { antigravityProbeModelSequence } from "../acp/AntigravityModelOptions.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "../acp/AntigravitySessionFiles.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeAntigravityAdapterV2,
  type AntigravityAdapterV2RuntimeInput,
} from "../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { ProviderDriverError } from "../Errors.ts";
import {
  AntigravityProbeIncompatibility,
  makeAntigravityProvider,
} from "../AntigravityProvider.ts";
import { queryAntigravitySubscriptionUsage } from "../antigravitySubscriptionUsage.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { discoverAntigravitySkills, resolveAntigravityUserHome } from "./AntigravitySkills.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const decodeSettings = Schema.decodeSync(AntigravitySettings);
const isNodeRuntimeUnavailableError = Schema.is(NodeRuntimeUnavailableError);
const isAntigravityHelperResourceError = Schema.is(AntigravityHelperResourceError);
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isAcpErrorDetails = Schema.is(Schema.Struct({ details: Schema.String }));
const RememberedRuntimeModes = Schema.fromJsonString(
  Schema.Struct({
    authMethod: Schema.String,
    modes: Schema.Array(RuntimeMode),
    accountId: Schema.optional(Schema.String),
  }),
);
const decodeRememberedRuntimeModes = Schema.decodeUnknownOption(RememberedRuntimeModes);
const encodeRememberedRuntimeModes = Schema.encodeSync(RememberedRuntimeModes);
const REFRESH_FAILED =
  "Could not refresh Antigravity models. The previous model list is unchanged.";
const PYTHON_SOCKS_REQUIRED = "python-socks is required to use a SOCKS proxy";

// Keep upstream diagnostics in cause; only recognized, fixed text reaches clients.
function refreshFailureDetail(cause: unknown) {
  return isAcpRequestError(cause) &&
    cause.operation === "receive-response" &&
    isAcpErrorDetails(cause.data) &&
    cause.data.details.includes(PYTHON_SOCKS_REQUIRED)
    ? `${REFRESH_FAILED} Antigravity reported: ${PYTHON_SOCKS_REQUIRED}`
    : REFRESH_FAILED;
}

export type AntigravityDriverEnv =
  | AntigravityInstallation.AntigravityInstallation
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

export const AntigravityDriver: ProviderDriver<AntigravitySettings, AntigravityDriverEnv> = {
  driverKind: DRIVER,
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("AntigravityDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = yield* ProviderHost.ProviderHost;
    const selfInvocation = yield* resolveSelfInvocation();
    const installation = yield* AntigravityInstallation.AntigravityInstallation;
    const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER);
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    const settings = { ...config, enabled } satisfies AntigravitySettings;
    const auth: AntigravityAuthConfig = {
      authMethod: settings.authMethod,
      // The instance registry has already read a referenced key from its secret provider.
      apiKey: settingsSecretLiteral(settings.apiKey),
      gcpProject: settings.gcpProject,
      gcpLocation: settings.gcpLocation,
    };
    const authConfigIssue = antigravityAuthConfigIssue(auth);
    const processEnvironment = yield* mergeProviderInstanceEnvironment(environment);
    const userHome = resolveAntigravityUserHome(
      yield* HostProcess.Platform,
      processEnvironment,
      yield* HostProcess.HomeDirectory,
    );
    const directories = yield* resolveAntigravityInstanceDirectories(
      host.paths.stateDir,
      instanceId,
    ).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not resolve the Antigravity profile directory.",
            cause,
          }),
      ),
    );
    const profileDirectory = directories.profile;
    const cleanProfile = (preserveCredentials: boolean) =>
      cleanAntigravityAccountData({ profileDirectory, preserveCredentials }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
    const storedAuthMethod = yield* readAntigravityStoredAuthMethod(profileDirectory).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (storedAuthMethod !== undefined && storedAuthMethod !== auth.authMethod) {
      yield* cleanProfile(false);
    }
    // Only a session reports whether agy offers Auto, so keep the last answer across restarts.
    const runtimeModesPath = path.join(profileDirectory, "t3-runtime-modes.json");
    const rememberedState = yield* fileSystem.readFileString(runtimeModesPath).pipe(
      Effect.map((contents) =>
        decodeRememberedRuntimeModes(contents).pipe(
          Option.filter((saved) => saved.authMethod === auth.authMethod),
          Option.getOrUndefined,
        ),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    for (const directory of [
      directories.runtimeTemp,
      path.join(profileDirectory, "antigravity-acp", "tmp"),
    ]) {
      const removeRetired = yield* retireAntigravityRuntimeTempDirs(directory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      yield* Effect.forkScoped(removeRetired);
    }
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const classifyModels = (draft: ServerProviderDraft) =>
      currentCatalog.pipe(
        Effect.map((catalog) => {
          const listed = draft.models.map((model) => model.slug);
          return stampIdentity(
            // The manifest default can be a runtime 1.3 ID; it marks the listed model it belongs to.
            ModelCatalog.applyModelCatalog(draft, catalog, {
              family: (slug) =>
                listed.includes(slug) ? slug : (legacyAntigravityFamily(listed, slug) ?? slug),
            }),
          );
        }),
      );

    const prepareSpawn = Effect.fn("AntigravityDriver.prepareSpawn")(function* (
      cwd: string,
      baseEnv: NodeJS.ProcessEnv,
      profileMcpLogFile?: string,
    ): Effect.fn.Return<
      {
        readonly executable: AntigravityInstallation.AntigravityExecutable;
        readonly spawn: AcpSessionRuntime.AcpSpawnInput;
        readonly profileMcpNames: ReadonlyArray<string>;
      },
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      // Thread variables affect the child environment, while health and startup select the same provider executable.
      const executable = yield* installation.acquire(settings.binaryPath, processEnvironment).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "resolve",
              detail: cause.detail,
              cause,
            }),
        ),
      );
      const profile = yield* prepareAntigravityProfile({
        profileDirectory,
        baseEnv: processEnvironment,
        auth,
        userHome,
        tempDirectory: directories.runtimeTemp,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          isNodeRuntimeUnavailableError(cause.cause)
            ? new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
                cause,
              })
            : isAntigravityHelperResourceError(cause.cause)
              ? new ProviderSetupError({
                  instanceId,
                  operation: "start",
                  detail: ANTIGRAVITY_HELPER_RESOURCE_MESSAGE,
                  cause,
                })
              : cause,
        ),
      );
      // Use one directory per process; shared cleanup could delete files another session still reads.
      // Remove after the child dies, best-effort on Windows where handles may outlive the kill;
      // the next driver start sweeps leftovers.
      const runtimeTempDirectory = yield* Effect.acquireRelease(
        fileSystem.makeTempDirectory({ directory: profile.tempDirectory, prefix: "run-" }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity runtime temp directory.",
                cause,
              }),
          ),
        ),
        (directory) =>
          fileSystem
            .remove(directory, { recursive: true, force: true })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("Could not remove an Antigravity runtime temp directory."),
              ),
            ),
      );
      // Read after the profile is prepared: on Windows that copies the user's current mcp_config.json.
      const profileMcpNames = yield* readAntigravityProfileMcpNames(profileDirectory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      const logFile =
        profileMcpLogFile === undefined
          ? undefined
          : yield* fileSystem
              .makeDirectory(path.dirname(profileMcpLogFile), { recursive: true })
              .pipe(
                Effect.as(profileMcpLogFile),
                Effect.orElseSucceed(() => undefined),
              );
      return {
        executable,
        profileMcpNames,
        spawn: buildAntigravityAcpSpawnInput({
          installation: executable,
          profile,
          cwd,
          baseEnv,
          auth,
          runtimeTempDirectory,
          logFile,
        }),
      };
    });

    const runtimeIncompatibility = Effect.fn("AntigravityDriver.runtimeIncompatibility")(function* (
      executable: AntigravityInstallation.AntigravityExecutable,
      version: string | null | undefined,
    ) {
      if (!version) return;
      const advisory = yield* installation.compatibility(version);
      const action =
        executable.source === "managed"
          ? "Update it in Antigravity setup"
          : `Update the Antigravity executable at ${executable.executablePath}`;
      const refused = brokenRuntimeError({
        instanceId,
        name: "Antigravity",
        version,
        advisory,
        action,
      });
      if (refused) return refused;
      if (!antigravityServesT3Code(version)) {
        return new ProviderSetupError({
          instanceId,
          operation: "runtime",
          detail: `Antigravity ${version} only serves allowlisted editors, not AgentVela. ${action} to ${OPEN_MODEL_ACCESS_RELEASE.join(".")} or newer, then retry.`,
        });
      }
    });

    const externalExecutableIdentity = Effect.fn("AntigravityDriver.externalExecutableIdentity")(
      function* (executablePath: string) {
        const target = yield* fileSystem.realPath(executablePath);
        const info = yield* fileSystem.stat(target);
        return {
          executablePath,
          target,
          device: info.dev,
          inode: info.ino.valueOrUndefined,
          size: info.size,
          modifiedAt: info.mtime.valueOrUndefined?.getTime(),
        };
      },
      Effect.orElseSucceed(() => undefined),
    );
    let nextExternalAttempt = 0;
    let completedExternalAttempt = 0;
    type ExternalExecutableIdentity = NonNullable<
      Effect.Success<ReturnType<typeof externalExecutableIdentity>>
    >;
    let rejectedExternalRuntime:
      | { readonly identity: ExternalExecutableIdentity; readonly version: string }
      | undefined;

    const makeRuntime = Effect.fn("AntigravityDriver.makeRuntime")(function* (
      input: AntigravityAdapterV2RuntimeInput,
    ): Effect.fn.Return<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      // `buildAntigravityAcpSpawnInput` sets `extendEnv: false`, so thread variables only reach the
      // agent's shell through `baseEnv`.
      const { processEnvironment: threadEnvironment, profileMcpLogFile, ...runtimeInput } = input;
      const { executable, spawn, profileMcpNames } = yield* prepareSpawn(
        runtimeInput.cwd,
        threadEnvironment === undefined
          ? processEnvironment
          : { ...processEnvironment, ...threadEnvironment },
        profileMcpLogFile,
      );
      const runtime = yield* makeAntigravityAcpRuntime({
        ...runtimeInput,
        authMethod: auth.authMethod,
        childProcessSpawner: spawner,
        spawn,
        profileMcpNames,
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
      const startCompatible = Effect.fn("AntigravityDriver.startCompatible")(function* () {
        // A launcher can select a different runtime based on the thread's environment.
        const observeVersion = executable.version === null && threadEnvironment === undefined;
        const attempt = observeVersion ? ++nextExternalAttempt : 0;
        const identity = observeVersion
          ? yield* externalExecutableIdentity(executable.executablePath)
          : undefined;
        const version = (yield* runtime.initialize()).agentInfo?.version;
        const refused = yield* runtimeIncompatibility(executable, version);
        // An unversioned or late handshake cannot supersede a known version.
        if (version && identity && attempt > completedExternalAttempt) {
          completedExternalAttempt = attempt;
          rejectedExternalRuntime = refused ? { identity, version } : undefined;
        }
        if (refused) {
          return yield* new AcpErrors.AcpTransportError({ detail: refused.detail, cause: refused });
        }
        return yield* runtime.start();
      });
      return {
        ...runtime,
        setMode: (modeId: string) =>
          runtime.getModeState.pipe(
            Effect.flatMap((modeState) =>
              runtime.setMode(antigravitySessionMode(modeId, modeState)),
            ),
          ),
        start: () =>
          startCompatible().pipe(
            Effect.tapError((cause): Effect.Effect<void> =>
              runtimeInput.onAuthorizationUrl === undefined &&
              isAntigravitySignInRequiredError(cause)
                ? provider.onAuthRequired
                : Effect.void,
            ),
          ),
      };
    });

    const makeDisposableRuntime = Effect.fn("AntigravityDriver.makeDisposableRuntime")(function* (
      input: Pick<AntigravityAcpRuntimeInput, "onAuthorizationUrl">,
    ) {
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-antigravity-setup-" })
        .pipe(
          Effect.mapError(
            () =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
              }),
          ),
        );
      let sessionId: string | undefined;
      yield* Effect.addFinalizer(() =>
        removeAntigravitySessionFiles({
          profileDirectory,
          sessionId,
          cwd,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      );
      const runtime = yield* makeRuntime({
        cwd,
        mcpServers: [],
        ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
      });
      return {
        ...runtime,
        start: () =>
          runtime.start().pipe(
            Effect.tap((started) =>
              Effect.sync(() => {
                sessionId = started.sessionId;
              }),
            ),
          ),
      };
    });

    // The agy CLI ignores T3's browser helper during ACP `authenticate`, so Google sign-in runs its
    // remote-friendly `--login`, which stores the sign-in where the ACP process reads it.
    const codeLogin = Effect.fn("AntigravityDriver.codeLogin")(function* (input: {
      readonly onAuthorizationUrl: (url: string) => Effect.Effect<void, AcpErrors.AcpError>;
    }) {
      if (auth.authMethod !== "oauth-personal") return undefined;
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-antigravity-login-" })
        .pipe(
          Effect.mapError(
            () =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
              }),
          ),
        );
      const { spawn } = yield* prepareSpawn(cwd, processEnvironment);
      const failed = (detail: string, cause?: unknown) =>
        new ProviderSetupError({ instanceId, operation: "start", detail, cause });
      // Without a display it prints the link only, instead of opening a browser on this machine.
      const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...env } = spawn.env ?? {};
      const child = yield* spawner
        .spawn(
          ChildProcess.make(spawn.command, [...spawn.args, "--login"], {
            cwd,
            env,
            extendEnv: false,
            shell: false,
          }),
        )
        .pipe(Effect.mapError((cause) => failed("Could not start Antigravity sign-in.", cause)));
      const code = yield* Deferred.make<string>();
      yield* Stream.fromEffect(Deferred.await(code)).pipe(
        Stream.map((response) => `${response}\n`),
        Stream.encodeText,
        Stream.run(child.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );
      const output = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => line.trim()),
        Stream.runForEach((line) =>
          line.startsWith("https://accounts.google.com/")
            ? input.onAuthorizationUrl(line)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
      return {
        submit: (response: string) => Deferred.succeed(code, response).pipe(Effect.asVoid),
        completed: Effect.gen(function* () {
          // Stdout closes when the process exits, or this fails first on an unusable link.
          yield* Fiber.join(output).pipe(
            Effect.mapError((cause) =>
              failed("Antigravity returned an invalid Google sign-in link.", cause),
            ),
          );
          const exitCode = yield* child.exitCode.pipe(
            Effect.mapError((cause) => failed("Antigravity sign-in stopped unexpectedly.", cause)),
          );
          if (Number(exitCode) !== 0) {
            return yield* failed(
              "Antigravity could not finish Google sign-in. Start sign-in again.",
            );
          }
        }),
      };
    });

    const publishCatalog = Effect.fn("AntigravityDriver.publishCatalog")(function* (
      started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
      runtime: Pick<
        AcpSessionRuntime.AcpSessionRuntime["Service"],
        "getEvents" | "drainEvents" | "setModel"
      >,
    ) {
      yield* provider.onSessionStarted(started);
      yield* authFlow.onSignedInElsewhere;
      yield* Stream.runForEach(runtime.getEvents(), (event) => {
        if (event._tag === "EventStreamBarrier") {
          return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
        }
        if (event._tag === "ConfigOptionsUpdated") {
          return provider.onConfigOptionsUpdated(event.configOptions, { fromCatalogProbe: true });
        }
        return event._tag === "AvailableCommandsUpdated"
          ? provider.onAvailableCommands(event.availableCommands)
          : Effect.void;
      }).pipe(Effect.forkScoped);
      // Per-model config options differ per model and are reported only for the selected one.
      for (const value of antigravityProbeModelSequence(started.sessionSetupResult.configOptions)) {
        yield* runtime.setModel(value).pipe(Effect.ignore);
      }
      yield* runtime.drainEvents;
    }, Effect.scoped);

    const credentialBinding = antigravityCredentialBinding(auth.authMethod, profileDirectory);
    const authFlow: AntigravityAuth = yield* makeAntigravityAuth({
      instanceId,
      makeRuntime: makeDisposableRuntime,
      onAuthenticated: publishCatalog,
      onSignedOut: Effect.suspend(() =>
        cleanProfile(false).pipe(Effect.andThen(provider.onSignedOut)),
      ),
      onCredentialsReplaced: Effect.suspend(() =>
        cleanProfile(true).pipe(Effect.andThen(provider.onSignedOut)),
      ),
      ...(auth.authMethod === "oauth-business"
        ? {
            logoutBeforeSignIn: Effect.suspend(() =>
              provider.snapshot.getSnapshot.pipe(
                Effect.flatMap((snapshot) =>
                  snapshot.auth.status === "authenticated"
                    ? Effect.succeed(true)
                    : hasPersistedAntigravityOauthBusinessSession(profileDirectory).pipe(
                        Effect.provideService(FileSystem.FileSystem, fileSystem),
                        Effect.provideService(Path.Path, path),
                      ),
                ),
              ),
            ),
          }
        : {}),
      ...(credentialBinding ? { credentialBinding } : {}),
      usesBrowser: antigravityAuthUsesBrowser(auth.authMethod),
      codeLogin,
    });

    // The probe must not spawn. The agent is a PyInstaller one-file bundle
    // that unpacks about 1 GB per launch, and the health check runs every
    // minute.
    let activeObservation:
      | { readonly executable: AntigravityInstallation.AntigravityExecutable }
      | undefined;

    const probe = Effect.gen(function* () {
      yield* modelCatalog.refreshInBackground;
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      activeObservation = undefined;
      const executable = yield* installation.resolve(settings.binaryPath, processEnvironment).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "resolve",
              detail: cause.detail,
              cause,
            }),
        ),
      );
      activeObservation = { executable };
      const previousRejection = rejectedExternalRuntime;
      const identity =
        executable.version === null && previousRejection
          ? yield* externalExecutableIdentity(executable.executablePath)
          : undefined;
      const rememberedVersion =
        rejectedExternalRuntime && Equal.equals(rejectedExternalRuntime.identity, identity)
          ? rejectedExternalRuntime.version
          : undefined;
      const invalidatedVersion =
        previousRejection &&
        previousRejection === rejectedExternalRuntime &&
        identity &&
        rememberedVersion === undefined
          ? previousRejection.version
          : undefined;
      if (invalidatedVersion !== undefined || executable.version !== null) {
        rejectedExternalRuntime = undefined;
      }
      const version = executable.version ?? rememberedVersion;
      if (version) {
        const refused = yield* runtimeIncompatibility(executable, version);
        if (refused) {
          return yield* new AntigravityProbeIncompatibility({ version, detail: refused.detail });
        }
      }
      // Every session's profile needs Node.js for its browser helper; see prepareAntigravityProfile.
      yield* resolveNodeExecutable("Antigravity sign-in", processEnvironment).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "start",
              detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
              cause,
            }),
        ),
      );
      return {
        protocolVersion: 1,
        ...(invalidatedVersion === undefined ? {} : { invalidatedVersion }),
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        agentInfo: {
          name: "antigravity-acp",
          title: "Google Antigravity",
          version: version ?? "unknown",
        },
      };
    });

    const provider = yield* makeAntigravityProvider(settings, {
      environment: processEnvironment,
      stampIdentity: classifyModels,
      probe,
      auth: { type: auth.authMethod, label: antigravityAuthLabel(auth.authMethod) },
      ...(rememberedState ? { rememberedRuntimeModes: rememberedState.modes } : {}),
      ...(rememberedState?.accountId ? { initialAccountId: rememberedState.accountId } : {}),
      nextAccountId: random.uuidV4(),
      rememberRuntimeModes: (modes, accountId) =>
        (accountId === undefined
          ? fileSystem.remove(runtimeModesPath, { force: true })
          : writeFileStringAtomically({
              filePath: runtimeModesPath,
              contents: encodeRememberedRuntimeModes({
                authMethod: auth.authMethod,
                modes,
                accountId,
              }),
            })
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.catch(() => Effect.logWarning("Could not save Antigravity permission modes.")),
        ),
      supportsTextGeneration: isAntigravityTextGenerationAvailable(profileDirectory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => false),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not prepare the Antigravity provider status.",
            cause,
          }),
      ),
    );
    // The alias requests the model the picker shows as the default. The manifest default covers a
    // snapshot that has no default yet.
    const defaultModel = Effect.all([provider.snapshot.getSnapshot, currentCatalog]).pipe(
      Effect.map(
        ([snapshot, catalog]) =>
          snapshot.models.find((model) => model.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL))
            ?.slug ?? catalog?.defaultChatModel,
      ),
    );
    const orchestrationAdapter = yield* makeAntigravityAdapterV2({
      instanceId,
      selfInvocation,
      makeRuntime,
      withProcess: authFlow.withProcess,
      defaultModel,
      models: Effect.map(provider.snapshot.getSnapshot, (snapshot) => snapshot.models),
      supportsNativeGoals: provider.snapshot.getSnapshot.pipe(
        Effect.map(
          (snapshot) => snapshot.slashCommands?.some((command) => command.name === "goal") === true,
        ),
      ),
      profileDirectory,
      onSessionStarted: (started, cwd, session) =>
        provider
          .onSessionStarted(started, cwd, session)
          .pipe(Effect.andThen(authFlow.onSignedInElsewhere)),
      onSessionEvent: (event, cwd) => {
        if (event._tag === "ConfigOptionsUpdated") {
          return provider.onConfigOptionsUpdated(event.configOptions);
        }
        return event._tag === "AvailableCommandsUpdated"
          ? provider.onAvailableCommands(event.availableCommands, cwd)
          : Effect.void;
      },
      continuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: loggers.native,
          provider: DRIVER,
          threadId,
        }),
    });
    const textGeneration = yield* makeAntigravityTextGeneration({
      profileDirectory,
      defaultModel,
      withProcess: authFlow.withProcess,
      makeRuntime: (cwd) =>
        makeRuntime({
          cwd,
          mcpServers: [],
        }),
    });

    const refreshModels = Effect.fn("AntigravityDriver.refreshModels")(
      function* () {
        const processScope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
        yield* authFlow
          .withProcess(
            Scope.close(processScope, Exit.void),
            Effect.gen(function* () {
              const runtime = yield* makeDisposableRuntime({});
              const started = yield* runtime.start();
              yield* publishCatalog(started, runtime);
            }),
          )
          .pipe(Effect.provideService(Scope.Scope, processScope));
      },
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "90 seconds",
        orElse: () =>
          Effect.fail(
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Antigravity model refresh timed out. Try again or check Google sign-in.",
            }),
          ),
      }),
      Effect.tapError((cause) =>
        isAntigravitySignInRequiredError(cause)
          ? provider.onAuthRequired
          : // The health check reports setup failures too, so re-run it to put this one on the card.
            cause._tag === "ProviderSetupError"
            ? provider.snapshot.refresh
            : Effect.void,
      ),
      Effect.mapError((cause) =>
        cause._tag === "ProviderDriverError"
          ? cause
          : new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: isAntigravitySignInRequiredError(cause)
                ? "Sign in to Antigravity in provider settings before refreshing models."
                : cause._tag === "ProviderSetupError" &&
                    (cause.operation === "configure" ||
                      cause.operation === "resolve" ||
                      cause.operation === "start")
                  ? cause.detail
                  : cause._tag === "AcpTransportError" &&
                      isProviderSetupError(cause.cause) &&
                      cause.cause.operation === "runtime"
                    ? cause.cause.detail
                    : refreshFailureDetail(cause),
              cause,
            }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: provider.snapshot,
      snapshotForCwd: (cwd) =>
        !enabled
          ? provider.snapshot.getSnapshot
          : discoverAntigravitySkills({
              cwd,
              userHome,
              profileDirectory,
              // Only the version the last health check read from this executable counts: the
              // cached status may describe a binary that has since been replaced.
              expandsHome: antigravityExpandsSkillsConfigHome(
                activeObservation?.executable.version,
              ),
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.flatMap((skills) => provider.snapshotForCwd(cwd, skills)),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER,
                    instanceId,
                    detail: "Could not read Antigravity workspace skills.",
                    cause,
                  }),
              ),
            ),
      orchestrationAdapter,
      textGeneration,
      auth: authFlow.controller,
      refreshModels,
      querySubscriptionUsage: queryAntigravitySubscriptionUsage({
        settings,
        auth,
        profileDirectory,
        runtimeTempDirectory: directories.runtimeTemp,
        processEnvironment,
        userHome,
        installation,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    } satisfies ProviderInstance;
  }),
};
