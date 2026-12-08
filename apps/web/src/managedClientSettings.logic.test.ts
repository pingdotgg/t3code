import { DEFAULT_CLIENT_SETTINGS, type ManagedPolicySummary } from "@t3tools/contracts";
import { validateManagedClientSettings } from "@t3tools/shared/managedPolicySettings";
import { describe, expect, it } from "vite-plus/test";

import {
  applyManagedClientSettings,
  filterUnlockedClientSettingsPatch,
} from "./managedClientSettings.logic";

describe("applyManagedClientSettings", () => {
  const rowLayoutPolicy: ManagedPolicySummary = {
    organization: "Plana",
    lockedSettings: [],
    clientSettings: {
      sidebarRowLayout: {
        value: { top: ["title", "spacer", "time"], middle: [], bottom: [], hidden: ["branch"] },
        locked: false,
      },
    },
  };

  it("presets a policy's sidebar row layout over a decoded, untouched layout", () => {
    const resolved = applyManagedClientSettings({
      // Settings read from storage hold their own `{}`, not the default's object.
      persisted: { ...DEFAULT_CLIENT_SETTINGS, sidebarRowLayout: {} },
      persistedKeys: new Set(),
      policy: rowLayoutPolicy,
    });
    expect(resolved.sidebarRowLayout.top).toEqual(["title", "spacer", "time"]);
    expect(resolved.sidebarRowLayout.hidden).toContain("branch");
  });

  it("keeps a sidebar row layout the user arranged over a policy default", () => {
    const arranged = { top: ["title", "branch"], middle: [], bottom: [], hidden: [] };
    const resolved = applyManagedClientSettings({
      persisted: { ...DEFAULT_CLIENT_SETTINGS, sidebarRowLayout: arranged },
      persistedKeys: new Set(["sidebarRowLayout"]),
      policy: rowLayoutPolicy,
    });
    expect(resolved.sidebarRowLayout).toEqual(arranged);
  });

  it("keeps user overrides over unlocked policy defaults, while enforcing locked values", () => {
    const policy: ManagedPolicySummary = {
      organization: "Acme Fastigheter",
      lockedSettings: [],
      clientSettings: {
        language: { value: "nb", locked: false },
        toolCallVisibility: { value: "hideAll", locked: true },
        wordWrap: { value: false, locked: false },
      },
    };
    const resolved = applyManagedClientSettings({
      persisted: {
        ...DEFAULT_CLIENT_SETTINGS,
        language: "en",
        toolCallVisibility: "showAll",
      },
      persistedKeys: new Set(["language", "toolCallVisibility"]),
      policy,
    });
    expect(resolved.language).toBe("en");
    expect(resolved.wordWrap).toBe(false);
    expect(resolved.toolCallVisibility).toBe("hideAll");
  });

  it("leaves T3 defaults untouched without a policy", () => {
    const resolved = applyManagedClientSettings({
      persisted: DEFAULT_CLIENT_SETTINGS,
      persistedKeys: new Set(),
      policy: undefined,
    });
    expect(resolved).toBe(DEFAULT_CLIENT_SETTINGS);
  });

  it("filters locked keys from client settings patches", () => {
    const policy: ManagedPolicySummary = {
      organization: "Acme Fastigheter",
      lockedSettings: [],
      clientSettings: {
        toolCallVisibility: { value: "zen", locked: true },
        language: { value: "sv", locked: false },
      },
    };
    expect(
      filterUnlockedClientSettingsPatch({ toolCallVisibility: "showAll", language: "en" }, policy),
    ).toEqual({ language: "en" });
  });

  it("keeps unrelated locked client settings even when one locked nested field conflicts with persisted siblings", () => {
    const policy: ManagedPolicySummary = {
      organization: "Acme Fastigheter",
      lockedSettings: [],
      clientSettings: {
        language: { value: "sv", locked: true },
        "browserDefaultViewport.width": { value: 3840, locked: true },
      },
    };
    const resolved = applyManagedClientSettings({
      persisted: {
        ...DEFAULT_CLIENT_SETTINGS,
        language: "en",
        browserDefaultViewport: { _tag: "freeform", width: 1200, height: 3840 },
      },
      persistedKeys: new Set(["language", "browserDefaultViewport"]),
      policy,
    });
    expect(resolved.language).toBe("sv");
  });

  it("applies multi-field tagged union locks together while preserving unrelated locks", () => {
    const policy: ManagedPolicySummary = {
      organization: "Acme Fastigheter",
      lockedSettings: [],
      clientSettings: {
        language: { value: "sv", locked: true },
        "browserDefaultViewport._tag": { value: "freeform", locked: true },
        "browserDefaultViewport.width": { value: 3840, locked: true },
        "browserDefaultViewport.height": { value: 1080, locked: true },
      },
    };
    const resolved = applyManagedClientSettings({
      persisted: DEFAULT_CLIENT_SETTINGS,
      persistedKeys: new Set(),
      policy,
    });
    expect(resolved.language).toBe("sv");
    expect(resolved.browserDefaultViewport).toEqual({
      _tag: "freeform",
      width: 3840,
      height: 1080,
    });
  });

  it("rejects locked nested client settings that depend on unlocked sibling fields", () => {
    const result = validateManagedClientSettings({
      "browserDefaultViewport._tag": { value: "freeform", locked: false },
      "browserDefaultViewport.width": { value: 3840, locked: true },
      "browserDefaultViewport.height": { value: 1080, locked: true },
    });
    expect(result._tag).toBe("Invalid");
  });
});
