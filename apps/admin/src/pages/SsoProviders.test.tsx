import {
  asOrgAdmin,
  asSuperadmin,
  AT,
  buttonTag,
  fakeCloud,
  formOf,
  openPage,
  refusal,
} from "../testkit/admin";

import { CabriCodeAdminSsoProvider } from "@t3tools/contracts/cabricodeAdmin";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { createScimToken, revokeScimToken } from "../components/sso/ScimTokens";
import {
  createProvider,
  deleteProvider,
  ProviderFields,
  setProviderEnabled,
  SsoProvidersPage,
  updateProvider,
} from "./SsoProviders";

const decodeProvider = Schema.decodeUnknownSync(CabriCodeAdminSsoProvider);
const LIST = "GET /v1/admin/sso-providers";
const ENTRA = "/v1/admin/sso-providers/acme-entra";
const provider = {
  providerId: "acme-entra",
  kind: "oidc",
  displayName: "Acme Entra",
  issuer: "https://login.example.test/acme/v2.0",
  clientId: "client-1",
  hasClientSecret: true,
  scopes: ["openid", "email"],
  domains: ["acme.test"],
  trustEmailClaim: true,
  autoProvisionOrgId: null,
  defaultRole: "member",
  enabled: true,
  enforceSso: true,
  groupClaim: "groups",
  groupMappings: [{ groupName: "Engineering", orgId: "org_acme", role: "member" }],
  createdAt: AT,
  updatedAt: AT,
};
const typed = {
  displayName: " Acme Entra ",
  clientId: "client-1",
  scopes: "openid, email,profile, email",
  domains: "Acme.test, ,acme.example",
  autoProvisionOrgId: "org_acme",
  defaultRole: "admin",
  groupClaim: " roles ",
  mappedGroup: [" Engineering ", "Leads"],
  mappedOrgId: ["org_acme", "org_globex"],
  mappedRole: ["viewer", "admin"],
};
const settings = {
  displayName: "Acme Entra",
  clientId: "client-1",
  scopes: ["openid", "email", "profile"],
  domains: ["acme.test", "acme.example"],
  trustEmailClaim: false,
  autoProvisionOrgId: "org_acme",
  defaultRole: "admin",
  enabled: false,
  enforceSso: false,
  groupClaim: "roles",
  groupMappings: [
    { groupName: "Engineering", orgId: "org_acme", role: "viewer" },
    { groupName: "Leads", orgId: "org_globex", role: "admin" },
  ],
};
const TOKENS = "/v1/admin/scim-tokens";
const scimBaseUrl = "https://cloud.example.test/v1/scim/v2";
const token = {
  id: "tok_1",
  orgId: "org_acme",
  name: "Okta",
  tokenPrefix: "cabri_scim_abcd1234",
  lastUsedAt: null,
  revokedAt: null as string | null,
  createdByUserId: "user_ada",
  createdAt: AT,
};
const noTokens = { [`GET ${TOKENS}`]: () => Response.json({ tokens: [], scimBaseUrl }) };

describe("single sign-on providers", () => {
  it("are kept from an org admin", async () => {
    const cloud = fakeCloud({ ...asOrgAdmin, ...noTokens });
    const html = await (await openPage("/sso", SsoProvidersPage)).html();
    expect(html).toContain('href="/sso"');
    expect(html).not.toContain("OIDC providers");
    expect(html).toContain("Create SCIM token");
    expect(cloud.to(LIST)).toEqual([]);
  });

  it("are added, disabled and deleted", async () => {
    let providers: ReadonlyArray<unknown> = [];
    const cloud = fakeCloud({
      ...asSuperadmin,
      ...noTokens,
      [LIST]: () => Response.json({ providers }),
      "POST /v1/admin/sso-providers": () => {
        providers = [provider];
        return Response.json(provider);
      },
      [`PATCH ${ENTRA}`]: ({ body }) => {
        const changed = { ...provider, ...(body as object) };
        providers = [changed];
        return Response.json(changed);
      },
      [`DELETE ${ENTRA}`]: () => {
        providers = [];
        return Response.json({ deleted: true });
      },
    });
    const page = await openPage("/sso", SsoProvidersPage);
    const empty = await page.html();
    expect(empty).toContain("Single sign-on covers this dashboard");
    expect(empty).toContain("No provider yet.");

    await page.mutate(() =>
      createProvider(
        formOf({
          ...typed,
          providerId: "acme-entra",
          issuer: provider.issuer,
          clientSecret: "s3cret",
          trustEmailClaim: "on",
          enabled: "on",
          enforceSso: "on",
        }),
      ),
    );
    expect(cloud.to("POST /v1/admin/sso-providers")[0]?.body).toEqual({
      ...settings,
      providerId: "acme-entra",
      issuer: provider.issuer,
      clientSecret: "s3cret",
      trustEmailClaim: true,
      enabled: true,
      enforceSso: true,
    });
    const listed = await page.html();
    expect(listed).toContain("Secret set");
    expect(listed).toContain("Trusts unverified email");
    expect(listed).toContain("SSO enforced");
    expect(listed).toContain("1 group mapping");
    expect(buttonTag(listed, "Disable Acme Entra")).toBeDefined();

    await page.mutate(() => setProviderEnabled("acme-entra", false));
    expect(cloud.to(`PATCH ${ENTRA}`)[0]?.body).toEqual({ enabled: false });
    expect(buttonTag(await page.html(), "Enable Acme Entra")).toBeDefined();

    await page.mutate(() => deleteProvider("acme-entra"));
    expect(await page.html()).toContain("No provider yet.");
  });

  it("keep their secret unless a new one is typed", async () => {
    const cloud = fakeCloud({ [`PATCH ${ENTRA}`]: () => Response.json(provider) });
    await updateProvider("acme-entra", formOf({ ...typed, clientSecret: "" }));
    await updateProvider("acme-entra", formOf({ ...typed, clientSecret: "n3w" }));
    expect(cloud.to(`PATCH ${ENTRA}`).map(({ body }) => body)).toEqual([
      settings,
      { ...settings, clientSecret: "n3w" },
    ]);
  });

  it("cannot be edited into another provider, and say nothing of the stored secret", async () => {
    fakeCloud(asSuperadmin);
    const html = await (
      await openPage("/sso", () => <ProviderFields provider={decodeProvider(provider)} />)
    ).html();
    const input = (name: string) =>
      html.match(/<input[^>]*>/gu)?.find((tag) => tag.includes(`name="${name}"`)) ?? "";
    expect(input("providerId")).toContain("disabled=");
    expect(input("issuer")).toContain("disabled=");
    expect(input("clientSecret")).toContain('type="password"');
    expect(input("clientSecret")).not.toMatch(/ (value="[^"]|required=)/u);
    expect(html).toContain("leave blank to keep it");
  });
});

describe("SCIM tokens", () => {
  it("are kept from an org's admin who does not own it", async () => {
    fakeCloud({
      ...asOrgAdmin,
      [`GET ${TOKENS}`]: () =>
        refusal(
          "CabriCodeForbiddenError",
          403,
          "Only an owner can manage the organization's owners.",
        ),
    });
    const html = await (await openPage("/sso", SsoProvidersPage)).html();
    expect(html).toContain("owners can manage its SCIM tokens");
    expect(html).not.toContain("Create SCIM token");
  });

  it("are listed for the chosen organization, with where to send them", async () => {
    const cloud = fakeCloud({
      ...asOrgAdmin,
      [`GET ${TOKENS}`]: () =>
        Response.json({
          tokens: [token, { ...token, id: "tok_2", name: "Gone", revokedAt: AT }],
          scimBaseUrl,
        }),
    });
    const html = await (await openPage("/sso?org=org_acme", SsoProvidersPage)).html();
    expect(cloud.to(`GET ${TOKENS}`)[0]?.query).toEqual({ orgId: "org_acme" });
    for (const shown of [scimBaseUrl, "cabri_scim_abcd1234…", "Active", "Revoked", "Never"]) {
      expect(html).toContain(shown);
    }
    expect(buttonTag(html, "Revoke Okta")).toBeDefined();
    expect(buttonTag(html, "Revoke Gone")).toBeUndefined();
  });

  it("are created for an organization or the instance, and revoked", async () => {
    const cloud = fakeCloud({
      [`POST ${TOKENS}`]: () => Response.json({ token, secret: "cabri_scim_once", scimBaseUrl }),
      [`DELETE ${TOKENS}/tok_1`]: () => Response.json({ ...token, revokedAt: AT }),
    });
    const created = await createScimToken(formOf({ name: " Okta ", orgId: "org_acme" }));
    expect(created.secret).toBe("cabri_scim_once");
    await createScimToken(formOf({ name: "Okta", orgId: "" }));
    expect(cloud.to(`POST ${TOKENS}`).map(({ body }) => body)).toEqual([
      { orgId: "org_acme", name: "Okta" },
      { orgId: null, name: "Okta" },
    ]);
    expect((await revokeScimToken("tok_1")).revokedAt).toBe(AT);
  });
});
