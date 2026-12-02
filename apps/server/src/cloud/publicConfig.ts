import { CONNECT_OAUTH_SCOPES } from "@t3tools/shared/connectAuth";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

const CLOUD_CLI_OAUTH_SCOPES = CONNECT_OAUTH_SCOPES;

function cloudDisabledError(message: string) {
  return new Config.ConfigError(
    new Schema.SchemaError(
      new SchemaIssue.InvalidValue({
        message,
      }),
    ),
  );
}

export function resolveRelayClientTracingConfig(
  _env?: Readonly<Record<string, string | undefined>>,
  _fallback?: unknown,
) {
  return null;
}

export function makeRelayUrlConfig(_fallback?: string): Config.Config<string> {
  return Config.succeed("").pipe(
    Config.mapEffect(() =>
      Effect.fail(cloudDisabledError("Cloud relay is permanently disabled in mTalk.")),
    ),
  );
}

export const relayUrlConfig = makeRelayUrlConfig();

export const hostedAppUrlConfig: Config.Config<string> = Config.succeed("http://127.0.0.1");

export const agentApprovalAppUrlConfig: Config.Config<string> = Config.succeed("http://127.0.0.1");

export interface CloudCliOAuthConfig {
  readonly tokenEndpoint: string;
  readonly deviceAuthorizationEndpoint: string;
  readonly clientId: string;
  readonly loopbackPort: number;
  readonly redirectUri: string;
  readonly scopes: typeof CLOUD_CLI_OAUTH_SCOPES;
}

export function makeCloudCliOAuthConfig(_options?: {
  readonly clerkPublishableKeyFallback?: string;
  readonly clerkCliOAuthClientIdFallback?: string;
}): Config.Config<CloudCliOAuthConfig> {
  return Config.succeed("").pipe(
    Config.mapEffect(() =>
      Effect.fail(cloudDisabledError("Cloud OAuth is permanently disabled in mTalk.")),
    ),
  );
}

export const cloudCliOAuthConfig = makeCloudCliOAuthConfig();

export const hasCloudPublicConfig = false;
