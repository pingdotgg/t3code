import {
  asOrgAdmin,
  asSuperadmin,
  AT,
  buttonTag,
  fakeCloud,
  formOf,
  openPage,
} from "../testkit/admin";

import { CabriCodeAdminSsoProvider } from "@t3tools/contracts/cabricodeAdmin";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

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
};

describe("single sign-on providers", () => {
  it("are kept from an org admin", async () => {
    const cloud = fakeCloud(asOrgAdmin);
    const html = await (await openPage("/sso", SsoProvidersPage)).html();
    expect(html).not.toContain('href="/sso"');
    expect(html).toContain("Only a superadmin can manage sign-in providers.");
    expect(cloud.to(LIST)).toEqual([]);
  });

  it("are added, disabled and deleted", async () => {
    let providers: ReadonlyArray<unknown> = [];
    const cloud = fakeCloud({
      ...asSuperadmin,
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
    expect(empty).toContain("This dashboard only takes a password");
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
    });
    const listed = await page.html();
    expect(listed).toContain("Secret set");
    expect(listed).toContain("Trusts unverified email");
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
