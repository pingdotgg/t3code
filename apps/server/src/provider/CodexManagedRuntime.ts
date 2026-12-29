import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { CodexSettings } from "@t3tools/contracts/settings";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../config.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as CodexInstallation from "./CodexInstallation.ts";
import { makeCodexChatGptAuth } from "./CodexChatGptAuth.ts";
import { COMMAND_TIMEOUT_MS, TOKEN_REFRESH_INTERVAL_MS } from "./CodexManagedTokenProtocol.ts";
import { codexExecLaunchArgs } from "./codexLaunchArgs.ts";
import {
  codexHomeLaunchArgs,
  materializeCodexShadowHome,
  resolveCodexInstanceHome,
  withCodexSqliteHome,
} from "./Drivers/CodexHomeLayout.ts";

export interface CodexEffectiveRuntime {
  readonly config: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly revision: string;
}
const decodeSettings = Schema.decodeSync(CodexSettings);
const managedCodexLaunchArgs = (
  command: string,
  args: ReadonlyArray<string>,
  catalogPath?: string,
) =>
  [
    'model_provider="openai_token_sharing"',
    // Codex persists this provider ID in rollouts and needs it unchanged to resume.
    `model_providers.openai_token_sharing={name="OpenAI Token Sharing",base_url="https://api.openai.com/v1",model_catalog_url="https://api.openai.com/v1/models",wire_api="responses",requires_openai_auth=false,supports_websockets=false,auth={command=${JSON.stringify(command)},args=${JSON.stringify(args)},timeout_ms=${COMMAND_TIMEOUT_MS},refresh_interval_ms=${TOKEN_REFRESH_INTERVAL_MS}}}`,
    "features.api_key_model_discovery=true",
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
    // Catalog models declaring multi_agent_version still get agent tools without this.
    "agents.enabled=false",
    ...(catalogPath ? [`model_catalog_json=${JSON.stringify(catalogPath)}`] : []),
  ]
    .map((value) => `-c ${JSON.stringify(value)}`)
    .join(" ");

const ModelCatalog = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.NonEmptyArray(
      Schema.StructWithRest(Schema.Struct({ input_modalities: Schema.Array(Schema.String) }), [
        Schema.Record(Schema.String, Schema.Unknown),
      ]),
    ),
  }),
);
const decodeModelCatalog = Schema.decodeEffect(ModelCatalog);
const encodeModelCatalog = Schema.encodeEffect(ModelCatalog);

/**
 * ChatGPT sharing rejects every request whose history holds audio, and Codex tools can add some.
 * Codex swaps audio for a text note when its catalog says the model cannot hear.
 */
const writeCatalogWithoutAudio = Effect.fn("CodexManagedRuntime.writeCatalogWithoutAudio")(
  function* (binaryPath: string, launchArgs: string, env: NodeJS.ProcessEnv, catalogPath: string) {
    const readCatalog = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
      const spawn = yield* resolveSpawnCommand(binaryPath, args, { env });
      const { stdout } = yield* spawnAndCollect(
        binaryPath,
        ChildProcess.make(spawn.command, spawn.args, {
          env,
          extendEnv: false,
          shell: spawn.shell,
          stdin: "ignore",
        }),
      );
      return yield* decodeModelCatalog(stdout);
    }, Effect.timeout("10 seconds"));
    const { models } = yield* readCatalog([
      ...codexExecLaunchArgs(launchArgs),
      "debug",
      "models",
    ]).pipe(
      // Codex prints an empty catalog when it cannot fetch one.
      Effect.catch(() => readCatalog(["debug", "models", "--bundled"])),
    );
    const contents = yield* encodeModelCatalog({
      models: Arr.map(models, (model) => ({
        ...model,
        input_modalities: model.input_modalities.filter((modality) => modality !== "audio"),
      })),
    });
    yield* writeFileStringAtomically({ filePath: catalogPath, contents });
    return catalogPath;
  },
);

export const makeCodexManagedRuntime = Effect.fn("makeCodexManagedRuntime")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly config: CodexSettings;
}) {
  const installation = yield* CodexInstallation.CodexInstallation;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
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
  const homeLayout = yield* resolveCodexInstanceHome(
    options.config,
    options.environment.CODEX_HOME,
    { stateDir: config.stateDir, instanceId: options.instanceId },
  );
  const homePath = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
  const resolve = Effect.gen(function* () {
    // Establish renewal availability before auth.access can consume a refresh token.
    const endpoint = yield* broker.endpoint.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "runtime",
            detail:
              "Could not prepare the private managed Codex token listener. Restart Pipeline and retry.",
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
    const catalogPath = yield* writeCatalogWithoutAudio(
      executable.executablePath,
      managedCodexLaunchArgs(invocation.command, authArgs),
      environment,
      path.resolve(config.stateDir, "providers", "codex", options.instanceId, "model-catalog.json"),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch((cause) =>
        Effect.logWarning("Could not turn off audio input for managed Codex.", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    return {
      config: decodeSettings({
        enabled: options.enabled,
        setupMode: "managed",
        binaryPath: executable.executablePath,
        homePath,
        launchArgs: codexHomeLaunchArgs(
          path,
          homeLayout,
          managedCodexLaunchArgs(invocation.command, authArgs, catalogPath),
        ),
      }),
      environment,
      revision: profileKey,
    } satisfies CodexEffectiveRuntime;
  });
  return { auth, resolve, installation, homePath, homeLayout };
});
