import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  policyDraftSettings,
  withHiddenSetting,
  withPolicyValues,
} from "../components/settings/managedPolicyEdit.logic";
import {
  deleteCompanySecret,
  policyDocumentProblem,
  saveCompanyPolicy,
  settingForKey,
  settingForRow,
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

  it("maps sidebarRowLayout as a manageable Settings row and keeps fontSizeInterface unmapped", () => {
    expect(settingForRow("sidebar-row-layout")).toEqual({
      scope: "client",
      key: "sidebarRowLayout",
    });
    expect(settingForRow("interface-font")).toEqual({ scope: "client", key: "fontFamilySans" });
    expect(settingForKey("fontSizeInterface")).toBeNull();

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
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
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

  it("returns clear failure messages for 412, 403, and 500 policy saves", async () => {
    const document: ManagedPolicyDocument = { schemaVersion: 1, organization: "Acme" };
    const responses = [
      new Response(JSON.stringify({ error: "Precondition failed" }), { status: 412 }),
      new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
      new Response("Internal Server Error", { status: 500 }),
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
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
