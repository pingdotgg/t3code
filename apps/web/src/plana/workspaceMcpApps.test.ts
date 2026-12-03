import {
  applyManagedClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  filterUnlockedClientSettingsPatch,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { parseWorkspaceMcpUiLink } from "./workspaceMcpApps";

const policyHiding = (locked: boolean): ManagedPolicySummary => ({
  organization: "Acme Fastigheter",
  lockedSettings: [],
  clientSettings: { planaHiddenApps: { value: ["plana-mallar"], locked } },
});

/** What the sidebar hides once a user who prefers to see every app has saved that choice. */
const hiddenFor = (policy: ManagedPolicySummary) =>
  applyManagedClientSettings({
    persisted: { ...DEFAULT_CLIENT_SETTINGS, planaHiddenApps: [] },
    persistedKeys: new Set(["planaHiddenApps"]),
    policy,
    shell: "plana",
  }).planaHiddenApps;

describe("hidden workspace MCP apps under a policy", () => {
  it("applies an organization's default to a user who has not chosen", () => {
    const resolved = applyManagedClientSettings({
      persisted: DEFAULT_CLIENT_SETTINGS,
      persistedKeys: new Set(),
      policy: policyHiding(false),
      shell: "plana",
    });
    expect(resolved.planaHiddenApps).toEqual(["plana-mallar"]);
  });

  it("lets a user override an unlocked hidden list", () => {
    expect(hiddenFor(policyHiding(false))).toEqual([]);
    expect(filterUnlockedClientSettingsPatch({ planaHiddenApps: [] }, policyHiding(false))).toEqual(
      { planaHiddenApps: [] },
    );
  });

  it("keeps a locked hidden list whatever the user saved or tries to change", () => {
    expect(hiddenFor(policyHiding(true))).toEqual(["plana-mallar"]);
    expect(filterUnlockedClientSettingsPatch({ planaHiddenApps: [] }, policyHiding(true))).toEqual(
      {},
    );
  });
});

describe("parseWorkspaceMcpUiLink", () => {
  it("parses root app and child item ui:// resource URIs", () => {
    expect(parseWorkspaceMcpUiLink("ui://executor/plana-mallar/index.html")).toEqual({
      slug: "plana-mallar",
      itemId: null,
    });
    expect(
      parseWorkspaceMcpUiLink("ui://executor/plana-demo-dashboard/items/prop_sodra_hamnen"),
    ).toEqual({
      slug: "plana-demo-dashboard",
      itemId: "prop_sodra_hamnen",
    });
    expect(parseWorkspaceMcpUiLink("https://example.test/docs")).toBeNull();
  });
});
