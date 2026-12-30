import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const Origin = Schema.String.check(
  Schema.makeFilter(
    (value) => (URL.canParse(value) && new URL(value).origin === value) || "must be a bare origin",
  ),
);
const Hostname = Schema.String.check(
  Schema.isPattern(
    /^(?=.{1,220}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
  ),
);

const PreviousAuthSecret = Schema.RedactedFromValue(Schema.Trim.check(Schema.isMinLength(32)));

const cloudConfig = Config.all({
  databaseUrl: Config.Redacted("DATABASE_URL"),
  host: Config.String("HOST").pipe(Config.withDefault("0.0.0.0")),
  port: Config.Port("PORT").pipe(Config.withDefault(8080)),
  /** Where clients reach this server: the OAuth issuer, relay issuer and DPoP `htu` base. */
  publicOrigin: Config.schema(Origin, "CABRICODE_PUBLIC_ORIGIN"),
  /** The web app first, then any other browser origin allowed to call this server. */
  webOrigins: Config.Array(Origin, "CABRICODE_WEB_ORIGINS"),
  tunnelBaseDomain: Config.schema(Hostname, "TUNNEL_BASE_DOMAIN"),
  authSecret: Config.schema(
    Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(32))),
    "BETTER_AUTH_SECRET",
  ),
  /** Only ever read with, for what `reencrypt-secrets` has not moved to `authSecret` yet. */
  previousAuthSecrets: Config.Array(PreviousAuthSecret, "BETTER_AUTH_PREVIOUS_SECRETS").pipe(
    Config.withDefault<ReadonlyArray<Redacted.Redacted<string>>>([]),
  ),
  bootstrapSecret: Config.option(
    Config.schema(
      Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(16))),
      "CABRICODE_BOOTSTRAP_SECRET",
    ),
  ),
  allowPublicSignup: Config.Boolean("CABRICODE_ALLOW_PUBLIC_SIGNUP").pipe(
    Config.withDefault(false),
  ),
  /** Older audit log entries are deleted. */
  auditRetentionDays: Config.schema(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 36_500 })),
    "CABRICODE_AUDIT_RETENTION_DAYS",
  ).pipe(Config.withDefault(365)),
  /** Trust the last `X-Forwarded-For` hop. Only behind a proxy that sets it. */
  trustProxy: Config.Boolean("CABRICODE_TRUST_PROXY").pipe(Config.withDefault(false)),
});

export class CloudConfig extends Context.Service<CloudConfig, Config.Success<typeof cloudConfig>>()(
  "@cabricode/cloud/config/CloudConfig",
) {}

/** What stored secrets are read with. */
export type AuthSecrets = Pick<CloudConfig["Service"], "authSecret" | "previousAuthSecrets">;

export const layer = Layer.effect(CloudConfig, Effect.map(cloudConfig, CloudConfig.of));
