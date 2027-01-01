/**
 * The signed-in person's own account on the CabriCode cloud: the active organization, password,
 * two-factor authentication, sessions and keys of AI providers, and signing in through a provider in
 * the system browser.
 */
import {
  type CabriCodeAccountProviderCredential,
  CabriCodeAccountProviderCredentialUpsertInput,
  type CabriCodeAccountProviderKind,
  type CabriCodeOrgId,
  CabriCodeValidationError,
  RESERVED_PROVIDER_ENV_VAR,
} from "@t3tools/contracts/cabricodeCloud";
import { CabriCodeMfaChallenge } from "@t3tools/contracts/cabricodeSignIn";
import { pkceChallenge } from "@t3tools/shared/cabricodePkce";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg } from "gt-i18n";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { makeCloudClient, makeSignInClient, signedInTarget } from "./cabricodeCloudClient.ts";
import { createAtomCommandScheduler, createRuntimeCommand } from "./runtime.ts";

interface AccountTarget {
  readonly relayUrl: string;
  /** From `/api/auth/token`. The cloud refuses API keys and machine credentials here. */
  readonly sessionJwt: string;
}

const accountClient = (target: AccountTarget) =>
  makeCloudClient(target.relayUrl, target.sessionJwt).pipe(Effect.map(({ account }) => account));

const fetchActiveOrg = Effect.fn("account.fetchActiveOrg")(function* (target: AccountTarget) {
  return yield* (yield* accountClient(target)).getActiveOrg();
});

const setActiveOrg = Effect.fn("account.setActiveOrg")(function* (
  target: AccountTarget,
  organizationId: CabriCodeOrgId | null,
) {
  return yield* (yield* accountClient(target)).setActiveOrg({ payload: { organizationId } });
});

export const leaveOrg = Effect.fn("account.leaveOrg")(function* (
  target: AccountTarget,
  orgId: CabriCodeOrgId,
) {
  return yield* (yield* accountClient(target)).leaveOrg({ params: { orgId } });
});

export const changePassword = Effect.fn("account.changePassword")(function* (
  target: AccountTarget,
  input: { readonly currentPassword: string; readonly newPassword: string },
) {
  return yield* (yield* accountClient(target)).changePassword({
    payload: {
      currentPassword: Redacted.make(input.currentPassword),
      newPassword: Redacted.make(input.newPassword),
    },
  });
});

const listAccountSessions = Effect.fn("account.listSessions")(function* (target: AccountTarget) {
  return (yield* (yield* accountClient(target)).listSessions()).sessions;
});

export const revokeAccountSession = Effect.fn("account.revokeSession")(function* (
  target: AccountTarget,
  sessionId: string,
) {
  return yield* (yield* accountClient(target)).revokeSession({ params: { sessionId } });
});

const mfaClient = (target: AccountTarget) =>
  makeSignInClient(target.relayUrl, target.sessionJwt).pipe(
    Effect.map(({ mfaAccount }) => mfaAccount),
  );

const fetchMfaStatus = Effect.fn("account.fetchMfaStatus")(function* (target: AccountTarget) {
  return yield* (yield* mfaClient(target)).status();
});

const setupMfa = Effect.fn("account.setupMfa")(function* (
  target: AccountTarget,
  currentPassword: string,
) {
  return yield* (yield* mfaClient(target)).setup({
    payload: { currentPassword: Redacted.make(currentPassword) },
  });
});

const verifyMfa = Effect.fn("account.verifyMfa")(function* (target: AccountTarget, code: string) {
  return yield* (yield* mfaClient(target)).verify({ payload: { code: Redacted.make(code) } });
});

const disableMfa = Effect.fn("account.disableMfa")(function* (
  target: AccountTarget,
  input: { readonly currentPassword: string; readonly code: string },
) {
  return yield* (yield* mfaClient(target)).disable({
    payload: {
      currentPassword: Redacted.make(input.currentPassword),
      code: Redacted.make(input.code),
    },
  });
});

const regenerateBackupCodes = Effect.fn("account.regenerateBackupCodes")(function* (
  target: AccountTarget,
  code: string,
) {
  return yield* (yield* mfaClient(target)).regenerateBackupCodes({
    payload: { code: Redacted.make(code) },
  });
});

const listProviderCredentials = Effect.fn("account.listProviderCredentials")(function* (
  target: AccountTarget,
) {
  return (yield* (yield* accountClient(target)).listProviderCredentials()).credentials;
});

/** Replaces the credential of the same environment variable, if there is one. */
const saveProviderCredential = Effect.fn("account.saveProviderCredential")(function* (
  target: AccountTarget,
  payload: CabriCodeAccountProviderCredentialUpsertInput,
) {
  return yield* (yield* accountClient(target)).saveProviderCredential({ payload });
});

const deleteProviderCredential = Effect.fn("account.deleteProviderCredential")(function* (
  target: AccountTarget,
  credentialId: string,
) {
  yield* (yield* accountClient(target)).deleteProviderCredential({ params: { credentialId } });
});

/** Needs no session: the sign-in page asks. */
export const fetchSsoProviders = Effect.fn("account.fetchSsoProviders")(function* (
  relayUrl: string,
) {
  const client = yield* makeCloudClient(relayUrl, null);
  return (yield* client.ssoDiscovery.list()).providers;
});

/** The account of whoever is signed in, and the ways to change it. */
export function createAccountAtoms<R, E>(
  runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>,
  options: { readonly label: string; readonly relayUrl: () => string },
) {
  const { label, relayUrl } = options;
  const activeOrgAtom = runtime
    .atom((get) =>
      signedInTarget(relayUrl(), get(managedRelaySessionAtom)).pipe(Effect.flatMap(fetchActiveOrg)),
    )
    .pipe(Atom.withLabel(`${label}:active-org`));
  const sessionsAtom = runtime
    .atom((get) =>
      signedInTarget(relayUrl(), get(managedRelaySessionAtom)).pipe(
        Effect.flatMap(listAccountSessions),
      ),
    )
    .pipe(Atom.withLabel(`${label}:account-sessions`));
  const mfaStatusAtom = runtime
    .atom((get) =>
      signedInTarget(relayUrl(), get(managedRelaySessionAtom)).pipe(Effect.flatMap(fetchMfaStatus)),
    )
    .pipe(Atom.withLabel(`${label}:mfa-status`));
  const providerCredentialsAtom = runtime
    .atom((get) =>
      signedInTarget(relayUrl(), get(managedRelaySessionAtom)).pipe(
        Effect.flatMap(listProviderCredentials),
      ),
    )
    .pipe(Atom.withLabel(`${label}:provider-credentials`));
  const ssoProvidersAtom = runtime
    .atom(() => fetchSsoProviders(relayUrl()))
    .pipe(Atom.withLabel(`${label}:sso-providers`));

  const scheduler = createAtomCommandScheduler();
  const command = <W, A, E2>(
    name: string,
    changed: Atom.Atom<unknown>,
    execute: (target: AccountTarget, input: W) => Effect.Effect<A, E2, HttpClient.HttpClient>,
  ) =>
    createRuntimeCommand(runtime, {
      label: `${label}:${name}`,
      scheduler,
      // Two quick choices of an organization must arrive in the order they were made.
      concurrency: { mode: "serial", key: () => "account" },
      execute: (input: W, registry: AtomRegistry.AtomRegistry) =>
        signedInTarget(relayUrl(), registry.get(managedRelaySessionAtom)).pipe(
          Effect.flatMap((target) => execute(target, input)),
          Effect.tap(() => Effect.sync(() => registry.refresh(changed))),
        ),
    });

  return {
    activeOrgAtom,
    sessionsAtom,
    mfaStatusAtom,
    providerCredentialsAtom,
    ssoProvidersAtom,
    setActiveOrg: command("set-active-org", activeOrgAtom, setActiveOrg),
    leaveOrg: command("leave-org", activeOrgAtom, leaveOrg),
    changePassword: command("change-password", sessionsAtom, changePassword),
    revokeSession: command("revoke-session", sessionsAtom, revokeAccountSession),
    setupMfa: command("setup-mfa", mfaStatusAtom, setupMfa),
    verifyMfa: command("verify-mfa", mfaStatusAtom, verifyMfa),
    disableMfa: command("disable-mfa", mfaStatusAtom, disableMfa),
    regenerateBackupCodes: command("regenerate-backup-codes", mfaStatusAtom, regenerateBackupCodes),
    saveProviderCredential: command(
      "save-provider-credential",
      providerCredentialsAtom,
      saveProviderCredential,
    ),
    deleteProviderCredential: command(
      "delete-provider-credential",
      providerCredentialsAtom,
      deleteProviderCredential,
    ),
  };
}

/** In the order to offer them. Without an `envVarName`, the person names the variable. */
export const PROVIDER_CREDENTIAL_PRESETS: Readonly<
  Record<
    CabriCodeAccountProviderKind,
    { readonly name: string; readonly envVarName: string | null }
  >
> = {
  anthropic: { name: "Anthropic", envVarName: "ANTHROPIC_API_KEY" },
  openai: { name: "OpenAI", envVarName: "OPENAI_API_KEY" },
  google: { name: "Google Gemini", envVarName: "GEMINI_API_KEY" },
  openrouter: { name: "OpenRouter", envVarName: "OPENROUTER_API_KEY" },
  custom: { name: msg("Custom"), envVarName: null },
};

export const PROVIDER_CREDENTIAL_KINDS = Object.keys(
  PROVIDER_CREDENTIAL_PRESETS,
) as ReadonlyArray<CabriCodeAccountProviderKind>;

/** Only "Custom" has a translation: the others are product names. */
export const providerCredentialName = (provider: CabriCodeAccountProviderKind, m: M): string => {
  const { name, envVarName } = PROVIDER_CREDENTIAL_PRESETS[provider];
  return envVarName === null ? m(name) : name;
};

/** What a form holds. Keep the secret nowhere else, and drop it once it is saved. */
export interface ProviderCredentialDraft {
  readonly provider: CabriCodeAccountProviderKind;
  readonly label: string;
  readonly envVarName: string;
  readonly secret: string;
}

const savedEnvVarName = (draft: Pick<ProviderCredentialDraft, "envVarName">) =>
  draft.envVarName.trim().toUpperCase();

/** The saved credential that the draft would replace. */
export const replacedProviderCredential = (
  saved: ReadonlyArray<CabriCodeAccountProviderCredential>,
  draft: Pick<ProviderCredentialDraft, "envVarName">,
): CabriCodeAccountProviderCredential | undefined =>
  saved.find(({ envVarName }) => envVarName === savedEnvVarName(draft));

/** An empty form for a provider. A key that is there already keeps its label. */
export function newProviderCredentialDraft(
  provider: CabriCodeAccountProviderKind,
  saved: ReadonlyArray<CabriCodeAccountProviderCredential>,
): ProviderCredentialDraft {
  const { name, envVarName } = PROVIDER_CREDENTIAL_PRESETS[provider];
  if (envVarName === null) return { provider, label: "", envVarName: "", secret: "" };
  const label = replacedProviderCredential(saved, { envVarName })?.label ?? name;
  return { provider, label, envVarName, secret: "" };
}

const { fields } = CabriCodeAccountProviderCredentialUpsertInput;
const isLabel = Schema.is(fields.label);
const isEnvVarName = Schema.is(fields.envVarName);
const isSecret = Schema.is(fields.secret);

/** The draft as the cloud takes it. Throws what is wrong with it, in the person's language. */
export function readProviderCredentialDraft(
  draft: ProviderCredentialDraft,
  m: M,
): CabriCodeAccountProviderCredentialUpsertInput {
  const label = draft.label.trim();
  const envVarName = savedEnvVarName(draft);
  const secret = Redacted.make(draft.secret);
  const problem = !isLabel(label)
    ? msg("Enter a label of at most 80 characters.")
    : !isEnvVarName(envVarName)
      ? msg(
          "Enter an environment variable name of 2 to 64 letters, digits and underscores that starts with a letter.",
        )
      : RESERVED_PROVIDER_ENV_VAR.test(envVarName)
        ? msg("This environment variable name is reserved. Enter a different one.")
        : /[\r\n\0]/.test(draft.secret)
          ? msg("Enter the key on a single line.")
          : !isSecret(secret)
            ? msg("Enter a key of at most 4,096 characters.")
            : null;
  if (problem !== null) throw new CabriCodeValidationError({ detail: m(problem) });
  return { provider: draft.provider, label, envVarName, secret };
}

const isMfaChallenge = Schema.is(CabriCodeMfaChallenge);

/** The token to send with a code when a right password was not enough to sign in, or null. */
export const readMfaChallenge = (answer: unknown): string | null =>
  isMfaChallenge(answer) ? answer.challengeToken : null;

/** What the cloud refuses a sign-in with, by the `code` of its answer. */
export const SIGN_IN_REFUSALS: Readonly<Record<string, string>> = {
  INVALID_MFA_CODE: msg("That code is not correct, or was used already."),
  MFA_CHALLENGE_EXPIRED: msg(
    "This sign-in took too long or had too many wrong codes. Start it again.",
  ),
  MFA_RATE_LIMITED: msg("Too many codes were tried. Wait 15 minutes, then sign in again."),
  SSO_REQUIRED: msg("Your organization requires single sign-on. Use its button to sign in."),
};

/** What a sign-in in the system browser is bound to. Keep it in memory until the app is reopened. */
export interface NativeSignIn {
  readonly state: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
}

/** `randomBytes` must be cryptographically secure. React Native has no `crypto` of its own. */
export function createNativeSignIn(randomBytes: (length: number) => Uint8Array): NativeSignIn {
  const codeVerifier = Base64Url.encode(randomBytes(32));
  return {
    state: Base64Url.encode(randomBytes(16)),
    codeVerifier,
    codeChallenge: pkceChallenge(codeVerifier),
  };
}

/**
 * The web app's sign-in page, as the desktop app opens it. With `providerId` the page goes straight
 * to that provider. The code it returns is exchanged at `/api/auth/electron/token`.
 */
export function buildNativeSignInUrl(input: {
  readonly appUrl: string;
  readonly scheme: string;
  readonly signIn: Pick<NativeSignIn, "state" | "codeChallenge">;
  readonly providerId?: string;
}): string {
  const url = new URL("/sign-in", input.appUrl);
  url.search = new URLSearchParams({
    client_id: "electron",
    scheme: input.scheme,
    state: input.signIn.state,
    code_challenge: input.signIn.codeChallenge,
    code_challenge_method: "S256",
    ...(input.providerId === undefined ? {} : { provider: input.providerId }),
  }).toString();
  return url.toString();
}

const CallbackToken = Schema.fromJsonString(
  Schema.Struct({ identifier: Schema.NonEmptyString, state: Schema.NonEmptyString }),
);
const encodeCallbackToken = Schema.encodeSync(CallbackToken);
const decodeCallbackToken = Schema.decodeUnknownOption(CallbackToken);

// Compared as text: React Native's `URL` does not parse every custom scheme.
const callbackPrefix = (scheme: string) => `${scheme}://auth/callback#token=`;

export const buildNativeSignInCallbackUrl = (input: {
  readonly scheme: string;
  readonly code: string;
  readonly state: string;
}): string =>
  callbackPrefix(input.scheme) +
  Base64Url.encode(encodeCallbackToken({ identifier: input.code, state: input.state }));

/** The one-time code, or null unless the link answers the sign-in that `state` started. */
export function parseNativeSignInCallbackUrl(
  value: string,
  expected: { readonly scheme: string; readonly state: string },
): string | null {
  const prefix = callbackPrefix(expected.scheme);
  if (!value.startsWith(prefix)) return null;
  const token = Base64Url.decodeString(value.slice(prefix.length)).pipe(
    Result.getOrElse(() => ""),
    decodeCallbackToken,
    Option.getOrNull,
  );
  return token?.state === expected.state ? token.identifier : null;
}
