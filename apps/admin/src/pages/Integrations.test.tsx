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

import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { createToken, revokeToken, TokenFields } from "../components/integrations/ComplianceTokens";
import { MintKeys, revokeMintKey, rotateMintKey } from "../components/integrations/MintKeys";
import { SecretNotice } from "../components/integrations/SecretNotice";
import { Deliveries, replayDelivery } from "../components/integrations/WebhookDeliveries";
import {
  createWebhook,
  deleteWebhook,
  testWebhook,
  updateWebhook,
  withPreset,
} from "../components/integrations/Webhooks";
import { IntegrationsPage } from "./Integrations";

const WEBHOOKS = "/v1/admin/webhooks";
const TOKENS = "/v1/admin/tokens";
const org = (id: string, name: string, suspendedAt: string | null = null) => ({
  id,
  name,
  slug: id,
  createdAt: AT,
  memberCount: 1,
  environmentCount: 0,
  suspendedAt,
  suspendedReason: null,
});
const orgs = () =>
  Response.json({ orgs: [org("org_acme", "Acme"), org("org_globex", "Globex", AT)] });
const webhook = {
  id: "wh_1",
  orgId: "org_acme",
  name: "SIEM",
  url: "https://siem.example.test/in",
  events: ["member.*", "session.created"],
  enabled: true,
  failureCount: 0,
  lastDeliveredAt: AT,
  lastError: null,
  createdByUserId: "user_ada",
  createdAt: AT,
  updatedAt: AT,
};
const token = {
  id: "tok_1",
  orgId: "org_acme",
  name: "Auditor",
  tokenPrefix: "cabri_adm_abcd1234",
  scopes: ["audit:read"],
  expiresAt: null as string | null,
  lastUsedAt: null,
  revokedAt: null as string | null,
  createdByUserId: "user_ada",
  createdAt: AT,
};
const delivery = {
  id: "del_1",
  webhookId: "wh_1",
  auditLogId: "evt_1",
  eventAction: "member.removed",
  status: "failed",
  attemptCount: 5,
  responseStatus: 503,
  lastError: "HTTP 503: try later",
  nextAttemptAt: AT,
  deliveredAt: null,
  createdAt: AT,
};
const nothing = {
  "GET /v1/admin/orgs": orgs,
  [`GET ${WEBHOOKS}`]: () => Response.json({ webhooks: [] }),
  [`GET ${TOKENS}`]: () => Response.json({ tokens: [] }),
};

describe("webhooks", () => {
  it("are listed for the chosen organization, with how they are doing", async () => {
    const cloud = fakeCloud({
      ...asOrgAdmin,
      ...nothing,
      [`GET ${WEBHOOKS}`]: () =>
        Response.json({
          webhooks: [
            webhook,
            { ...webhook, id: "wh_2", name: "Broken", failureCount: 7 },
            { ...webhook, id: "wh_3", name: "Off", orgId: null, enabled: false, failureCount: 3 },
          ],
        }),
    });
    const html = await (await openPage("/integrations?org=org_acme", IntegrationsPage)).html();
    expect(cloud.to(`GET ${WEBHOOKS}`)[0]?.query).toEqual({ orgId: "org_acme" });
    expect(cloud.to(`GET ${TOKENS}`)[0]?.query).toEqual({ orgId: "org_acme" });
    expect(html).toContain('href="/integrations"');
    for (const shown of ["Active", "Failing", "Disabled", "Whole instance", "member.*"]) {
      expect(html).toContain(shown);
    }
    for (const action of ["Test SIEM", "Deliveries of SIEM", "Edit SIEM", "Delete SIEM"]) {
      expect(buttonTag(html, action), action).toBeDefined();
    }
  });

  it("are added, changed, tested and deleted as typed", async () => {
    const at = `${WEBHOOKS}/wh_1`;
    const cloud = fakeCloud({
      [`POST ${WEBHOOKS}`]: () => Response.json({ webhook, secret: "whsec_once" }),
      [`PATCH ${at}`]: () => Response.json(webhook),
      [`POST ${at}/test`]: () =>
        Response.json({ ok: false, statusCode: null, error: "timed out", deliveryId: "del_2" }),
      [`DELETE ${at}`]: () => Response.json({ deleted: true }),
    });
    const typed = { name: " SIEM ", url: webhook.url, events: "member.*, session.created" };
    const sent = { name: "SIEM", url: webhook.url, events: webhook.events };
    const created = await createWebhook(formOf({ ...typed, orgId: "org_acme", enabled: "on" }));
    expect(created.secret).toBe("whsec_once");
    await createWebhook(formOf({ ...typed, orgId: "" }));
    expect(cloud.to(`POST ${WEBHOOKS}`).map(({ body }) => body)).toEqual([
      { ...sent, orgId: "org_acme", enabled: true },
      { ...sent, orgId: null, enabled: false },
    ]);
    await updateWebhook("wh_1", formOf(typed));
    expect(cloud.to(`PATCH ${at}`)[0]?.body).toEqual({ ...sent, enabled: false });
    expect(await testWebhook("wh_1")).toMatchObject({ ok: false, error: "timed out" });
    await deleteWebhook("wh_1");
    expect(cloud.to(`DELETE ${at}`)).toHaveLength(1);
  });

  it("adds the budget alerts to the events that were typed", () => {
    const alerts = "analytics.budget_warning, analytics.budget_exceeded";
    const { events } = webhook;
    const typed = withPreset(events.join(","), alerts.split(", "));
    expect(typed).toBe(`${events.join(", ")}, ${alerts}`);
    expect(withPreset(typed, alerts.split(", "))).toBe(typed);
    expect(withPreset("*", alerts.split(", "))).toBe(alerts);
    expect(withPreset(typed, ["*"])).toBe("*");
  });

  it("show what became of each delivery, and send one again", async () => {
    const at = `${WEBHOOKS}/wh_1/deliveries`;
    fakeCloud({
      ...asSuperadmin,
      ...nothing,
      [`GET ${at}`]: () =>
        Response.json({
          items: [
            delivery,
            { ...delivery, id: "del_2", status: "delivered", responseStatus: 204, lastError: null },
          ],
          nextCursor: "next",
        }),
      [`POST ${at}/del_1/replay`]: () =>
        refusal("CabriCodeConflictError", 409, "The webhook is off."),
    });
    const html = await (
      await openPage("/integrations", () => <Deliveries webhookId="wh_1" />)
    ).html();
    for (const shown of ["Failed", "HTTP 503: try later", "Delivered", "HTTP 204", "Load more"]) {
      expect(html).toContain(shown);
    }
    expect(buttonTag(html, "Replay member.removed")).toBeDefined();
    await expect(replayDelivery("wh_1", "del_1")).rejects.toThrow("The webhook is off.");
  });
});

describe("compliance tokens", () => {
  it("say whether they still work", async () => {
    fakeCloud({
      ...asSuperadmin,
      ...nothing,
      [`GET ${TOKENS}`]: () =>
        Response.json({
          tokens: [
            token,
            { ...token, id: "tok_2", name: "Old", expiresAt: "2020-01-01T00:00:00.000Z" },
            { ...token, id: "tok_3", name: "Gone", revokedAt: AT },
          ],
        }),
    });
    const html = await (await openPage("/integrations", IntegrationsPage)).html();
    for (const shown of ["cabri_adm_abcd1234…", "Active", "Expired", "Revoked"]) {
      expect(html).toContain(shown);
    }
    expect(buttonTag(html, "Revoke Auditor")).toBeDefined();
    expect(buttonTag(html, "Revoke Gone")).toBeUndefined();
  });

  it("are created with what was ticked, and need something ticked", async () => {
    const cloud = fakeCloud({
      [`POST ${TOKENS}`]: () => Response.json({ adminToken: token, token: "cabri_adm_once" }),
      [`DELETE ${TOKENS}/tok_1`]: () => Response.json({ ...token, revokedAt: AT }),
    });
    const typed = { name: "Auditor", orgId: "", expiresInDays: "30" };
    await expect(createToken(formOf(typed))).rejects.toThrow("Choose at least one");
    expect(cloud.calls).toEqual([]);
    const scopes = ["audit:read", "members:read"];
    expect((await createToken(formOf({ ...typed, scopes }))).token).toBe("cabri_adm_once");
    await createToken(formOf({ ...typed, orgId: "org_acme", scopes, expiresInDays: "" }));
    expect(cloud.to(`POST ${TOKENS}`).map(({ body }) => body)).toEqual([
      { orgId: null, name: "Auditor", scopes, expiresInDays: 30 },
      { orgId: "org_acme", name: "Auditor", scopes, expiresInDays: null },
    ]);
    expect((await revokeToken("tok_1")).revokedAt).toBe(AT);
  });

  it("offer the whole instance to a superadmin alone", async () => {
    fakeCloud({ ...asOrgAdmin, ...nothing });
    const asAdmin = await (await openPage("/integrations", TokenFields)).html();
    expect(asAdmin).not.toContain("Whole instance");
    fakeCloud({ ...asSuperadmin, ...nothing });
    expect(await (await openPage("/integrations", TokenFields)).html()).toContain("Whole instance");
  });
});

it("shows a new secret to copy, and says it is the only time", () => {
  const html = renderToString(
    <SecretNotice
      shown={{ label: "Signing secret of SIEM", secret: "whsec_once" }}
      hint="Keep it."
      onDismiss={() => {}}
    />,
  );
  expect(html).toContain('role="alert"');
  expect(html).toContain('value="whsec_once"');
  expect(html).toContain("not shown again");
});

describe("mint keys", () => {
  const PATH = "/v1/admin/instance/mint-keys";
  const key = (keyId: string, status: string) => ({
    keyId,
    status,
    publicKeyPem: "-----BEGIN PUBLIC KEY-----",
    keyFingerprint: `print-${keyId}`,
    createdAt: AT,
    retiredAt: status === "active" ? null : AT,
    revokedAt: status === "revoked" ? AT : null,
  });

  it("have a tab for superadmins alone", async () => {
    const tabs = async (admin: typeof asOrgAdmin) => {
      fakeCloud({ ...admin, ...nothing });
      return (await openPage("/integrations", IntegrationsPage)).html();
    };
    expect(await tabs(asSuperadmin)).toMatch(/role="tab"[^>]*>Mint keys</u);
    expect(await tabs(asOrgAdmin)).not.toContain("Mint keys");
  });

  it("are rotated, and revoked only while they retire", async () => {
    let keys = [key("old", "active")];
    const list = () => Response.json({ keys });
    const cloud = fakeCloud({
      ...asSuperadmin,
      [`GET ${PATH}`]: list,
      [`POST ${PATH}/rotate`]: () => {
        keys = [key("new", "active"), key("old", "retiring")];
        return list();
      },
      [`DELETE ${PATH}/old`]: () => {
        keys = [key("new", "active"), key("old", "revoked")];
        return list();
      },
      [`DELETE ${PATH}/new`]: () =>
        refusal("CabriCodeConflictError", 409, "This key signs for the cloud."),
    });
    const page = await openPage("/integrations", MintKeys);
    const before = await page.html();
    expect(before).toContain("print-old");
    expect(buttonTag(before, "Rotate mint key")).toBeDefined();
    expect(before).not.toContain("Revoke key");

    await page.mutate(rotateMintKey);
    const rotated = await page.html();
    for (const shown of ["Active", "Retiring"]) expect(rotated).toContain(shown);
    expect(rotated.match(/aria-label="Revoke key [^"]*"/gu)).toEqual([
      'aria-label="Revoke key print-old"',
    ]);

    await page.mutate(() => revokeMintKey("old"));
    const revoked = await page.html();
    expect(revoked).toContain("Revoked");
    expect(revoked).not.toContain("Revoke key");
    expect(cloud.to(`DELETE ${PATH}/old`)).toHaveLength(1);
    await expect(revokeMintKey("new")).rejects.toThrow("This key signs for the cloud.");
  });
});
