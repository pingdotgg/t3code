import { describe, expect, it, vi } from "vite-plus/test";

import {
  MANAGED_CLIENT_SETTING_ROWS,
  MANAGED_SERVER_SETTING_ROWS,
  createInitialPolicyDraft,
  deleteControlPlaneSecret,
  draftToPolicyDocument,
  policyDocumentToDraft,
  resolvePreviewRows,
  validatePolicyDraft,
  withSettingHidden,
} from "./planaPolicyAdmin.logic";

describe("planaPolicyAdmin.logic", () => {
  it("builds a valid ManagedPolicyDocument from a draft", () => {
    const draft = {
      ...createInitialPolicyDraft(undefined),
      organization: "Acme Fastigheter",
      maxRuntimeMode: "auto-accept-edits" as const,
      telemetryAllowed: false,
      clientSettings: {
        toolCallVisibility: { value: "zen", locked: false },
        language: { value: "sv", locked: true },
      },
    };
    expect(validatePolicyDraft(draft)).toBeUndefined();
    const doc = draftToPolicyDocument(draft);
    expect(doc.organization).toBe("Acme Fastigheter");
    expect(doc.ui?.shell).toBe("plana");
    expect(doc.limits).toEqual({ maxRuntimeMode: "auto-accept-edits", telemetry: false });
    expect(doc.clientSettings).toEqual(draft.clientSettings);
    expect(doc.settings).toEqual({ defaultTheme: { value: "plana", locked: false } });
  });

  it("computes effective preview origins across Plana defaults and org rules", () => {
    const draft = {
      ...createInitialPolicyDraft(undefined),
      clientSettings: {
        toolCallVisibility: { value: "zen", locked: false },
        language: { value: "sv", locked: true },
      },
    };
    const rows = resolvePreviewRows(draft);
    expect(rows.find((row) => row.key === "toolCallVisibility")).toEqual({
      key: "toolCallVisibility",
      value: "zen",
      origin: "Org default",
      locked: false,
    });
    expect(rows.find((row) => row.key === "language")).toEqual({
      key: "language",
      value: "sv",
      origin: "Locked by org",
      locked: true,
    });
  });

  it("preserves unmanaged settings, limits, and settingsSections across load and publish", () => {
    const original = {
      schemaVersion: 1 as const,
      organization: "Acme Fastigheter",
      settings: {
        enableAgentBrowserAccess: { value: false, locked: true },
      },
      ui: {
        shell: "plana" as const,
        hidden: ["git", "dev"] as const,
        settingsSections: ["/settings/general", "/settings/appearance"] as const,
      },
      limits: {
        clients: ["desktop"] as const,
        previewTunnel: false,
        telemetry: false,
      },
    };
    const draft = policyDocumentToDraft(original);
    const rebuilt = draftToPolicyDocument({ ...draft, telemetryAllowed: true });
    expect(rebuilt.settings).toEqual(original.settings);
    expect(rebuilt.ui?.settingsSections).toEqual(["/settings/general", "/settings/appearance"]);
    expect(rebuilt.limits).toEqual({
      clients: ["desktop"],
      previewTunnel: false,
    });

    // An edit elsewhere keeps the theme rule: a locked stock theme, an unlocked default, or none.
    for (const defaultTheme of [
      { value: "", locked: true },
      { value: "grove", locked: false },
    ]) {
      const themed = { ...original, settings: { ...original.settings, defaultTheme } };
      const edited = draftToPolicyDocument({ ...policyDocumentToDraft(themed), supportUrl: "x" });
      expect(edited.settings).toEqual(themed.settings);
    }
  });

  it("publishes and reloads the settings an admin hides", () => {
    const draft = withSettingHidden(createInitialPolicyDraft(undefined), "chatWidth", true);
    expect(validatePolicyDraft(draft)).toBeUndefined();
    const doc = draftToPolicyDocument(draft);
    expect(doc.ui?.hiddenSettings).toEqual(["chatWidth"]);
    expect(policyDocumentToDraft(doc).hiddenSettings).toEqual(["chatWidth"]);
    const shown = draftToPolicyDocument(withSettingHidden(draft, "chatWidth", false));
    expect(shown.ui?.hiddenSettings).toBeUndefined();
  });

  it("offers only values the policy validators accept", () => {
    for (const row of [...MANAGED_SERVER_SETTING_ROWS, ...MANAGED_CLIENT_SETTING_ROWS]) {
      const values =
        row.control._tag === "switch"
          ? [true, false]
          : row.control.options.map((option) => option.value);
      for (const value of values) {
        for (const locked of [true, false]) {
          const field = row.scope === "server" ? "settings" : "clientSettings";
          const draft = {
            ...createInitialPolicyDraft(undefined),
            [field]: { [row.key]: { value, locked } },
          };
          expect([row.key, value, locked, validatePolicyDraft(draft)]).toEqual([
            row.key,
            value,
            locked,
            undefined,
          ]);
        }
      }
    }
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
      const result = await deleteControlPlaneSecret({ conn, name: "API_KEY" });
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
});
