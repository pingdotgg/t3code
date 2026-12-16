import { mSource, msg } from "gt-react-native";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  isSecretReference,
  SecretProviderId,
  SecretProviderLabel,
  type SecretProviderConfig,
  type ServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Bitwarden from "@t3tools/secret-provider-bitwarden/shared/definition";
import * as OnePassword from "@t3tools/secret-provider-onepassword/shared/definition";
import { parseUrl } from "@t3tools/shared/url";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { MessageResolver } from "../../../i18n/messages";

// The secret providers a server reads agent variables from, as the web's Secrets settings add and
// edit them (SecretProviderDialog.logic.ts, BitwardenSecretProvider.logic.ts).

type SecretProviders = ServerSettings["secretProviders"];

export const ONE_PASSWORD_KIND = OnePassword.definition.kind;
export const BITWARDEN_KIND = Bitwarden.definition.kind;
export const ONE_PASSWORD_LABEL = OnePassword.definition.label;
export const BITWARDEN_LABEL = Bitwarden.definition.label;

const decodeId = Schema.decodeOption(SecretProviderId);
const isLabel = Schema.is(SecretProviderLabel);
const decodeOnePassword = Schema.decodeUnknownOption(OnePassword.OnePasswordSecretProviderConfig);
const isAccount = Schema.is(OnePassword.OnePasswordAccount);
const isServerUrl = Schema.is(Bitwarden.BitwardenServerUrl);
const isBitwardenConfig = Schema.is(Bitwarden.BitwardenSecretsManagerConfig);

/**
 * Whether the server offers secret providers: turned on by its feature flag, as the web's Secrets
 * page is, and new enough to save them (an older server drops the settings key).
 */
export function secretProvidersOnServer(
  config: Pick<ServerConfig, "featureFlags" | "secretProviderSettings">,
): "on" | "off" | "outdated" {
  if (!hasFeatureFlag(config, "secretProviders")) return "off";
  return config.secretProviderSettings === true ? "on" : "outdated";
}

/** Which form edits a provider; kinds this app has no form for, or configs that no longer decode, are only removed. */
export type SecretProviderForm = "one_password" | "bitwarden" | "unsupported";

export function secretProviderForm(provider: SecretProviderConfig): SecretProviderForm {
  if (provider.kind === BITWARDEN_KIND) return "bitwarden";
  if (provider.kind === ONE_PASSWORD_KIND && Option.isSome(decodeOnePassword(provider.config))) {
    return "one_password";
  }
  return "unsupported";
}

/**
 * What a client knows of a Bitwarden provider: whether a token is stored, never the token, which
 * reaches clients only as the server's placeholder.
 */
function readBitwarden(provider: SecretProviderConfig) {
  const config = Predicate.isObject(provider.config)
    ? (provider.config as Readonly<Record<string, unknown>>)
    : {};
  return {
    tokenStored: typeof config.accessToken === "string" && config.accessToken.length > 0,
    serverUrl: typeof config.serverUrl === "string" ? config.serverUrl : undefined,
  };
}

/** Bitwarden's US cloud is what `bws` reads from when no server is set. */
export type BitwardenRegion = "us" | "eu" | "self-hosted";

const normalizeServerUrl = (value: string) => value.trim().replace(/\/+$/, "");

const regionOf = (serverUrl: string | undefined): BitwardenRegion =>
  serverUrl === undefined
    ? "us"
    : normalizeServerUrl(serverUrl) === Bitwarden.BITWARDEN_EU_SERVER_URL
      ? "eu"
      : "self-hosted";

function bitwardenServerLabel(serverUrl: string | undefined, resolve: MessageResolver): string {
  const region = regionOf(serverUrl);
  if (region === "us") return resolve(msg("US cloud"));
  if (region === "eu") return resolve(msg("EU cloud"));
  return parseUrl(serverUrl ?? "")?.host ?? serverUrl ?? "";
}

export interface SecretProviderRow {
  readonly id: SecretProviderId;
  readonly label: string;
  readonly form: SecretProviderForm;
  readonly detail: string;
  /** A Bitwarden provider with no token reads nothing until one is added. */
  readonly tokenMissing: boolean;
}

export function secretProviderRows(
  providers: SecretProviders,
  resolve: MessageResolver = mSource,
): SecretProviderRow[] {
  return (Object.entries(providers) as Array<[SecretProviderId, SecretProviderConfig]>).map(
    ([id, provider]) => {
      const form = secretProviderForm(provider);
      const bitwarden = form === "bitwarden" ? readBitwarden(provider) : undefined;
      return {
        id,
        label: provider.label,
        form,
        detail:
          form === "one_password"
            ? OnePassword.definition.label
            : bitwarden !== undefined
              ? `${Bitwarden.definition.label} · ${bitwardenServerLabel(bitwarden.serverUrl, resolve)}`
              : resolve(msg`Unsupported provider (${{ kind: provider.kind }})`),
        tokenMissing: bitwarden !== undefined && !bitwarden.tokenStored,
      };
    },
  );
}

export type SecretProviderTarget =
  | { readonly mode: "add" }
  | {
      readonly mode: "edit";
      readonly id: SecretProviderId;
      readonly config: SecretProviderConfig;
    };

export type SecretProviderPlan<Issues> =
  | { readonly kind: "ok"; readonly id: SecretProviderId; readonly config: SecretProviderConfig }
  | { readonly kind: "invalid"; readonly issues: Issues };

/** Stable and readable in settings.json, so re-adding a provider under the same name restores its uses. */
function idFromName(
  name: string,
  existingIds: ReadonlySet<string>,
  fallback: string,
): SecretProviderId {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  const fromName = Option.getOrNull(decodeId(slug));
  if (fromName !== null) return fromName;
  // Names with no Latin letter or digit (Cyrillic, CJK) take the first free generic id.
  for (let n = 1; ; n += 1) {
    const id = SecretProviderId.make(n === 1 ? fallback : `${fallback}-${n}`);
    if (!existingIds.has(id)) return id;
  }
}

/** The provider's label and id, or why the name cannot be saved. */
function planName(
  name: string,
  existingIds: ReadonlySet<string>,
  target: SecretProviderTarget,
  fallbackId: string,
  resolve: MessageResolver,
): { readonly label: string; readonly id: SecretProviderId } | { readonly issue: string } {
  const label = name.trim();
  if (label.length === 0) return { issue: resolve(msg("Enter a name.")) };
  if (!isLabel(label)) return { issue: resolve(msg("Use at most 64 characters.")) };
  if (target.mode === "edit") return { label, id: target.id };
  const id = idFromName(label, existingIds, fallbackId);
  if (existingIds.has(id))
    return { issue: resolve(msg("A secret provider with this name exists.")) };
  return { label, id };
}

export interface OnePasswordDraft {
  readonly name: string;
  readonly account: string;
}

export function onePasswordDraft(provider: SecretProviderConfig | undefined): OnePasswordDraft {
  const decoded = provider === undefined ? undefined : decodeOnePassword(provider.config);
  return {
    name: provider?.label ?? "",
    account: decoded !== undefined && Option.isSome(decoded) ? decoded.value.account : "",
  };
}

export function planOnePassword(
  draft: OnePasswordDraft,
  existingIds: ReadonlySet<string>,
  target: SecretProviderTarget,
  resolve: MessageResolver = mSource,
): SecretProviderPlan<{ readonly name?: string; readonly account?: string }> {
  const name = planName(draft.name, existingIds, target, "one-password", resolve);
  const account = draft.account.trim();
  const accountIssue =
    account.length === 0
      ? resolve(msg("Enter the 1Password account."))
      : isAccount(account)
        ? undefined
        : resolve(
            msg("1Password account must be a shorthand, sign-in address, or ID with no spaces."),
          );
  if ("issue" in name || accountIssue !== undefined) {
    return {
      kind: "invalid",
      issues: {
        ...("issue" in name ? { name: name.issue } : {}),
        ...(accountIssue === undefined ? {} : { account: accountIssue }),
      },
    };
  }
  return {
    kind: "ok",
    id: name.id,
    config: { kind: ONE_PASSWORD_KIND, label: name.label, config: { account } },
  };
}

export interface BitwardenDraft {
  readonly name: string;
  readonly region: BitwardenRegion;
  /** A self-hosted server's address. */
  readonly serverUrl: string;
  /** A token typed into the form. Left empty on an edit, the stored one is kept. */
  readonly accessToken: string;
}

export function bitwardenDraft(provider: SecretProviderConfig | undefined): BitwardenDraft {
  const serverUrl = provider === undefined ? undefined : readBitwarden(provider).serverUrl;
  const region = regionOf(serverUrl);
  return {
    name: provider?.label ?? "",
    region,
    serverUrl: region === "self-hosted" ? (serverUrl ?? "") : "",
    accessToken: "",
  };
}

export function bitwardenTokenStored(provider: SecretProviderConfig | undefined): boolean {
  return provider !== undefined && readBitwarden(provider).tokenStored;
}

/** Whether saving `draft` would send a stored token's provider to another server, which drops the token. */
export function bitwardenServerChanged(
  draft: BitwardenDraft,
  provider: SecretProviderConfig,
): boolean {
  const saved = readBitwarden(provider);
  if (!saved.tokenStored) return false;
  const region = regionOf(saved.serverUrl);
  if (draft.region !== region) return true;
  return (
    region === "self-hosted" &&
    normalizeServerUrl(draft.serverUrl) !== normalizeServerUrl(saved.serverUrl ?? "")
  );
}

function planServerUrl(
  draft: BitwardenDraft,
  resolve: MessageResolver,
): { readonly serverUrl: string | undefined } | { readonly issue: string } {
  if (draft.region === "us") return { serverUrl: undefined };
  if (draft.region === "eu") return { serverUrl: Bitwarden.BITWARDEN_EU_SERVER_URL };
  const serverUrl = normalizeServerUrl(draft.serverUrl);
  if (serverUrl.length === 0)
    return { issue: resolve(msg("Enter your Bitwarden server's address.")) };
  if (!isServerUrl(serverUrl)) {
    return {
      issue: resolve(
        msg`Bitwarden server URL must be an https:// address, such as ${{ example: Bitwarden.BITWARDEN_EU_SERVER_URL }}.`,
      ),
    };
  }
  return { serverUrl };
}

export function planBitwarden(
  draft: BitwardenDraft,
  existingIds: ReadonlySet<string>,
  target: SecretProviderTarget,
  resolve: MessageResolver = mSource,
): SecretProviderPlan<{
  readonly name?: string;
  readonly serverUrl?: string;
  readonly accessToken?: string;
}> {
  const name = planName(draft.name, existingIds, target, "bitwarden", resolve);
  const server = planServerUrl(draft, resolve);
  // The server keeps a stored token only for the server it was saved for (secretProviderSecrets.ts).
  const saved = target.mode === "edit" ? readBitwarden(target.config) : undefined;
  const sameServer =
    "serverUrl" in server &&
    (saved?.serverUrl === undefined ? undefined : normalizeServerUrl(saved.serverUrl)) ===
      server.serverUrl;
  const typed = draft.accessToken.trim();
  let accessToken: string | undefined;
  let tokenIssue: string | undefined;
  if (typed.length > 0) {
    if (Bitwarden.isBitwardenAccessTokenFormat(typed)) accessToken = typed;
    else {
      tokenIssue = resolve(
        msg(
          "This is not a machine account access token. Paste the one Bitwarden showed when you created it.",
        ),
      );
    }
  } else if (target.mode === "edit" && saved?.tokenStored === true && sameServer) {
    // Sent back as this phone was shown it, which keeps the stored token.
    accessToken = (target.config.config as { readonly accessToken: string }).accessToken;
  } else {
    tokenIssue =
      saved?.tokenStored === true
        ? resolve(
            msg(
              "Enter the access token again: a stored token is only sent to the server it was saved for.",
            ),
          )
        : resolve(msg("Enter the machine account's access token."));
  }
  const config =
    accessToken === undefined || !("serverUrl" in server)
      ? undefined
      : {
          accessToken,
          ...(server.serverUrl === undefined ? {} : { serverUrl: server.serverUrl }),
        };
  if (config !== undefined && !isBitwardenConfig(config)) {
    tokenIssue = resolve(msg("Enter the machine account's access token."));
  }
  if ("issue" in name || "issue" in server || tokenIssue !== undefined || config === undefined) {
    return {
      kind: "invalid",
      issues: {
        ...("issue" in name ? { name: name.issue } : {}),
        ...("issue" in server ? { serverUrl: server.issue } : {}),
        ...(tokenIssue === undefined ? {} : { accessToken: tokenIssue }),
      },
    };
  }
  return { kind: "ok", id: name.id, config: { kind: BITWARDEN_KIND, label: name.label, config } };
}

function countReferences(value: unknown, id: string): number {
  if (value === null || typeof value !== "object") return 0;
  if (isSecretReference(value)) return value.provider === id ? 1 : 0;
  let count = 0;
  for (const entry of Object.values(value)) count += countReferences(entry, id);
  return count;
}

/**
 * What reads from provider `id`, which the server unsets when it is removed: the agent variables
 * by name, and how many other settings (voice keys, text generators and the like).
 */
export function secretProviderUses(
  settings: ServerSettings,
  id: string,
): { readonly variables: ReadonlyArray<string>; readonly others: number } {
  const variables = Object.entries(settings.providerInstances).flatMap(([instanceId, instance]) => {
    const owner =
      instance.displayName?.trim() || providerClients.get(instance.driver)?.label || instanceId;
    return (instance.environment ?? []).flatMap((variable) =>
      isSecretReference(variable.value) && variable.value.provider === id
        ? [`${owner} · ${variable.name}`]
        : [],
    );
  });
  return { variables, others: countReferences(settings, id) - variables.length };
}
