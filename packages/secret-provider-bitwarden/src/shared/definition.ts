import { SecretProviderKind } from "@t3tools/contracts";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import { parseUrl } from "@t3tools/shared/url";
import * as Schema from "effect/Schema";

/** Bitwarden's EU cloud. With no server URL set, `bws` reads from its US cloud. */
export const BITWARDEN_EU_SERVER_URL = "https://vault.bitwarden.eu";
/** Bitwarden's US cloud, where a provider with no server URL set is read from. */
export const BITWARDEN_US_SERVER_URL = "https://vault.bitwarden.com";

// No spaces or control characters, which no token holds and an environment variable mangles.
// The token reaches `bws` only through its environment, never its arguments. Any other text is
// left to `bws`: clients are shown, and send back, a placeholder for the token kept in store.
const ACCESS_TOKEN_TEXT = /^[^\s\p{Cc}]+$/u;

/**
 * A Secrets Manager machine account access token. It is a secret setting: the server keeps it in
 * its secret store and shows clients only that one is set.
 */
export const BitwardenAccessToken = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.makeFilter((value: string) =>
    ACCESS_TOKEN_TEXT.test(value) ? true : "Enter the machine account's access token.",
  ),
).pipe(Schema.brand("BitwardenAccessToken"));
export type BitwardenAccessToken = typeof BitwardenAccessToken.Type;

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const ACCESS_TOKEN_FORMAT = new RegExp(
  String.raw`^\d+\.${UUID}\.[A-Za-z0-9+/=_-]+:[A-Za-z0-9+/=_-]+$`,
);

/** Whether `value` is shaped like an access token (`0.<id>.<secret>:<key>`), as a form checks one typed. */
export const isBitwardenAccessTokenFormat = (value: string): boolean =>
  ACCESS_TOKEN_FORMAT.test(value);

// The token is sent to this address, so it is a plain https one, with no credentials and nothing `bws`
// could read as an option (`bws` refuses http://, even on this machine). Clients decode it too, and
// React Native's URL has no `canParse`, so the shape is matched first.
const SERVER_URL = /^https:\/\/[^/@]+(?:\/[^@]*)?$/;
function isServerUrl(value: string): boolean {
  const url = /[\s?#\\]/.test(value) || !SERVER_URL.test(value) ? null : parseUrl(value);
  return url !== null && url.hostname !== "";
}

/** A self-hosted server's address, or Bitwarden's EU cloud; `bws` adds `/api` and `/identity`. */
export const BitwardenServerUrl = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((value: string) =>
    isServerUrl(value)
      ? true
      : "Bitwarden server URL must be an https:// address, such as https://vault.bitwarden.eu.",
  ),
).pipe(Schema.brand("BitwardenServerUrl"));
export type BitwardenServerUrl = typeof BitwardenServerUrl.Type;

export const BitwardenSecretsManagerConfig = Schema.Struct({
  accessToken: BitwardenAccessToken.pipe(Schema.annotateKey({ settingsSecret: true })),
  serverUrl: Schema.optionalKey(BitwardenServerUrl),
});
export type BitwardenSecretsManagerConfig = typeof BitwardenSecretsManagerConfig.Type;

const REFERENCE = new RegExp(String.raw`^bws://(${UUID})$`);

/** The secret id a `bws://<id>` reference names, or undefined for anything else. */
export const secretIdOf = (reference: string): string | undefined => REFERENCE.exec(reference)?.[1];

export const definition = defineSecretProvider({
  kind: SecretProviderKind.make("bitwarden_secrets_manager"),
  label: "Bitwarden Secrets Manager",
  configSchema: BitwardenSecretsManagerConfig,
  isReference: (reference) => secretIdOf(reference) !== undefined,
  referencePlaceholder: "bws://secret-id",
  invalidReferenceMessage:
    "Use a Bitwarden Secrets Manager reference like bws://secret-id, with the secret's ID.",
});
