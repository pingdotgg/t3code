import {
  connectLoopbackRedirectUri,
  CONNECT_OAUTH_SCOPES,
  DEFAULT_HOSTED_APP_URL,
} from "@t3tools/shared/connectAuth";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";
import { DEFAULT_OPENCONNECT_RELAY_URL, resolveConfiguredRelayUrl } from "@t3tools/shared/relayUrl";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;
declare const __T3CODE_BUILD_CHANNEL__: "nightly" | "latest" | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: string | undefined;

const CLOUD_CLI_OAUTH_LOOPBACK_PORT = 34338;
const CLOUD_CLI_OAUTH_SCOPES = CONNECT_OAUTH_SCOPES;

function readBuildTimeValue(value: string | undefined): string {
  return typeof value === "undefined" ? "" : value.trim();
}

function normalizeSecureUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

const buildTimeRelayUrl =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined"
    ? DEFAULT_OPENCONNECT_RELAY_URL
    : (resolveConfiguredRelayUrl(__T3CODE_BUILD_RELAY_URL__) ?? "");
const buildTimeRelayClientTracing = {
  tracesUrl: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__,
  ),
  tracesDataset: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__,
  ),
  tracesToken: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__,
  ),
} as const;

export function resolveRelayClientTracingConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallback = buildTimeRelayClientTracing,
) {
  if (!isRelayTracingEnabled(env)) {
    return null;
  }

  const tracesUrl = env.T3CODE_RELAY_CLIENT_OTLP_TRACES_URL?.trim() || fallback.tracesUrl;
  const tracesDataset =
    env.T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET?.trim() || fallback.tracesDataset;
  const tracesToken = env.T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN?.trim() || fallback.tracesToken;
  const normalizedTracesUrl = normalizeSecureUrl(tracesUrl);
  return normalizedTracesUrl && tracesDataset && tracesToken
    ? { tracesUrl: normalizedTracesUrl, tracesDataset, tracesToken }
    : null;
}

const runtimeRelayUrlConfig = Config.all({
  mncode: Config.option(Config.String("MNCODE_RELAY_URL")),
  openconnect: Config.option(Config.String("OPENCONNECT_RELAY_URL")),
  t3code: Config.option(Config.String("T3CODE_RELAY_URL")),
}).pipe(
  Config.map(
    ({ mncode, openconnect, t3code }) =>
      Option.getOrUndefined(mncode)?.trim() ||
      Option.getOrUndefined(openconnect)?.trim() ||
      Option.getOrUndefined(t3code)?.trim() ||
      undefined,
  ),
);

export function makeRelayUrlConfig(fallback = buildTimeRelayUrl) {
  return runtimeRelayUrlConfig.pipe(
    Config.mapEffect((configured) => {
      const relayUrl = resolveConfiguredRelayUrl(configured, fallback || null);
      return relayUrl === null
        ? Effect.fail(
            new Config.ConfigError(
              new Schema.SchemaError(
                new SchemaIssue.InvalidValue({
                  message: "Relay URL must be a secure absolute HTTPS origin.",
                }),
              ),
            ),
          )
        : Effect.succeed(relayUrl);
    }),
  );
}

export const relayUrlConfig = makeRelayUrlConfig();

export const hostedAppUrlConfig = makePublicValueConfig(
  "T3CODE_HOSTED_APP_URL",
  DEFAULT_HOSTED_APP_URL,
).pipe(Config.mapEffect(validateHostedAppUrl));

const NIGHTLY_HOSTED_APP_URL = "https://nightly.app.t3.codes";

/**
 * Where agent sign-ins on the OpenConnect address are approved. A nightly build defaults to the
 * nightly hosted app, which ships the same approval page; app.t3.codes serves stable.
 */
export const agentApprovalAppUrlConfig = makePublicValueConfig(
  "T3CODE_HOSTED_APP_URL",
  typeof __T3CODE_BUILD_CHANNEL__ !== "undefined" && __T3CODE_BUILD_CHANNEL__ === "nightly"
    ? NIGHTLY_HOSTED_APP_URL
    : DEFAULT_HOSTED_APP_URL,
).pipe(Config.mapEffect(validateHostedAppUrl));

function validateHostedAppUrl(value: string) {
  try {
    const url = new URL(value);
    const isLoopbackHttp =
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
    if (
      (url.protocol !== "https:" && !isLoopbackHttp) ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      throw new Error("invalid hosted app origin");
    }
    return Effect.succeed(url.origin);
  } catch {
    return Effect.fail(
      new Config.ConfigError(
        new Schema.SchemaError(
          new SchemaIssue.InvalidValue({
            message: "Hosted app URL must be an absolute HTTPS origin (or HTTP loopback origin).",
          }),
        ),
      ),
    );
  }
}

function makePublicValueConfig(name: string, fallback: string) {
  const runtimeConfig = Config.NonEmptyString(name);
  return (fallback ? runtimeConfig.pipe(Config.withDefault(fallback)) : runtimeConfig).pipe(
    Config.map((value) => value.trim()),
  );
}

export interface CloudCliOAuthConfig {
  readonly tokenEndpoint: string;
  readonly deviceAuthorizationEndpoint: string;
  readonly clientId: string;
  readonly loopbackPort: number;
  readonly redirectUri: string;
  readonly scopes: typeof CLOUD_CLI_OAUTH_SCOPES;
}

const DEFAULT_OPENCONNECT_CLI_CLIENT_ID = "t3-cli";

export type CloudCliOAuthStrategy = {
  readonly _tag: "OpenConnectDiscovery";
  readonly relayUrl: string;
  readonly discoveryUrl: string;
  readonly clientId: string;
  readonly loopbackPort: number;
  readonly redirectUri: string;
  readonly scopes: typeof CLOUD_CLI_OAUTH_SCOPES;
};

function makeOptionalValueConfig(name: string, fallback: string) {
  return Config.String(name).pipe(
    Config.option,
    Config.map((value) =>
      Option.match(value, {
        onNone: () => fallback.trim(),
        onSome: (raw) => raw.trim(),
      }),
    ),
  );
}

export const makeCloudCliOAuthStrategyConfig = Effect.fnUntraced(function* ({
  relayUrlFallback = buildTimeRelayUrl,
}: {
  readonly relayUrlFallback?: string;
} = {}) {
  const mncodeClientId = yield* makeOptionalValueConfig("MNCODE_OPENCONNECT_CLI_CLIENT_ID", "");
  const openConnectClientId = yield* makeOptionalValueConfig(
    "T3CODE_OPENCONNECT_CLI_CLIENT_ID",
    "",
  );
  const relayUrl = yield* makeRelayUrlConfig(relayUrlFallback);
  return {
    _tag: "OpenConnectDiscovery",
    relayUrl,
    discoveryUrl: `${relayUrl}/.well-known/oauth-authorization-server`,
    clientId: mncodeClientId || openConnectClientId || DEFAULT_OPENCONNECT_CLI_CLIENT_ID,
    loopbackPort: CLOUD_CLI_OAUTH_LOOPBACK_PORT,
    redirectUri: connectLoopbackRedirectUri(CLOUD_CLI_OAUTH_LOOPBACK_PORT),
    scopes: CLOUD_CLI_OAUTH_SCOPES,
  } satisfies CloudCliOAuthStrategy;
});

export const cloudCliOAuthStrategyConfig = makeCloudCliOAuthStrategyConfig();

export function resolveHasCloudPublicConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallbackRelayUrl = buildTimeRelayUrl,
): boolean {
  const configured =
    env.MNCODE_RELAY_URL?.trim() ||
    env.OPENCONNECT_RELAY_URL?.trim() ||
    env.T3CODE_RELAY_URL?.trim() ||
    undefined;
  return resolveConfiguredRelayUrl(configured, fallbackRelayUrl || null) !== null;
}

export const hasCloudPublicConfig = resolveHasCloudPublicConfig();
