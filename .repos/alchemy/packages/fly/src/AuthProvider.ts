import { DEFAULT_API_BASE_URL, normalizeApiBaseUrl } from "@distilled.cloud/fly-io";
import { getEnv, getEnvRedacted, getEnvRedactedRequired } from "alchemy/Auth/Env";
import {
  makeStoredAuthProvider,
  storedSecret,
  storedValueText,
  type StoredAuthConfig,
} from "alchemy/Auth/StoredAuthProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export const FLY_AUTH_PROVIDER_NAME = "Fly";
export const FLY_API_TOKEN_ENV = "FLY_API_TOKEN";
export const FLY_API_HOSTNAME_ENV = "FLY_API_HOSTNAME";
export const SPRITES_TOKEN_ENV = "SPRITES_TOKEN";

export type FlyAuthConfig = StoredAuthConfig;

export type FlyResolvedCredentials = {
  type: "token";
  apiKey: Redacted.Redacted<string>;
  apiBaseUrl: string;
  /**
   * Sprites token (`org-slug/org-id/token-id/secret`). The Sprites API
   * rejects a Fly token, so Sprites take their own, created at
   * sprites.dev/account or with `sprite login`.
   */
  spritesToken?: Redacted.Redacted<string>;
  source: { type: FlyAuthConfig["method"] | "env"; details?: string };
};

const resolveApiBaseUrl = (explicit?: string) =>
  getEnv(FLY_API_HOSTNAME_ENV).pipe(
    Effect.map((fromEnv) => normalizeApiBaseUrl(explicit ?? fromEnv)),
  );

const flyAuth = makeStoredAuthProvider<FlyResolvedCredentials>({
  provider: FLY_AUTH_PROVIDER_NAME,
  fields: [
    { name: "apiKey", label: "Fly.io API Token", secret: true },
    {
      name: "apiBaseUrl",
      label: "Fly API hostname",
      placeholder: DEFAULT_API_BASE_URL,
      optional: true,
    },
    { name: "spritesToken", label: "Sprites token", secret: true, optional: true },
  ],
  toResolved: (values) => ({
    type: "token",
    apiKey: storedSecret(values.apiKey) ?? Redacted.make(""),
    apiBaseUrl: normalizeApiBaseUrl(storedValueText(values.apiBaseUrl)),
    spritesToken: storedSecret(values.spritesToken),
    source: { type: "stored" },
  }),
  readEnvironment: Effect.gen(function* () {
    const apiKey = yield* getEnvRedactedRequired(FLY_API_TOKEN_ENV);
    const apiBaseUrl = yield* resolveApiBaseUrl();
    const spritesToken = yield* getEnvRedacted(SPRITES_TOKEN_ENV);
    return {
      type: "token" as const,
      apiKey,
      apiBaseUrl,
      spritesToken,
      source: { type: "env" as const, details: FLY_API_TOKEN_ENV },
    };
  }),
  environment: [
    { name: FLY_API_TOKEN_ENV, required: true, secret: true },
    { name: FLY_API_HOSTNAME_ENV, required: false },
    { name: SPRITES_TOKEN_ENV, required: false, secret: true },
  ],
});

/**
 * Layer that registers the Fly {@link AuthProvider} into the
 * {@link AuthProviders} registry. Fly uses a stored API token locally and
 * `FLY_API_TOKEN` in CI; `FLY_API_HOSTNAME` optionally overrides the API root.
 * Sprites need their own token: the stored `spritesToken`, or `SPRITES_TOKEN`.
 */
export const FlyAuth = flyAuth.layer;
