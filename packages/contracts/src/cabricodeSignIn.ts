/**
 * Contract of how people prove who they are to the CabriCode cloud: the second factor of accounts
 * with a password, and SAML 2.0 identity providers.
 */
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  CabriCodeAdminAuth,
  CabriCodeSsoEmailDomain,
  CabriCodeSsoGroupMapping,
  CabriCodeSsoMappedRole,
} from "./cabricodeAdmin.ts";
import {
  CabriCodeAuthError,
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeRateLimitError,
  CabriCodeSessionAuth,
  CabriCodeValidationError,
} from "./cabricodeCloud.ts";

// Two-factor authentication

export const CabriCodeMfaStatus = Schema.Struct({
  enabled: Schema.Boolean,
  verifiedAt: Schema.NullOr(IsoDateTime),
  remainingBackupCodes: NonNegativeInt,
  /** Names of the person's orgs that ask for it. */
  requiredByOrgs: Schema.Array(Schema.String),
});
export type CabriCodeMfaStatus = typeof CabriCodeMfaStatus.Type;

const CurrentPassword = Schema.RedactedFromValue(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
);
/** Six digits of the authenticator app. People type spaces into it. */
const TotpCode = Schema.RedactedFromValue(
  Schema.String.check(Schema.isMaxLength(16), Schema.isPattern(/^\s*\d{3}\s?\d{3}\s*$/)),
);
/** Those, or a backup code such as `ABCD-EFGH`. */
const TotpOrBackupCode = Schema.RedactedFromValue(
  Schema.String.check(Schema.isMinLength(6), Schema.isMaxLength(32)),
);

export const CabriCodeMfaSetupInput = Schema.Struct({
  /** Needed by an account that has a password. */
  currentPassword: Schema.optionalKey(CurrentPassword),
});
export type CabriCodeMfaSetupInput = typeof CabriCodeMfaSetupInput.Type;

/** Shown once. The secret counts only after a code from it was verified. */
export const CabriCodeMfaSetup = Schema.Struct({
  secret: TrimmedNonEmptyString,
  otpauthUri: TrimmedNonEmptyString,
});
export type CabriCodeMfaSetup = typeof CabriCodeMfaSetup.Type;

export const CabriCodeMfaVerifyInput = Schema.Struct({ code: TotpCode });
export type CabriCodeMfaVerifyInput = typeof CabriCodeMfaVerifyInput.Type;

export const CabriCodeMfaDisableInput = Schema.Struct({
  currentPassword: Schema.optionalKey(CurrentPassword),
  code: TotpOrBackupCode,
});
export type CabriCodeMfaDisableInput = typeof CabriCodeMfaDisableInput.Type;

/** Shown once: only their hashes are kept. */
export const CabriCodeMfaBackupCodes = Schema.Struct({
  backupCodes: Schema.Array(TrimmedNonEmptyString),
});
export type CabriCodeMfaBackupCodes = typeof CabriCodeMfaBackupCodes.Type;

const MfaErrors = [
  CabriCodeForbiddenError,
  CabriCodeConflictError,
  CabriCodeValidationError,
  CabriCodeRateLimitError,
] as const;

/** No org refuses these, or nobody could set up what the org asks for. */
const MfaAccountGroup = HttpApiGroup.make("mfaAccount")
  .add(
    HttpApiEndpoint.get("status", "/v1/account/mfa", { success: CabriCodeMfaStatus }),
    HttpApiEndpoint.post("setup", "/v1/account/mfa/setup", {
      payload: CabriCodeMfaSetupInput,
      success: CabriCodeMfaSetup,
      error: MfaErrors,
    }),
    HttpApiEndpoint.post("verify", "/v1/account/mfa/verify", {
      payload: CabriCodeMfaVerifyInput,
      success: CabriCodeMfaBackupCodes,
      error: MfaErrors,
    }),
    HttpApiEndpoint.post("disable", "/v1/account/mfa/disable", {
      payload: CabriCodeMfaDisableInput,
      success: HttpApiSchema.NoContent,
      error: MfaErrors,
    }),
    HttpApiEndpoint.post("regenerateBackupCodes", "/v1/account/mfa/backup-codes", {
      payload: CabriCodeMfaVerifyInput,
      success: CabriCodeMfaBackupCodes,
      error: MfaErrors,
    }),
  )
  .middleware(CabriCodeSessionAuth);

/** What `/api/auth/sign-in/email` answers, without a session, when a code is needed as well. */
export const CabriCodeMfaChallenge = Schema.Struct({
  mfaRequired: Schema.Literal(true),
  challengeToken: TrimmedNonEmptyString,
});
export type CabriCodeMfaChallenge = typeof CabriCodeMfaChallenge.Type;

/** Answers like `/api/auth/sign-in/email`, with its cookie and `set-auth-token` header. */
export const CABRICODE_MFA_COMPLETE_PATH = "/v1/auth/mfa/complete";

const MfaSignInGroup = HttpApiGroup.make("mfaSignIn").add(
  HttpApiEndpoint.post("complete", CABRICODE_MFA_COMPLETE_PATH, {
    success: Schema.Struct({ token: Schema.String, user: Schema.Unknown }),
    error: [CabriCodeAuthError, CabriCodeRateLimitError],
  }),
);

const Errors = [CabriCodeForbiddenError, CabriCodeNotFoundError, CabriCodeValidationError] as const;
const GuardedErrors = [...Errors, CabriCodeConflictError] as const;

const MfaAdminGroup = HttpApiGroup.make("mfaAdmin")
  .add(
    // Also signs the person out everywhere.
    HttpApiEndpoint.post("reset", "/v1/admin/users/:userId/reset-mfa", {
      params: { userId: TrimmedNonEmptyString },
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

// SAML 2.0

export const CabriCodeSamlProviderId = Schema.String.check(
  Schema.isPattern(/^(?!credential$)[a-z0-9][a-z0-9-]{1,47}$/),
);
export type CabriCodeSamlProviderId = typeof CabriCodeSamlProviderId.Type;

/** What to enter at the identity provider. */
export const cabricodeSamlAddresses = (publicOrigin: string, providerId: string) => {
  const base = `${publicOrigin}/v1/auth/saml/${providerId}`;
  return { spEntityId: `${base}/metadata`, metadataUrl: `${base}/metadata`, acsUrl: `${base}/acs` };
};

const Name = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const SamlProviderSettings = {
  displayName: Name,
  /** The identity provider's own name for itself, compared as it is. */
  entityId: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
  /** Takes the browser there. Plain HTTP is for a provider on the developer's own machine. */
  ssoUrl: Schema.String.check(
    Schema.isMaxLength(2_048),
    Schema.isPattern(
      /^(?:https:\/\/[^\s/?#@]+|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)(?:[/?][^\s#]*)?$/,
    ),
  ),
  certificatePem: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
  domains: Schema.Array(CabriCodeSsoEmailDomain).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(50),
  ),
};
const SamlProviderOptions = {
  /** The attribute that lists someone's groups. */
  groupAttribute: Schema.optional(
    Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  ),
  autoProvisionOrgId: Schema.optional(Schema.NullOr(CabriCodeOrgId)),
  defaultRole: Schema.optional(CabriCodeSsoMappedRole),
  enforceSso: Schema.optional(Schema.Boolean),
  enabled: Schema.optional(Schema.Boolean),
  /** All of them: what is left out is removed. */
  groupMappings: Schema.optional(
    Schema.Array(CabriCodeSsoGroupMapping).check(Schema.isMaxLength(200)),
  ),
};

export const CabriCodeAdminSamlProvider = Schema.Struct({
  providerId: CabriCodeSamlProviderId,
  displayName: Schema.String,
  entityId: Schema.String,
  ssoUrl: Schema.String,
  certificatePem: Schema.String,
  certificateExpiresAt: IsoDateTime,
  domains: Schema.Array(Schema.String),
  groupAttribute: Schema.NullOr(Schema.String),
  autoProvisionOrgId: Schema.NullOr(CabriCodeOrgId),
  defaultRole: CabriCodeSsoMappedRole,
  enforceSso: Schema.Boolean,
  enabled: Schema.Boolean,
  groupMappings: Schema.Array(CabriCodeSsoGroupMapping),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeAdminSamlProvider = typeof CabriCodeAdminSamlProvider.Type;

export const CabriCodeAdminSamlProviderCreateInput = Schema.Struct({
  providerId: CabriCodeSamlProviderId,
  ...SamlProviderSettings,
  ...SamlProviderOptions,
});
export type CabriCodeAdminSamlProviderCreateInput =
  typeof CabriCodeAdminSamlProviderCreateInput.Type;

/**
 * The id and entity id never change: linked accounts are only known by them, so another identity
 * provider could sign in as anyone who used the first.
 */
export const CabriCodeAdminSamlProviderUpdateInput = Schema.Struct({
  displayName: Schema.optional(SamlProviderSettings.displayName),
  ssoUrl: Schema.optional(SamlProviderSettings.ssoUrl),
  certificatePem: Schema.optional(SamlProviderSettings.certificatePem),
  domains: Schema.optional(SamlProviderSettings.domains),
  ...SamlProviderOptions,
});
export type CabriCodeAdminSamlProviderUpdateInput =
  typeof CabriCodeAdminSamlProviderUpdateInput.Type;

const SamlParams = { providerId: CabriCodeSamlProviderId };

const SamlAdminGroup = HttpApiGroup.make("samlAdmin")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/saml-providers", {
      success: Schema.Struct({ providers: Schema.Array(CabriCodeAdminSamlProvider) }),
      error: Errors,
    }),
    HttpApiEndpoint.post("create", "/v1/admin/saml-providers", {
      payload: CabriCodeAdminSamlProviderCreateInput,
      success: CabriCodeAdminSamlProvider,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.patch("update", "/v1/admin/saml-providers/:providerId", {
      params: SamlParams,
      payload: CabriCodeAdminSamlProviderUpdateInput,
      success: CabriCodeAdminSamlProvider,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("delete", "/v1/admin/saml-providers/:providerId", {
      params: SamlParams,
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

/** For browsers and identity providers. `login` and `acs` answer with redirects. */
const SamlPublicGroup = HttpApiGroup.make("samlPublic").add(
  HttpApiEndpoint.get("metadata", "/v1/auth/saml/:providerId/metadata", {
    params: { providerId: Schema.String },
    success: Schema.String.pipe(
      HttpApiSchema.asText({ contentType: "application/samlmetadata+xml" }),
    ),
    error: CabriCodeNotFoundError,
  }),
  HttpApiEndpoint.get("login", "/v1/auth/saml/:providerId/login", {
    params: { providerId: Schema.String },
    query: {
      /** Where the browser ends up: a page of the web app or of the dashboard. */
      returnTo: Schema.optional(Schema.String),
      /** The same when it fails, with an `error` in its query. */
      errorReturnTo: Schema.optional(Schema.String),
      /** For a dashboard on a hostname of its own, which trades a code for its session. */
      adminReturnOrigin: Schema.optional(Schema.String),
      codeChallenge: Schema.optional(Schema.String),
    },
    success: HttpApiSchema.Empty(302),
  }),
  HttpApiEndpoint.post("acs", "/v1/auth/saml/:providerId/acs", {
    params: { providerId: Schema.String },
    success: HttpApiSchema.Empty(302),
    error: [CabriCodeAuthError, CabriCodeRateLimitError],
  }),
);

export class CabriCodeSignInApi extends HttpApi.make("CabriCodeSignInApi")
  .add(MfaAccountGroup)
  .add(MfaSignInGroup)
  .add(MfaAdminGroup)
  .add(SamlAdminGroup)
  .add(SamlPublicGroup) {}
