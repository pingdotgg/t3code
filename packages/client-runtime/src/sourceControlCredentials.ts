import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { type M, mSource, msg } from "gt-i18n";

import { deriveProviderSettingsFields } from "./providerSettingsForm.ts";
import {
  isBlankSecretDraft,
  type SecretRequestSource,
  type SecretSettingDraft,
  secretSettingDraft,
  secretSettingDraftValue,
} from "./secretRequest.ts";
import {
  readHostCredentialSettings,
  type SourceControlDefinition,
  sourceControlTokenKey,
} from "./sourceControlClients.ts";

type Settings = Pick<ServerSettings, "sourceControlHosts">;
type CredentialPatch = (latest: Settings) => ServerSettingsPatch;

/** One saved login detail of a forge, edited in its own form: a host's token, or a named field. */
export interface SourceControlCredential {
  readonly id: string;
  readonly label: string;
  readonly description: string | undefined;
  readonly placeholder: string | undefined;
  /** False for plain text, such as an account's email. */
  readonly secret: boolean;
  /** Only a reference or plain text; of a stored secret the client knows just that it is there. */
  readonly saved: string | SecretReference | undefined;
  readonly stored: boolean;
  /** An empty value clears it. Built from the settings as they are when it is sent. */
  readonly patch: (value: string | SecretReference) => CredentialPatch;
}

const savedParts = (value: unknown, secret: boolean) => ({
  saved: isSecretReference(value)
    ? value
    : !secret && typeof value === "string"
      ? value
      : undefined,
  stored: secret && typeof value === "string" && value !== "",
});

/** Where a token is saved, or why neither the saved key nor what was typed names a place for one. */
export function tokenTarget(
  { credentials, publicHost }: Pick<SourceControlDefinition, "credentials" | "publicHost">,
  savedKey: string | null,
  typed: string,
  resolve: M = mSource,
): { readonly target: string; readonly problem?: string } {
  const tokenKey = credentials?.tokenKey;
  const target =
    savedKey !== null
      ? // The server ignores an organization key written by hand in another form.
        tokenKey === undefined || tokenKey.normalize(savedKey) === savedKey
        ? savedKey
        : ""
      : typed.trim() === "" || credentials === undefined
        ? (publicHost ?? "")
        : sourceControlTokenKey(credentials, typed);
  if (target !== "") return { target };
  return {
    target,
    problem:
      tokenKey === undefined
        ? resolve(msg("Enter a host."))
        : resolve(msg`Not recognized. Try ${{ example: tokenKey.placeholder }}.`),
  };
}

export function hostTokenCredential(
  settings: Settings,
  definition: SourceControlDefinition,
  host: string,
  resolve: M = mSource,
): SourceControlCredential {
  const { tokens } = readHostCredentialSettings(settings, definition.kind);
  return {
    id: host,
    label: resolve(msg`${{ host: host || definition.label }} token`),
    description: undefined,
    placeholder: undefined,
    secret: true,
    ...savedParts(Object.hasOwn(tokens, host) ? tokens[host] : undefined, true),
    // The whole map; the other tokens' redaction markers keep their values.
    patch: (value) => (latest) => ({
      sourceControlHosts: {
        [definition.kind]: {
          tokens: {
            ...readHostCredentialSettings(latest, definition.kind).tokens,
            [host]: value,
          },
        },
      },
    }),
  };
}

/** The tokens saved for a forge's hosts, or the fields of one that names its own. */
export function sourceControlCredentials(
  settings: Settings,
  definition: SourceControlDefinition,
  resolve: M = mSource,
): ReadonlyArray<SourceControlCredential> {
  if (definition.credentials) {
    return Object.keys(readHostCredentialSettings(settings, definition.kind).tokens)
      .map((host) => hostTokenCredential(settings, definition, host, resolve))
      .filter(isCredentialSet);
  }
  if (!definition.settings) return [];
  const values: Readonly<Record<string, unknown>> =
    settings.sourceControlHosts[definition.kind] ?? {};
  return deriveProviderSettingsFields(
    { settingsSchema: definition.settings },
    undefined,
    resolve,
  ).map((field) => {
    const secret = field.control === "password";
    return {
      id: field.key,
      label: field.label,
      description: field.description,
      placeholder: field.placeholder,
      secret,
      ...savedParts(values[field.key], secret),
      patch: (value: string | SecretReference) => () => ({
        sourceControlHosts: { [definition.kind]: { [field.key]: value } },
      }),
    };
  });
}

export const isCredentialSet = ({ saved, stored }: SourceControlCredential): boolean =>
  stored || (saved !== undefined && saved !== "");

/** What a credential's row shows: never a secret, only where it comes from. */
export function credentialSummary(
  credential: SourceControlCredential,
  secretProviders: ServerSettings["secretProviders"],
  resolve: M = mSource,
): string {
  const { saved } = credential;
  if (isSecretReference(saved)) return secretProviders[saved.provider]?.label ?? saved.provider;
  if (credential.stored) return resolve(msg({ context: "a secret that is stored" })`Saved`);
  return saved || resolve(msg("Not set"));
}

export const credentialDraft = ({ saved, secret }: SourceControlCredential): SecretSettingDraft =>
  secret
    ? secretSettingDraft(saved)
    : { sourceId: null, text: typeof saved === "string" ? saved : "" };

/** What saving the form sends; `patch` is null when nothing was typed, which keeps what is stored. */
export function settleCredential(
  credential: SourceControlCredential,
  draft: SecretSettingDraft,
  sources: ReadonlyArray<SecretRequestSource>,
  /** Adding one needs a value, even where the host already has one. */
  adding: boolean,
  resolve: M = mSource,
): { readonly patch: CredentialPatch | null } | { readonly problem: string } {
  if (credential.secret && isBlankSecretDraft(draft)) {
    return isCredentialSet(credential) && !adding
      ? { patch: null }
      : { problem: resolve(msg("Enter a value.")) };
  }
  const value = secretSettingDraftValue(draft, sources);
  if (value === undefined) {
    return {
      problem:
        sources.find((source) => source.id === draft.sourceId)?.invalidReferenceMessage ??
        resolve(msg("Enter a valid secret reference.")),
    };
  }
  return { patch: credential.patch(typeof value === "string" ? value.trim() : value) };
}
