import {
  SecretProviderId,
  SecretProviderLabel,
  type SecretProviderConfig,
} from "@t3tools/contracts";
import {
  BITWARDEN_EU_SERVER_URL,
  BitwardenSecretsManagerConfig,
  BitwardenServerUrl,
  definition,
  isBitwardenAccessTokenFormat,
} from "@t3tools/secret-provider-bitwarden/shared/definition";
import { parseUrl } from "@t3tools/shared/url";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const BITWARDEN_SECRET_PROVIDER_KIND = definition.kind;
export const BITWARDEN_SECRET_PROVIDER_LABEL = definition.label;

/** Bitwarden's US cloud is what `bws` reads from when no server is set. */
export type BitwardenRegion = "us" | "eu" | "self-hosted";

const decodeSecretProviderId = Schema.decodeOption(SecretProviderId);
const decodeLabel = Schema.decodeResult(SecretProviderLabel);
const decodeServerUrl = Schema.decodeResult(BitwardenServerUrl);
const isConfig = Schema.is(BitwardenSecretsManagerConfig);

/**
 * What a client knows of a Bitwarden provider: whether a token is stored, never the token, which
 * reaches clients only as the server's placeholder.
 */
export function readBitwardenProvider(
  provider: SecretProviderConfig,
): { readonly tokenStored: boolean; readonly serverUrl: string | undefined } | undefined {
  if (provider.kind !== BITWARDEN_SECRET_PROVIDER_KIND) return undefined;
  const config = Predicate.isObject(provider.config)
    ? (provider.config as Readonly<Record<string, unknown>>)
    : {};
  return {
    tokenStored: typeof config.accessToken === "string" && config.accessToken.length > 0,
    serverUrl: typeof config.serverUrl === "string" ? config.serverUrl : undefined,
  };
}

/** The address with no surrounding space or trailing slash, as `bws` reads it. */
const normalizeServerUrl = (value: string) => value.trim().replace(/\/+$/, "");

const regionOf = (serverUrl: string | undefined): BitwardenRegion =>
  serverUrl === undefined
    ? "us"
    : normalizeServerUrl(serverUrl) === BITWARDEN_EU_SERVER_URL
      ? "eu"
      : "self-hosted";

/** Where a provider's secrets are read from, for its settings row. */
export function bitwardenServerLabel(serverUrl: string | undefined): string {
  const region = regionOf(serverUrl);
  if (region === "us") return "US cloud";
  if (region === "eu") return "EU cloud";
  return parseUrl(serverUrl ?? "")?.host ?? serverUrl ?? "";
}

export interface BitwardenProviderDraft {
  readonly name: string;
  readonly region: BitwardenRegion;
  /** A self-hosted server's address. */
  readonly serverUrl: string;
  /** A token typed into the form. Left empty on an edit, the stored one is kept. */
  readonly accessToken: string;
}

export function draftFromBitwardenProvider(provider: SecretProviderConfig): BitwardenProviderDraft {
  const serverUrl = readBitwardenProvider(provider)?.serverUrl;
  const region = regionOf(serverUrl);
  return {
    name: provider.label,
    region,
    serverUrl: region === "self-hosted" ? (serverUrl ?? "") : "",
    accessToken: "",
  };
}

export type BitwardenProviderTarget =
  | { readonly mode: "add" }
  | {
      readonly mode: "edit";
      readonly id: SecretProviderId;
      readonly provider: SecretProviderConfig;
    };

export type BitwardenProviderDraftIssues = {
  readonly [Field in "name" | "serverUrl" | "accessToken"]?: string;
};

/** Stable and readable in settings.json, as 1Password's ids are. */
function idFromName(name: string, existingIds: ReadonlySet<string>): SecretProviderId {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  const fromName = Option.getOrNull(decodeSecretProviderId(slug));
  if (fromName !== null) return fromName;
  for (let n = 1; ; n += 1) {
    const id = SecretProviderId.make(n === 1 ? "bitwarden" : `bitwarden-${n}`);
    if (!existingIds.has(id)) return id;
  }
}

function serverUrlFromDraft(
  draft: BitwardenProviderDraft,
): Result.Result<string | undefined, string> {
  if (draft.region === "us") return Result.succeed(undefined);
  if (draft.region === "eu") return Result.succeed(BITWARDEN_EU_SERVER_URL);
  const serverUrl = normalizeServerUrl(draft.serverUrl);
  if (serverUrl.length === 0) return Result.fail("Enter your Bitwarden server's address.");
  return Result.mapError(decodeServerUrl(serverUrl), (error) => error.message);
}

/** The settings entry a draft adds or replaces, or every field that blocks it, one message each. */
export function bitwardenProviderFromDraft(
  draft: BitwardenProviderDraft,
  existingIds: ReadonlySet<string>,
  target: BitwardenProviderTarget,
): Result.Result<
  { readonly id: SecretProviderId; readonly config: SecretProviderConfig },
  BitwardenProviderDraftIssues
> {
  const issues: { -readonly [Field in keyof BitwardenProviderDraftIssues]: string } = {};

  const name = draft.name.trim();
  const label: Result.Result<string, string> =
    name.length === 0
      ? Result.fail("Enter a name.")
      : Result.mapError(decodeLabel(name), (error) => error.message);
  let id: SecretProviderId | undefined;
  if (Result.isFailure(label)) {
    issues.name = label.failure;
  } else if (target.mode === "edit") {
    id = target.id;
  } else {
    id = idFromName(label.success, existingIds);
    if (existingIds.has(id)) issues.name = "A secret provider with this name exists.";
  }

  const serverUrl = serverUrlFromDraft(draft);
  if (Result.isFailure(serverUrl)) issues.serverUrl = serverUrl.failure;

  // The server keeps a stored token only for the server it was saved for (settingsSecrets.ts).
  const saved = target.mode === "edit" ? readBitwardenProvider(target.provider) : undefined;
  const sameServer =
    Result.isSuccess(serverUrl) &&
    (saved?.serverUrl === undefined ? undefined : normalizeServerUrl(saved.serverUrl)) ===
      serverUrl.success;
  const typed = draft.accessToken.trim();
  let accessToken: string | undefined;
  if (typed.length > 0) {
    if (isBitwardenAccessTokenFormat(typed)) accessToken = typed;
    else {
      issues.accessToken =
        "This is not a machine account access token. Paste the one Bitwarden showed when you created it.";
    }
  } else if (target.mode === "edit" && saved?.tokenStored === true && sameServer) {
    // Sent back as the client was shown it, which keeps the stored token.
    accessToken = (target.provider.config as { readonly accessToken: string }).accessToken;
  } else {
    issues.accessToken =
      saved?.tokenStored === true
        ? "Enter the access token again: a stored token is only sent to the server it was saved for."
        : "Enter the machine account's access token.";
  }

  if (
    id === undefined ||
    Result.isFailure(label) ||
    Result.isFailure(serverUrl) ||
    accessToken === undefined ||
    Object.keys(issues).length > 0
  ) {
    return Result.fail(issues);
  }
  const config = {
    accessToken,
    ...(serverUrl.success === undefined ? {} : { serverUrl: serverUrl.success }),
  };
  if (!isConfig(config))
    return Result.fail({ accessToken: "Enter the machine account's access token." });
  return Result.succeed({
    id,
    config: { kind: BITWARDEN_SECRET_PROVIDER_KIND, label: label.success, config },
  });
}
