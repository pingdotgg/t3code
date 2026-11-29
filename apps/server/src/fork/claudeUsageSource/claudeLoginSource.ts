import {
  UsageLimitSourceError,
  type ClaudeSettings,
  type ServerProviderResetCredits,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import * as Settings from "../../serverSettings.ts";
import { makeCliproxyApi } from "../../usage/cliproxyApi.ts";
import {
  probeClaudeCapabilities,
  type ClaudeCapabilitiesProbe,
} from "../../provider/ClaudeProvider.ts";

const AccountConfig = Schema.Struct({
  oauthAccount: Schema.optional(
    Schema.Struct({
      emailAddress: Schema.optional(Schema.String),
      organizationUuid: Schema.optional(Schema.String),
    }),
  ),
});
const decodeAccountConfig = Schema.decodeEffect(Schema.fromJsonString(AccountConfig));

/**
 * A Claude login held by a usage source is read and redeemed only through that source.
 * With T3CODE_CLAUDE_USAGE_SOURCE_ONLY=1 a login no source holds is never read directly.
 */
export const makeClaudeLoginSource = Effect.fn("makeClaudeLoginSource")(function* (
  accountConfigPath: string,
  processEnv: NodeJS.ProcessEnv,
) {
  const { claude } = yield* makeCliproxyApi;
  const sources = Option.all({
    settings: yield* Effect.serviceOption(Settings.ServerSettingsService),
    secrets: yield* Effect.serviceOption(SecretResolver.SecretResolver),
  });
  const fileSystem = yield* FileSystem.FileSystem;
  const sourceOnly = processEnv.T3CODE_CLAUDE_USAGE_SOURCE_ONLY === "1";
  const sourceCredits = yield* Ref.make(Option.none<ServerProviderResetCredits | undefined>());

  const readLogin = fileSystem.readFileString(accountConfigPath).pipe(
    Effect.flatMap(decodeAccountConfig),
    Effect.map(({ oauthAccount }) => ({
      email: oauthAccount?.emailAddress?.trim() || undefined,
      organizationId: oauthAccount?.organizationUuid?.trim() || undefined,
    })),
    Effect.orElseSucceed(() => ({ email: undefined, organizationId: undefined })),
  );

  /**
   * Reads the source's key. If the secret provider cannot give it, the read fails
   * instead of counting as no match.
   */
  const readHub = Effect.fn("ClaudeLoginSource.readHub")(function* (
    secrets: SecretResolver.SecretResolver["Service"],
    config: UsageLimitSourceConfig,
  ) {
    const managementKey = yield* requireSettingsSecret(secrets, config.managementKey).pipe(
      Effect.mapError((error) => new UsageLimitSourceError({ detail: error.message })),
    );
    return { url: config.url, managementKey };
  });

  const findSource = Effect.fn("ClaudeLoginSource.findSource")(function* () {
    const source = Option.isNone(sources)
      ? undefined
      : yield* sources.value.settings.getSettings.pipe(
          Effect.mapError(
            () => new UsageLimitSourceError({ detail: "The usage sources could not be read." }),
          ),
          Effect.flatMap((settings) => {
            const hubs = Object.values(settings.usageLimitSources)
              .filter((config) => config.enabled && config.managementKey !== "")
              .map((config) => readHub(sources.value.secrets, config));
            if (hubs.length === 0) return Effect.undefined;
            return readLogin.pipe(Effect.flatMap((login) => claude.findLogin(hubs, login)));
          }),
        );
    if (!source && sourceOnly) {
      return yield* new UsageLimitSourceError({
        detail: "No usage source holds this Claude login.",
      });
    }
    return source;
  });

  /** Probes Claude, taking usage from the source holding the login instead of from Claude. */
  const read = Effect.fn("ClaudeLoginSource.read")(function* (
    settings: ClaudeSettings,
    environment: NodeJS.ProcessEnv,
    cwd: string,
    includeStatus: true | "usageOnly",
  ) {
    const usageCheckedAt = DateTime.formatIso(yield* DateTime.now);
    const viaSource = yield* findSource().pipe(
      Effect.flatMap((source) =>
        source ? claude.usage(source.hub, source.account).pipe(Effect.asSome) : Effect.succeedNone,
      ),
      Effect.result,
    );
    const direct = Result.isSuccess(viaSource) && Option.isNone(viaSource.success);
    const capabilities = yield* probeClaudeCapabilities(
      settings,
      environment,
      cwd,
      direct && includeStatus,
    );
    const credits = Result.isSuccess(viaSource)
      ? Option.map(viaSource.success, (usage) => usage.resetCredits)
      : Option.none<ServerProviderResetCredits | undefined>();
    const withCapabilities = (next: ClaudeCapabilitiesProbe) => ({
      capabilities: next,
      credits,
    });
    if (Result.isFailure(viaSource)) {
      return withCapabilities({
        ...capabilities,
        usageError: { message: viaSource.failure.detail },
      });
    }
    if (Option.isNone(viaSource.success)) return withCapabilities(capabilities);
    const { response, readAt } = viaSource.success.value;
    return withCapabilities({
      ...capabilities,
      usage: response,
      usageCheckedAt,
      usageReadAt: readAt,
    });
  });

  /** The full probe; `resetCredits` then answers from the source that answered it. */
  const probe = (settings: ClaudeSettings, environment: NodeJS.ProcessEnv, cwd: string) =>
    read(settings, environment, cwd, true).pipe(
      Effect.tap(({ credits }) => Ref.set(sourceCredits, credits)),
      Effect.map(({ capabilities }) => capabilities),
    );

  /** A usage-only probe with its own credits, so it never changes what the full probe saw. */
  const probeUsage = (settings: ClaudeSettings, environment: NodeJS.ProcessEnv, cwd: string) =>
    read(settings, environment, cwd, "usageOnly");

  /** Credits a usage-only probe got from its source, else the direct read. */
  const resetCreditsFrom =
    (credits: Option.Option<ServerProviderResetCredits | undefined>) =>
    <E, R>(direct: Effect.Effect<ServerProviderResetCredits | undefined, E, R>) =>
      Option.isSome(credits) ? Effect.succeed(credits.value) : direct;

  /** Reset credits from the source that answered the last probe, else the direct read. */
  const resetCredits = <E, R>(
    direct: Effect.Effect<ServerProviderResetCredits | undefined, E, R>,
  ) =>
    Ref.get(sourceCredits).pipe(
      Effect.flatMap(Option.match({ onNone: () => direct, onSome: Effect.succeed })),
    );

  const directRedeemDenied = () =>
    new UsageLimitSourceError({
      detail: "Usage access is off, so Claude reset credits cannot be redeemed directly.",
    });

  /**
   * Sends a claim to the source holding the login instead of to Claude. A direct claim to Claude
   * still requires usage access so revocation never reads local credentials.
   */
  const claimRoute = Effect.fn("ClaudeLoginSource.claimRoute")(function* (
    grantId: string,
    usageAccess: Effect.Effect<boolean>,
  ) {
    const source = yield* findSource();
    if (!source && !(yield* usageAccess)) {
      return yield* directRedeemDenied();
    }
    return (requestId: string) =>
      <A, E, R>(direct: Effect.Effect<A, E, R>) =>
        source
          ? claude.claimLogin(source.hub, source.account, grantId, requestId)
          : Effect.gen(function* () {
              if (!(yield* usageAccess)) return yield* directRedeemDenied();
              return yield* direct;
            });
  });

  return { probe, probeUsage, resetCredits, resetCreditsFrom, claimRoute };
});
