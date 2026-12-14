// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest, and the download is hashed as it streams.
/**
 * Installs the pinned engine into `<baseDir>/tools/context-agent/<version>/` only after its
 * download matched the pinned sha256 and its executable reported the pinned version.
 */
import * as NodeCrypto from "node:crypto";

import { cliArchiveTarCommand } from "@t3tools/shared/cliRelease";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { CONTEXT_AGENT_COMMAND } from "./acpSupport.ts";
import {
  type EngineRelease,
  type EngineReleaseAsset,
  engineAssetUrl,
  engineReleaseAsset,
} from "./engineRelease.ts";
import { findContextAgentExecutable } from "./status.ts";

const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
const DOWNLOAD_TIMEOUT = "30 minutes";
const VERSION_TIMEOUT = "2 minutes";
const PROGRESS_INTERVAL_MS = 1000;
const STAGING_PREFIX = ".install-";

export class ContextAgentEngineInstallError extends Schema.TaggedError<ContextAgentEngineInstallError>()(
  "ContextAgentEngineInstallError",
  {
    detail: Schema.String,
    /** A failed download may pass on another try; a failed check of what arrived will not. */
    retryable: Schema.Boolean,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type EngineInstallState = Data.TaggedEnum<{
  Missing: {};
  Downloading: { readonly downloadedBytes: number; readonly totalBytes: number | null };
  Verifying: {};
  Installed: {};
  Failed: { readonly detail: string };
}>;
export const EngineInstallState = Data.taggedEnum<EngineInstallState>();

/** The pinned engine for this computer: the asset it comes from and where it is installed. */
export interface PinnedEngine {
  readonly release: EngineRelease;
  readonly platform: NodeJS.Platform;
  readonly asset: EngineReleaseAsset;
  readonly directory: string;
  readonly executable: string;
}

/** The pinned engine for `platform`-`arch`, or none when the release has no asset for it. */
export const pinnedEngine = (input: {
  readonly path: Path.Path;
  readonly baseDir: string;
  readonly release: EngineRelease;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}): Option.Option<PinnedEngine> =>
  Option.map(engineReleaseAsset(input.release, input.platform, input.arch), (asset) => {
    const directory = input.path.join(
      input.baseDir,
      "tools",
      CONTEXT_AGENT_COMMAND,
      input.release.version,
    );
    return {
      release: input.release,
      platform: input.platform,
      asset,
      directory,
      executable: input.path.join(directory, asset.executable),
    };
  });

/** Where the engine a provider runs comes from. */
export type EngineSource = Data.TaggedEnum<{
  /** The provider settings' command: found, or kept on a platform the release has no asset for. */
  Configured: { readonly command: string };
  /** The pinned release, downloaded into T3's tools folder. */
  Pinned: { readonly engine: PinnedEngine };
  /** No command set and no asset for the platform: `context-agent` on PATH. */
  OnPath: {};
}>;
export const EngineSource = Data.taggedEnum<EngineSource>();

/** The command the engine's app and bridge are spawned with. */
export const engineSourceCommand = EngineSource.$match({
  Configured: ({ command }) => command,
  Pinned: ({ engine }) => engine.executable,
  OnPath: () => CONTEXT_AGENT_COMMAND,
});

/**
 * The provider settings' command when it resolves in `environment`; otherwise the pinned release
 * (`pinned`, none on a platform the release has no asset for), as when no command is set.
 */
export const resolveEngineSource = Effect.fn("ContextAgentEngineInstall.resolveEngineSource")(
  function* (input: {
    readonly configuredCommand: Option.Option<string>;
    readonly pinned: Option.Option<PinnedEngine>;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const found = yield* Option.match(input.configuredCommand, {
      onNone: () => Effect.succeedNone,
      onSome: (command) => Effect.option(findContextAgentExecutable(command, input.environment)),
    });
    if (Option.isSome(found)) {
      return EngineSource.Configured({ command: Option.getOrThrow(input.configuredCommand) });
    }
    if (Option.isSome(input.pinned)) {
      if (Option.isSome(input.configuredCommand)) {
        yield* Effect.logWarning(
          "The configured context-agent command was not found; the downloaded engine runs instead",
          {
            command: input.configuredCommand.value,
            version: input.pinned.value.release.version,
          },
        );
      }
      return EngineSource.Pinned({ engine: input.pinned.value });
    }
    return Option.match(input.configuredCommand, {
      onNone: () => EngineSource.OnPath(),
      onSome: (command) => EngineSource.Configured({ command }),
    });
  },
);

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

/** What the provider's status says while the engine is not installed; none once it is. */
export const engineInstallNotice = (version: string, state: EngineInstallState) =>
  EngineInstallState.$match(state, {
    Missing: () =>
      Option.some({
        status: "warning" as const,
        message: `Context Agent is about to download the context-agent engine ${version}.`,
      }),
    Downloading: ({ downloadedBytes, totalBytes }) =>
      Option.some({
        status: "warning" as const,
        message:
          totalBytes === null
            ? `Downloading the context-agent engine ${version}: ${megabytes(downloadedBytes)}.`
            : `Downloading the context-agent engine ${version}: ${Math.floor((downloadedBytes / totalBytes) * 100)}% of ${megabytes(totalBytes)}.`,
      }),
    Verifying: () =>
      Option.some({
        status: "warning" as const,
        message: `Checking the downloaded context-agent engine ${version}.`,
      }),
    Installed: () => Option.none(),
    Failed: ({ detail }) =>
      Option.some({
        status: "error" as const,
        message: `Context Agent could not install the context-agent engine ${version}. ${detail} Restart Context Agent to try again, or set the engine's path in the provider settings.`,
      }),
  });

export const makeEngineInstall = Effect.fn("ContextAgentEngineInstall.make")(function* (input: {
  readonly engine: PinnedEngine;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { engine } = input;
  const tools = path.dirname(engine.directory);
  const onDisk = fileSystem.exists(engine.executable).pipe(
    Effect.orElseSucceed(() => false),
    Effect.map((exists) =>
      exists ? EngineInstallState.Installed() : EngineInstallState.Missing(),
    ),
  );
  const state = yield* SubscriptionRef.make<EngineInstallState>(yield* onDisk);
  const gate = yield* Semaphore.make(1);
  const failure = (detail: string, retryable: boolean, cause?: unknown) =>
    new ContextAgentEngineInstallError({
      detail,
      retryable,
      ...(cause === undefined ? {} : { cause }),
    });

  /** Streams the asset into `archive` and answers its sha256. */
  const download = Effect.fn("ContextAgentEngineInstall.download")(
    function* (archive: string) {
      const hash = NodeCrypto.createHash("sha256");
      const response = yield* http
        .execute(HttpClientRequest.get(engineAssetUrl(engine.release, engine.asset)))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const length = Number.parseInt(response.headers["content-length"] ?? "", 10);
      const totalBytes = Number.isSafeInteger(length) && length > 0 ? length : null;
      let downloadedBytes = 0;
      let reportedAt = 0;
      yield* SubscriptionRef.set(
        state,
        EngineInstallState.Downloading({ downloadedBytes, totalBytes }),
      );
      yield* response.stream.pipe(
        Stream.tap((chunk) =>
          Effect.gen(function* () {
            downloadedBytes += chunk.byteLength;
            if (downloadedBytes > MAX_DOWNLOAD_BYTES) {
              return yield* failure("The download was larger than any engine release.", false);
            }
            hash.update(chunk);
            const now = yield* Clock.currentTimeMillis;
            if (now - reportedAt >= PROGRESS_INTERVAL_MS) {
              reportedAt = now;
              yield* SubscriptionRef.set(
                state,
                EngineInstallState.Downloading({ downloadedBytes, totalBytes }),
              );
            }
          }),
        ),
        Stream.run(fileSystem.sink(archive, { flag: "wx", mode: 0o600 })),
      );
      return hash.digest("hex");
    },
    Effect.timeout(DOWNLOAD_TIMEOUT),
    Effect.mapError((cause) =>
      HttpClientError.isHttpClientError(cause) || Cause.isTimeoutError(cause)
        ? failure(
            "The download from GitHub failed. Check the network connection and any proxy settings.",
            true,
            cause,
          )
        : cause,
    ),
  );

  /** Writes the archive's executable, and nothing else from it, to `executable`. */
  const extract = Effect.fn("ContextAgentEngineInstall.extract")(function* (
    archive: string,
    executable: string,
  ) {
    const tar = cliArchiveTarCommand(engine.platform, input.environment);
    const entries = (yield* spawner.string(ChildProcess.make(tar, ["-tf", archive])))
      .split(/\r?\n/u)
      .map((entry) => entry.trim());
    if (!entries.includes(engine.asset.executable)) {
      return yield* failure(`The release archive has no ${engine.asset.executable}.`, false);
    }
    const child = yield* spawner.spawn(
      ChildProcess.make(tar, ["-xOf", archive, engine.asset.executable], {
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    yield* child.stdout.pipe(Stream.run(fileSystem.sink(executable, { flag: "wx", mode: 0o700 })));
    if ((yield* child.exitCode) !== 0) {
      return yield* failure("The release archive could not be extracted.", false);
    }
    if (engine.platform !== "win32") yield* fileSystem.chmod(executable, 0o755);
  }, Effect.scoped);

  const checkVersion = Effect.fn("ContextAgentEngineInstall.checkVersion")(function* (
    executable: string,
  ) {
    const output = yield* spawner
      .string(
        ChildProcess.make(executable, ["--version"], {
          env: input.environment,
          extendEnv: false,
        }),
      )
      .pipe(Effect.timeout(VERSION_TIMEOUT));
    const reported = /^context-agent (\S+)/u.exec(output.trim())?.[1];
    if (reported !== engine.release.version) {
      return yield* failure(
        `The downloaded engine reports version ${reported ?? "(none)"}, not ${engine.release.version}.`,
        false,
      );
    }
  });

  const install = Effect.fn("ContextAgentEngineInstall.install")(function* () {
    yield* fileSystem.makeDirectory(tools, { recursive: true });
    const staging = yield* fileSystem.makeTempDirectoryScoped({
      directory: tools,
      prefix: STAGING_PREFIX,
    });
    const archive = path.join(staging, engine.asset.name);
    if ((yield* download(archive)) !== engine.asset.sha256) {
      return yield* failure("The download did not match the pinned checksum.", false);
    }
    yield* SubscriptionRef.set(state, EngineInstallState.Verifying());
    const versionDirectory = path.join(staging, engine.release.version);
    yield* fileSystem.makeDirectory(versionDirectory);
    const executable = path.join(versionDirectory, engine.asset.executable);
    yield* extract(archive, executable);
    yield* fileSystem.remove(archive);
    yield* checkVersion(executable);
    yield* fileSystem.rename(versionDirectory, engine.directory);
  }, Effect.scoped);

  // An engine in use by a running app stays readable after its folder goes, except on Windows,
  // where the removal fails and is tried again after the next install.
  const removeOtherVersions = fileSystem.readDirectory(tools).pipe(
    Effect.flatMap((names) =>
      Effect.forEach(
        names.filter((name) => name !== engine.release.version && !name.startsWith(STAGING_PREFIX)),
        (name) =>
          fileSystem.remove(path.join(tools, name), { recursive: true }).pipe(Effect.ignore),
        { discard: true },
      ),
    ),
    Effect.ignore,
  );

  /** The pinned engine's executable, downloaded first when it is not installed. */
  const ensure = gate.withPermit(
    Effect.gen(function* () {
      if (EngineInstallState.$is("Missing")(yield* onDisk)) {
        yield* install();
        yield* removeOtherVersions;
        yield* Effect.logInfo("Context Agent installed the context-agent engine", {
          version: engine.release.version,
          executable: engine.executable,
        });
      }
      yield* SubscriptionRef.set(state, EngineInstallState.Installed());
      return engine.executable;
    }).pipe(
      Effect.mapError((cause) =>
        Predicate.isTagged(cause, "ContextAgentEngineInstallError")
          ? cause
          : failure("Its files could not be written or run.", false, cause),
      ),
      Effect.tapError((error) =>
        SubscriptionRef.set(state, EngineInstallState.Failed({ detail: error.detail })),
      ),
    ),
  );

  const awaitInstalled = SubscriptionRef.changes(state).pipe(
    Stream.filterMap(
      EngineInstallState.$match({
        Missing: () => Result.failVoid,
        Downloading: () => Result.failVoid,
        Verifying: () => Result.failVoid,
        Installed: () => Result.succeed(Effect.succeed(engine.executable)),
        Failed: ({ detail }) => Result.succeed(Effect.fail(failure(detail, false))),
      }),
    ),
    Stream.runHead,
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(
            failure(
              `Context Agent stopped waiting for the context-agent engine ${engine.release.version}.`,
              false,
            ),
          ),
        onSome: (result) => result,
      }),
    ),
  );

  return {
    engine,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    ensure,
    awaitInstalled,
  };
});

export type EngineInstall = Effect.Success<ReturnType<typeof makeEngineInstall>>;
