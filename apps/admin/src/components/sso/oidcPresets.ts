/** What each identity provider needs that differs from the defaults of the form. */
export interface OidcPreset {
  readonly id: string;
  readonly name: string;
  /** What is in braces is for the superadmin to replace. The form refuses them. */
  readonly issuer: string;
  readonly scopes: ReadonlyArray<string>;
  readonly groupClaim: string;
  readonly trustEmailClaim: boolean;
  readonly tips: ReadonlyArray<string>;
}

const SCOPES = ["openid", "email", "profile"];

export const OIDC_PRESETS: ReadonlyArray<OidcPreset> = [
  {
    id: "okta",
    name: "Okta",
    issuer: "https://{your-domain}.okta.com",
    scopes: [...SCOPES, "groups"],
    groupClaim: "groups",
    trustEmailClaim: false,
    tips: [
      "Applications → Create App Integration → OIDC, Web Application. Paste the redirect URI as the sign-in redirect URI.",
      "To send groups, open the app's Sign On tab and add a groups claim filter named “groups” that matches regex .*",
      "The issuer is your Okta address, without “-admin” and without a path.",
    ],
  },
  {
    id: "entra",
    name: "Microsoft Entra ID",
    issuer: "https://login.microsoftonline.com/{tenant-id}/v2.0",
    scopes: SCOPES,
    groupClaim: "groups",
    trustEmailClaim: true,
    tips: [
      "App registrations → New registration, for this organizational directory only. Add the redirect URI as a Web platform.",
      "Copy the client secret's Value, not its Secret ID, when you create it: Entra shows it once.",
      "Under Token configuration add the optional claim “email”, and a groups claim to map groups. It sends their object IDs, not their names.",
    ],
  },
  {
    id: "google",
    name: "Google Workspace",
    issuer: "https://accounts.google.com",
    scopes: SCOPES,
    groupClaim: "groups",
    trustEmailClaim: false,
    tips: [
      "In Google Cloud, create an OAuth client ID of type Web application, and add the redirect URI to it.",
      "Set the consent screen's audience to Internal, so that only your Workspace can use it.",
      "Google does not send groups. Use SCIM, or the organization below, to add people.",
    ],
  },
  {
    id: "keycloak",
    name: "Keycloak",
    issuer: "https://{your-host}/realms/{realm}",
    scopes: SCOPES,
    groupClaim: "groups",
    trustEmailClaim: false,
    tips: [
      "Create an OpenID Connect client with Client authentication on, and paste the redirect URI as a valid redirect URI.",
      "To send groups, add a Group Membership mapper to the client's dedicated scope, with “groups” as the claim name and Full group path off.",
      "People need a verified email address in Keycloak.",
    ],
  },
  {
    id: "authentik",
    name: "Authentik",
    issuer: "https://{your-host}/application/o/{application-slug}/",
    scopes: SCOPES,
    groupClaim: "groups",
    trustEmailClaim: false,
    tips: [
      "Create an OAuth2/OpenID provider with a confidential client and a signing key, and paste the redirect URI with strict matching.",
      "Keep the slash at the end of the issuer. The profile scope already sends groups by name.",
      "If sign-ins fail because the address is not verified, change the email scope mapping to say that it is.",
    ],
  },
];
