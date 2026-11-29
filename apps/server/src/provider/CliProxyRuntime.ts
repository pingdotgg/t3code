import { FetchHttpClient, HttpClient } from "effect/http";
import type {
  CliProxyConnection,
  ProviderInstanceConfig,
  ProviderInstanceConfigMap,
} from "@t3tools/contracts";
import { isSecretReference, resolveProviderInstanceEnabled } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Hex from "effect/encoding/Hex";
import * as Predicate from "effect/Predicate";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { competingCliEnvironment } from "./cliProxyEnvironment.ts";

const CODEX_KEY = "T3_CLI_PROXY_API_KEY";
const CODEX_ID = "t3_cli_proxy";
export const CLI_PROXY_IDENTITY_ENV = "T3_CLI_PROXY_IDENTITY";
export const CLI_PROXY_UNCONFIGURED = "Configure at least one CLI proxy address on this machine.";
export const CLI_PROXY_NO_KEY = "Set a valid client API key for the CLI proxy, then refresh.";
const ADDRESS_TIMEOUT_MS = 500;

export type CliProxyResolution =
  | { readonly error: string }
  | { readonly address: string; readonly key: string; readonly identity: string };

export const cliProxyDriver = (entry: ProviderInstanceConfig) =>
  Predicate.isObject(entry.config) && entry.config.useCliProxy === true
    ? entry.driver === "claudeAgent"
      ? "claudeAgent"
      : entry.driver === "codex" && entry.config.setupMode !== "managed"
        ? "codex"
        : undefined
    : undefined;

export const selectCliProxy = Effect.fn("CliProxyRuntime.select")(function* (
  connection: CliProxyConnection | undefined,
): Effect.fn.Return<CliProxyResolution> {
  if (!connection?.addresses.length) return { error: CLI_PROXY_UNCONFIGURED } as const;
  const resolver = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  const key = isSecretReference(connection.apiKey)
    ? Option.isSome(resolver)
      ? (yield* resolver.value
          .read([connection.apiKey])
          .pipe(
            Effect.timeoutOrElse({ duration: "500 millis", orElse: () => Effect.succeed([]) }),
          ))[0]
      : undefined
    : connection.apiKey;
  if (!key?.trim() || key === SECRET_REDACTED) return { error: CLI_PROXY_NO_KEY } as const;
  for (const address of connection.addresses) {
    const answers = yield* Effect.flatMap(HttpClient.HttpClient, (client) =>
      HttpClient.withScope(client).get(`${address}/v1/models`, {
        headers: { authorization: `Bearer ${key}` },
      }),
    ).pipe(
      Effect.map((response) => response.status >= 200 && response.status < 300),
      Effect.scoped,
      Effect.timeout(ADDRESS_TIMEOUT_MS),
      Effect.orElseSucceed(() => false),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.withTracerEnabled(false),
    );
    if (answers) {
      return {
        address,
        key,
        identity: yield* Effect.promise(async () => {
          const bytes = new TextEncoder().encode(connection.addresses.join("\0"));
          return Hex.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
        }),
      };
    }
  }
  return { error: `Could not reach the CLI proxy at: ${connection.addresses.join(", ")}.` };
});

const quote = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

const codexCliProxyArgs = (address: string) => [
  "-c",
  `model_provider="${CODEX_ID}"`,
  "-c",
  `model_providers.${CODEX_ID}={name="CLI proxy",base_url=${JSON.stringify(`${address}/v1`)},wire_api="responses",supports_websockets=false,requires_openai_auth=false,env_key="${CODEX_KEY}",model_catalog_url=${JSON.stringify(`${address}/v1/models`)}}`,
];

export const cliProxyContinuationKey = (base: string, environment: NodeJS.ProcessEnv) => {
  const identity = environment[CLI_PROXY_IDENTITY_ENV];
  return identity ? `${base}:cli-proxy:${identity}` : base;
};

export const applyCliProxy = (
  entry: ProviderInstanceConfig,
  proxy: Extract<CliProxyResolution, { address: string }>,
  hostEnvironment: NodeJS.ProcessEnv,
): ProviderInstanceConfig => {
  const driver = cliProxyDriver(entry);
  if (driver === undefined) return entry;
  const config = Predicate.isObject(entry.config) ? entry.config : {};
  const overrides =
    driver === "claudeAgent"
      ? {
          ...competingCliEnvironment.claudeAgent,
          ANTHROPIC_BASE_URL: proxy.address,
          ANTHROPIC_AUTH_TOKEN: proxy.key,
        }
      : { ...competingCliEnvironment.codex, [CODEX_KEY]: proxy.key };
  const variables = { ...overrides, [CLI_PROXY_IDENTITY_ENV]: proxy.identity };
  const environment = [
    ...(entry.environment ?? []).filter(
      ({ name }) => !Object.hasOwn(variables, name.toUpperCase()),
    ),
    ...Object.entries(variables).map(([name, value]) => ({
      name,
      value,
      sensitive: name === CODEX_KEY || name === "ANTHROPIC_AUTH_TOKEN",
    })),
  ];
  if (driver === "claudeAgent") return { ...entry, environment };

  const savedOverride = [...(entry.environment ?? [])]
    .reverse()
    .find(({ name }) => name.toUpperCase() === "T3CODE_CODEX_LAUNCH_ARGS")?.value;
  const override =
    typeof savedOverride === "string" ? savedOverride : hostEnvironment.T3CODE_CODEX_LAUNCH_ARGS;
  const args = tokenizeCliArgs(
    override?.trim() || (typeof config.launchArgs === "string" ? config.launchArgs : ""),
  );
  const endOfFlags = args.indexOf("--");
  const launchArgs = [
    ...(endOfFlags < 0 ? args : args.slice(0, endOfFlags)),
    ...codexCliProxyArgs(proxy.address),
    ...(endOfFlags < 0 ? [] : args.slice(endOfFlags)),
  ]
    .map(quote)
    .join(" ");
  return { ...entry, environment, config: { ...config, launchArgs } };
};

export type RuntimeProviderConfigMap = Readonly<
  Record<
    string,
    ProviderInstanceConfig & {
      readonly cliProxyError?: string;
    }
  >
>;

export const resolveCliProxyConfigMap = Effect.fn("CliProxyRuntime.resolveConfigMap")(function* (
  configs: ProviderInstanceConfigMap,
  connection: CliProxyConnection | undefined,
  blocked: (entry: ProviderInstanceConfig) => boolean,
): Effect.fn.Return<RuntimeProviderConfigMap> {
  const targets = Object.entries(configs).filter(
    ([, entry]) =>
      resolveProviderInstanceEnabled(entry) &&
      cliProxyDriver(entry) !== undefined &&
      !blocked(entry),
  );
  if (!targets.length) return configs;
  const proxy = yield* selectCliProxy(connection);
  const environment = yield* HostProcess.Environment;
  return {
    ...configs,
    ...Object.fromEntries(
      targets.map(([id, entry]) => [
        id,
        "error" in proxy
          ? { ...entry, cliProxyError: proxy.error }
          : applyCliProxy(entry, proxy, environment),
      ]),
    ),
  };
});
