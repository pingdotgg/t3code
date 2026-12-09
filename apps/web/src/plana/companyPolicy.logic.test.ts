import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  policyDraftSettings,
  withHiddenSetting,
  withPolicyValues,
} from "../components/settings/managedPolicyEdit.logic";
import {
  fetchCompanyPolicy,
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

  it("validates limits.providers for unknown drivers and duplicate env var names", () => {
    expect(
      policyDocumentProblem({
        schemaVersion: 1,
        organization: "Acme",
        limits: {
          providers: {
            allowedDrivers: [ProviderDriverKind.make("not-a-driver")],
          },
        },
      }),
    ).toContain("not a known provider");

    expect(
      policyDocumentProblem({
        schemaVersion: 1,
        organization: "Acme",
        limits: {
          providers: {
            instances: {
              [ProviderDriverKind.make("not-a-driver")]: { locked: true },
            },
          },
        },
      }),
    ).toContain("not a known provider");

    expect(
      policyDocumentProblem({
        schemaVersion: 1,
        organization: "Acme",
        limits: {
          providers: {
            instances: {
              [ProviderDriverKind.make("claudeAgent")]: {
                locked: true,
                environment: [
                  { name: "HTTPS_PROXY", value: "https://a.example" },
                  { name: "https_proxy", value: "https://b.example" },
                ],
              },
            },
          },
        },
      }),
    ).toContain("repeats a variable");
  });
});

describe("control plane auth", () => {
  const conn = {
    apiUrl: "https://policy.plana.test",
    orgId: "org_genova",
    getBearerToken: () => Promise.resolve("clerk-jwt"),
  };

  it("round-trips policy versions and encodes conditional saves without content-type on GET", async () => {
    const document: ManagedPolicyDocument = { schemaVersion: 1, organization: "Acme" };
    const connection = { ...conn, orgId: "org/with space" };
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
        : { entries: [] };
      return Promise.resolve(Response.json(body, { headers }));
    });
    try {
      expect(await fetchCompanyPolicy(connection)).toEqual({
        ok: true,
        document,
        etag: headers.etag,
        version: 3,
        auditEntries: [],
      });
      expect(await saveCompanyPolicy({ conn: connection, document, etag: headers.etag })).toEqual({
        ok: true,
      });
      for (const { url, init } of requests) {
        expect(url).toContain("/v1/orgs/org%2Fwith%20space/");
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer clerk-jwt");
        expect(new Headers(init.headers).get("x-actor")).toBe("plana-admin-ui");
        expect(init.redirect).toBe("error");
      }
      const reads = requests.filter(({ init }) => (init.method ?? "GET") === "GET");
      for (const { init } of reads) {
        expect(new Headers(init.headers).get("content-type")).toBeNull();
      }
      const writes = requests.filter(({ init }) => init.method === "PUT");
      expect(writes).toHaveLength(1);
      expect(new Headers(writes[0]!.init.headers).get("if-match")).toBe(headers.etag);
      expect(JSON.parse(String(writes[0]!.init.body))).toEqual(document);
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
