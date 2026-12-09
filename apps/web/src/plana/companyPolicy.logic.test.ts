import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  policyDraftSettings,
  withHiddenSetting,
  withPolicyValues,
} from "../components/settings/managedPolicyEdit.logic";
import {
  deleteCompanySecret,
  fetchCompanyPolicy,
  saveCompanySecret,
  policyDocumentProblem,
  saveCompanyPolicy,
  settingForKey,
} from "./companyPolicy.logic";

describe("editing the company policy from Settings rows", () => {
  it("writes row changes into the policy, keeping locks, and reads them back", () => {
    const start: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Acme Fastigheter",
      clientSettings: { toolCallVisibility: { value: "zen", locked: true } },
    };
    const edited = withHiddenSetting(
      withPolicyValues(
        start,
        {
          toolCallVisibility: "hideAll",
          enableAgentBrowserAccess: false,
          // Not something an admin manages: dropped.
          favorites: [],
        },
        settingForKey,
      ),
      "chatWidth",
      true,
    );
    expect(edited.clientSettings).toEqual({
      toolCallVisibility: { value: "hideAll", locked: true },
    });
    expect(edited.settings).toEqual({ enableAgentBrowserAccess: { value: false, locked: false } });
    expect(edited.ui?.hiddenSettings).toEqual(["chatWidth"]);
    expect(policyDocumentProblem(edited)).toBeUndefined();

    const settings = policyDraftSettings(edited);
    expect(settings.toolCallVisibility).toBe("hideAll");
    expect(settings.enableAgentBrowserAccess).toBe(false);
  });

  it("writes sidebarRowLayout into the policy and leaves unmapped fontSizeInterface out", () => {
    const start: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Acme Fastigheter",
      clientSettings: {
        sidebarRowLayout: { value: { top: ["title"], hidden: ["branch"] }, locked: true },
      },
    };
    const edited = withPolicyValues(
      start,
      {
        sidebarRowLayout: { top: ["title", "spacer", "time"], hidden: ["branch"] },
        fontSizeInterface: 16,
      },
      settingForKey,
    );
    expect(edited.clientSettings?.sidebarRowLayout).toEqual({
      value: { top: ["title", "spacer", "time"], hidden: ["branch"] },
      locked: true,
    });
    expect(edited.clientSettings?.fontSizeInterface).toBeUndefined();
    expect(policyDocumentProblem(edited)).toBeUndefined();
    expect(policyDraftSettings(edited).sidebarRowLayout).toEqual({
      top: ["title", "spacer", "time"],
      hidden: ["branch"],
    });
  });
});

describe("control plane auth", () => {
  const conn = {
    apiUrl: "https://policy.plana.test",
    orgId: "org_genova",
    getBearerToken: () => Promise.resolve("clerk-jwt"),
  };

  it("sends the signed-in admin's Clerk token for the organization", async () => {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    vi.stubGlobal("fetch", (url: URL | string, init?: RequestInit) => {
      requests.push({
        url: String(url),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    try {
      const result = await deleteCompanySecret(conn, "API_KEY");
      expect(result.ok).toBe(false);
      expect(requests).toEqual([
        {
          url: "https://policy.plana.test/v1/orgs/org_genova/secrets?name=API_KEY",
          authorization: "Bearer clerk-jwt",
        },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("round-trips policy versions and encodes conditional saves and secrets through the API", async () => {
    const document: ManagedPolicyDocument = { schemaVersion: 1, organization: "Acme" };
    const connection = { ...conn, orgId: "org/with space" };
    const metadata = {
      id: "s1",
      orgId: connection.orgId,
      name: "API_KEY",
      kind: "encrypted",
      providerRef: null,
      keyVersion: 1,
      updatedBy: "admin",
      updatedAt: "2026-01-01",
    };
    const headers = { etag: '"v3"', "x-policy-version": "3", "cache-control": "no-store" };
    const requests: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", (url: URL, init: RequestInit) => {
      requests.push({ url: String(url), init });
      const body = url.pathname.endsWith("/policy")
        ? init.method === "PUT"
          ? {
              orgId: connection.orgId,
              version: 3,
              etag: headers.etag,
              document,
              updatedBy: "admin",
              updatedAt: "2026-01-01",
            }
          : document
        : url.pathname.endsWith("/audit")
          ? { entries: [] }
          : init.method === "PUT"
            ? { secret: metadata }
            : { secrets: [metadata] };
      return Promise.resolve(Response.json(body, { headers }));
    });
    try {
      expect(await fetchCompanyPolicy(connection)).toEqual({
        ok: true,
        document,
        etag: headers.etag,
        version: 3,
        secrets: [metadata],
        auditEntries: [],
      });
      expect(await saveCompanyPolicy({ conn: connection, document, etag: headers.etag })).toEqual({
        ok: true,
      });
      expect(
        await saveCompanySecret(connection, {
          name: "API_KEY",
          kind: "encrypted",
          value: "secret value",
        }),
      ).toEqual({ ok: true });
      expect(
        await saveCompanySecret(connection, {
          name: "REF",
          kind: "reference",
          provider: " onepassword ",
          reference: " op://Vault/Item/key ",
        }),
      ).toEqual({ ok: true });
      for (const { url, init } of requests) {
        expect(url).toContain("/v1/orgs/org%2Fwith%20space/");
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer clerk-jwt");
        expect(new Headers(init.headers).get("x-actor")).toBe("plana-admin-ui");
        expect(init.redirect).toBe("error");
      }
      const writes = requests.filter(({ init }) => init.method === "PUT");
      expect(new Headers(writes[0]!.init.headers).get("if-match")).toBe(headers.etag);
      expect(JSON.parse(String(writes[0]!.init.body))).toEqual(document);
      expect(JSON.parse(String(writes[1]!.init.body))).toEqual({
        name: "API_KEY",
        kind: "encrypted",
        value: "secret value",
      });
      expect(JSON.parse(String(writes[2]!.init.body))).toEqual({
        name: "REF",
        kind: "reference",
        providerRef: { provider: "onepassword", reference: "op://Vault/Item/key" },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns clear failure messages for 412, 403, and 500 policy saves", async () => {
    const document: ManagedPolicyDocument = { schemaVersion: 1, organization: "Acme" };
    const responses = [
      new Response(JSON.stringify({ error: "Precondition failed" }), { status: 412 }),
      new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
      new Response("Internal Server Error", { status: 500 }),
      Response.json({ error: "  Invalid policy limit  " }, { status: 400 }),
      new Response("Unauthorized", { status: 401 }),
    ];
    vi.stubGlobal("fetch", () => Promise.resolve(responses.shift()!));
    try {
      const conflict = await saveCompanyPolicy({ conn, document, etag: '"v1"' });
      expect(conflict).toEqual({
        ok: false,
        conflict: true,
        error: "Someone saved the policy after you opened it. Reload to see their version.",
      });

      const forbidden = await saveCompanyPolicy({ conn, document, etag: '"v1"' });
      expect(forbidden).toEqual({
        ok: false,
        error: "You don't have permission to save this organization's policy.",
      });

      const serverError = await saveCompanyPolicy({ conn, document, etag: '"v1"' });
      expect(serverError).toEqual({
        ok: false,
        error: "The policy service answered HTTP 500.",
      });
      expect(await saveCompanyPolicy({ conn, document, etag: '"v1"' })).toEqual({
        ok: false,
        error: "Invalid policy limit",
      });
      expect(await saveCompanyPolicy({ conn, document, etag: '"v1"' })).toEqual({
        ok: false,
        error: "Sign in again to save this organization's policy.",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
