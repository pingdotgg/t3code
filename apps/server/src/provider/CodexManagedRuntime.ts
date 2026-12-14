import { resolveManagedCodexHomeLayout } from "./CodexManagedHome.ts";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as CodexInstallation from "./CodexInstallation.ts";
import { CHATGPT_TOKEN_RENEWAL_MARGIN_MS, makeCodexChatGptAuth } from "./CodexChatGptAuth.ts";
import { COMMAND_TIMEOUT_MS } from "./CodexManagedTokenProtocol.ts";
import { materializeCodexShadowHome } from "./Drivers/CodexHomeLayout.ts";
import { withPrivateMcpSignIns } from "./codexLaunchArgs.ts";
import {
  chatGptCatalogSetupError,
  chatGptCodexCatalog,
  withChatGptToken,
} from "./CodexChatGptModels.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { HttpClient } from "effect/http";

export interface CodexEffectiveRuntime {
  readonly config: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly revision: string;
  /** This account keeps its MCP sign-ins in its own home instead of the shared keychain. */
  readonly privateMcpSignIns: boolean;
}
const decodeSettings = Schema.decodeSync(CodexSettings);
const isSetupError = Schema.is(ProviderSetupError);
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
// With 0, Codex keeps the command's first token until a 401, but ChatGPT answers an expired
// shared token with a bare 400, so a long-lived app-server failed every turn once it expired.
// Re-asking within the renewal margin means Codex never sends a token the broker would renew.
const MANAGED_TOKEN_REFRESH_INTERVAL_MS = CHATGPT_TOKEN_RENEWAL_MARGIN_MS / 2;
const managedCodexLaunchArgs = (
  command: string,
  args: ReadonlyArray<string>,
  catalogPath: string,
) =>
  [
    'model_provider="openai_token_sharing"',
    // Codex persists this provider ID in rollouts and needs it unchanged to resume.
    `model_providers.openai_token_sharing={name="OpenAI Token Sharing",base_url="https://api.openai.com/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false,auth={command=${JSON.stringify(command)},args=${JSON.stringify(args)},timeout_ms=${COMMAND_TIMEOUT_MS},refresh_interval_ms=${MANAGED_TOKEN_REFRESH_INTERVAL_MS}}}`,
    `model_catalog_json=${JSON.stringify(catalogPath)}`,
    "agents.enabled=false",
    "features.multi_agent_v2=false",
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
  const path = yield* Path.Path;
  const broker = yield* CodexManagedTokenBroker.CodexManagedTokenBroker;
  const http = yield* HttpClient.HttpClient;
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
  const catalogPath = path.join(
    config.stateDir,
    "providers",
    "codex",
    options.instanceId,
    "model-catalog.json",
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
        () =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "install",
            detail: "Set up managed Codex before starting a session.",
            retryable: false,
          }),
      ),
    );
    const { credentials, value: catalog } = yield* withChatGptToken(
      auth,
      options.instanceId,
      yield* auth.access,
      (accessToken) =>
        chatGptCodexCatalog(accessToken, executable.version).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
        ),
    ).pipe(
      Effect.mapError((error) =>
        isSetupError(error) ? error : chatGptCatalogSetupError(options.instanceId, error),
      ),
    );
    // The catalog's multi_agent_version enables Codex subagents whatever `features.*` says,
    // and ChatGPT sharing rejects the agent_message items they exchange.
    yield* writeFileStringAtomically({
      filePath: catalogPath,
      contents: encodeCatalog({
        models: catalog.models.map((model) => ({ ...model, multi_agent_version: null })),
      }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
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
    const profileKey = yield* auth.profileKey(credentials);
    const authArgs = selfInvocationArgs(invocation, [
      "__managed-chatgpt-token",
      endpoint,
      options.instanceId,
      environmentId,
      profileKey,
    ]);
    const privateMcpSignIns = homeLayout.mode === "authOverlay";
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "runtime",
            detail: cause.message,
            cause,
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
      ...options.environment,
      CODEX_HOME: homePath,
    };
    delete environment.ACCESS_TOKEN;
    delete environment.T3CODE_CODEX_LAUNCH_ARGS;
    delete environment.OPENAI_API_KEY;
    delete environment.OPENAI_BASE_URL;
    return {
      config: decodeSettings({
        enabled: options.enabled,
        setupMode: "managed",
        binaryPath: executable.executablePath,
        homePath,
        launchArgs: withPrivateMcpSignIns(
          managedCodexLaunchArgs(invocation.command, authArgs, catalogPath),
          privateMcpSignIns,
        ),
      }),
      environment,
      revision: profileKey,
      privateMcpSignIns,
      catalog,
      version: executable.version,
    };
  });
  return { auth, resolve, installation, homePath, homeLayout };
});
