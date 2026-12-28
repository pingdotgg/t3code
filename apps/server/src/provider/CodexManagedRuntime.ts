import { resolveManagedCodexHomeLayout } from "./CodexManagedHome.ts";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { CodexSettings } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as ServerConfig from "../config.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as CodexInstallation from "./CodexInstallation.ts";
import { makeCodexChatGptAuth } from "./CodexChatGptAuth.ts";
import { fetchChatGptCatalog, stripAudioFromModelCatalog } from "./CodexChatGptModels.ts";
import { COMMAND_TIMEOUT_MS, TOKEN_REFRESH_INTERVAL_MS } from "./CodexManagedTokenProtocol.ts";
import { materializeCodexShadowHome, withCodexSqliteHome } from "./Drivers/CodexHomeLayout.ts";

export interface CodexEffectiveRuntime {
  readonly config: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly revision: string;
}
const decodeSettings = Schema.decodeSync(CodexSettings);
const encodeCatalogJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCatalogJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const MODEL_CATALOG_MAX_AGE_MS = 5 * 60_000;
const MODEL_CATALOG_CHECK_TIMEOUT_MS = 10_000;
const modelCatalogOverride = (catalogPath: string) =>
  `model_catalog_json=${JSON.stringify(catalogPath)}`;
const managedCodexLaunchArgs = (
  command: string,
  args: ReadonlyArray<string>,
  modelCatalogJsonPath?: string,
) =>
  [
    'model_provider="openai_token_sharing"',
    // Codex persists this provider ID in rollouts and needs it unchanged to resume.
    `model_providers.openai_token_sharing={name="OpenAI Token Sharing",base_url="https://api.openai.com/v1",model_catalog_url="https://api.openai.com/v1/models",wire_api="responses",requires_openai_auth=false,supports_websockets=false,auth={command=${JSON.stringify(command)},args=${JSON.stringify(args)},timeout_ms=${COMMAND_TIMEOUT_MS},refresh_interval_ms=${TOKEN_REFRESH_INTERVAL_MS}}}`,
    // ChatGPT subscription sharing rejects input_audio; supplying a static catalog with
    // "audio" stripped overrides config.toml and strips audio inputs at prompt-build time.
    ...(modelCatalogJsonPath ? [modelCatalogOverride(modelCatalogJsonPath)] : []),
    "features.api_key_model_discovery=true",
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
    // Catalog models declaring multi_agent_version still get agent tools without this.
    "agents.enabled=false",
  ]
    .map((value) => `-c ${JSON.stringify(value)}`)
    .join(" ");

export const makeCodexManagedRuntime = Effect.fn("makeCodexManagedRuntime")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly config: CodexSettings;
}) {
  const installation = yield* CodexInstallation.CodexInstallation;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const catalogGate = yield* Semaphore.make(1);
  const broker = yield* CodexManagedTokenBroker.CodexManagedTokenBroker;
  const environmentIdentity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environmentIdentity.getEnvironmentId;
  const invocation = yield* resolveSelfInvocation();
  const auth = yield* makeCodexChatGptAuth({
    instanceId: options.instanceId,
    defaultReturnUrl: new URL(
      "/welcome",
      config.devUrl ?? resolveLocalOrigin(config.host, config.port),
    ).toString(),
  });
  const homeLayout = yield* resolveManagedCodexHomeLayout(
    config.stateDir,
    options.instanceId,
    options.config,
  );
  const homePath = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
  const runCodex = Effect.fn("CodexManagedRuntime.runCodex")(
    function* (
      executablePath: string,
      environment: NodeJS.ProcessEnv,
      args: ReadonlyArray<string>,
    ) {
      const resolved = yield* resolveSpawnCommand(executablePath, args, { env: environment });
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          env: environment,
          extendEnv: false,
          shell: resolved.shell,
          stdin: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      const [stdout, , exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.runDrain),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return Number(exitCode) === 0 ? Option.some(stdout) : Option.none<string>();
    },
    Effect.scoped,
    (effect) =>
      effect.pipe(
        Effect.timeoutOption(MODEL_CATALOG_CHECK_TIMEOUT_MS),
        Effect.map(Option.flatten),
        Effect.orElseSucceed(() => Option.none<string>()),
      ),
  );
  const prepareModelCatalog = Effect.fn("CodexManagedRuntime.prepareModelCatalog")(
    function* (
      accessToken: string,
      executable: CodexInstallation.CodexExecutable,
      environment: NodeJS.ProcessEnv,
      profileKey: string,
    ) {
      const clientVersion = executable.version;
      const catalogPath = path.resolve(
        config.stateDir,
        "providers",
        "codex",
        options.instanceId,
        `model-catalog-${profileKey}-${clientVersion.replace(/[^\w.-]/g, "_")}.json`,
      );
      const checkedAt = yield* fs.stat(catalogPath).pipe(
        Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
        Effect.orElseSucceed(() => undefined),
      );
      const now = yield* Clock.currentTimeMillis;
      if (
        checkedAt !== undefined &&
        now >= checkedAt &&
        now - checkedAt < MODEL_CATALOG_MAX_AGE_MS
      ) {
        return catalogPath;
      }
      const promote = Effect.fnUntraced(function* (contents: string) {
        const directory = path.dirname(catalogPath);
        yield* fs.makeDirectory(directory, { recursive: true });
        const candidateDirectory = yield* Effect.acquireRelease(
          fs.makeTempDirectory({ directory, prefix: ".model-catalog-" }),
          (candidate) => fs.remove(candidate, { recursive: true }).pipe(Effect.ignore),
        );
        const candidatePath = path.join(candidateDirectory, "catalog.json");
        yield* fs.writeFileString(candidatePath, contents);
        // Codex refuses to start on a static catalog it cannot parse, so it loads each new one first.
        const loaded = yield* runCodex(executable.executablePath, environment, [
          "-c",
          modelCatalogOverride(candidatePath),
          "features",
          "list",
        ]);
        if (Option.isNone(loaded)) return false;
        yield* writeFileStringAtomically({ filePath: catalogPath, contents });
        return true;
      }, Effect.scoped);
      // Never fail runtime resolution or log tokens/bodies on catalog fetch or write errors.
      const refreshed = yield* fetchChatGptCatalog(accessToken, { clientVersion }).pipe(
        Effect.map(stripAudioFromModelCatalog),
        Effect.flatMap((catalog) =>
          catalog === null
            ? Effect.succeed(false)
            : encodeCatalogJson(catalog).pipe(Effect.flatMap(promote)),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (refreshed) return catalogPath;
      // Without a catalog Codex fetches its own, which brings audio back. Keep the last one, or
      // start from the one built into this Codex.
      if (!(yield* fs.exists(catalogPath).pipe(Effect.orElseSucceed(() => false)))) {
        const bundled = yield* runCodex(executable.executablePath, environment, [
          "debug",
          "models",
          "--bundled",
        ]);
        return yield* Effect.fromOption(bundled).pipe(
          Effect.flatMap(decodeCatalogJson),
          Effect.map(stripAudioFromModelCatalog),
          Effect.flatMap(Effect.fromNullishOr),
          Effect.flatMap(encodeCatalogJson),
          Effect.flatMap((contents) =>
            writeFileStringAtomically({ filePath: catalogPath, contents }),
          ),
          Effect.as(catalogPath),
          Effect.orElseSucceed(() => undefined),
        );
      }
      const retriedAt = (yield* Clock.currentTimeMillis) / 1000;
      yield* fs.utimes(catalogPath, retriedAt, retriedAt).pipe(Effect.ignore);
      return catalogPath;
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        catalogGate.withPermit,
      ),
  );
  const resolve = Effect.gen(function* () {
    // Establish renewal availability before auth.access can consume a refresh token.
    const endpoint = yield* broker.endpoint.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "runtime",
            detail:
              "Could not prepare the private managed Codex token listener. Restart T3 and retry.",
            cause,
          }),
      ),
    );
    const executable = yield* installation.acquire().pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "install",
            detail: "Set up managed Codex before starting a session.",
            cause,
          }),
      ),
    );
    const credentials = yield* auth.access;
    const profileKey = yield* auth.profileKey(credentials);
    const authArgs = selfInvocationArgs(invocation, [
      "__managed-chatgpt-token",
      endpoint,
      options.instanceId,
      environmentId,
      profileKey,
    ]);
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "runtime",
            detail: cause.message,
          }),
      ),
    );
    yield* fs.makeDirectory(homePath, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "runtime",
            detail: "Could not prepare the managed Codex runtime.",
            cause,
          }),
      ),
    );
    // Ambient CLI overrides cannot redirect a T3-owned token to a different provider.
    const environment: NodeJS.ProcessEnv = {
      ...withCodexSqliteHome(homeLayout, options.environment),
      CODEX_HOME: homePath,
    };
    delete environment.ACCESS_TOKEN;
    delete environment.T3CODE_CODEX_LAUNCH_ARGS;
    delete environment.OPENAI_API_KEY;
    delete environment.OPENAI_BASE_URL;
    const modelCatalogJsonPath = yield* prepareModelCatalog(
      credentials.accessToken,
      executable,
      environment,
      profileKey,
    );
    return {
      config: decodeSettings({
        enabled: options.enabled,
        setupMode: "managed",
        binaryPath: executable.executablePath,
        homePath,
        launchArgs: managedCodexLaunchArgs(invocation.command, authArgs, modelCatalogJsonPath),
      }),
      environment,
      revision: profileKey,
    } satisfies CodexEffectiveRuntime;
  });
  return { auth, resolve, installation, homePath, homeLayout };
});
