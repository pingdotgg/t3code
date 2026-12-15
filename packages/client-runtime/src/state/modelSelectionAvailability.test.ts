import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canSignInProvider,
  classifyModelSelectionAvailability,
  modelSelectionRecovery,
} from "./modelSelectionAvailability.ts";

const instanceId = ProviderInstanceId.make("google_work");
const driver = ProviderDriverKind.make("antigravity");
const projectId = ProjectId.make("project");
const selection = { instanceId, model: "saved" };
const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  setup: { canInstall: false, canAuthenticate: true },
  models: [
    { slug: "saved", name: "Saved", aliases: ["default"], isCustom: false, capabilities: null },
  ],
  skills: [],
  slashCommands: [],
  checkedAt: "2026-09-22T00:00:00Z",
};
const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: { [instanceId]: { driver, enabled: true } },
};
function classify(overrides: Partial<ServerProvider>, model = selection.model) {
  return classifyModelSelectionAvailability(
    { settings, providers: [{ ...provider, ...overrides }] },
    { instanceId, model },
    projectId,
  );
}

describe("model selection availability", () => {
  it("allows startup with an unchecked saved model even without a current catalog entry", () => {
    const checking = { status: "warning", auth: { status: "unknown" } } as const;
    expect(classify({ ...checking, models: [] })).toBeNull();
    expect(classify(checking, "moved")).toBeNull();
    expect(classify(checking, "  ")?.reason).toBe("model_unavailable");
  });

  it("distinguishes a missing model from an empty catalog and accepts slugs and aliases", () => {
    expect(classify({ models: [] })?.reason).toBe("catalog_empty");
    expect(classify({}, "removed")?.reason).toBe("model_unavailable");
    expect(classify({})).toBeNull();
    expect(classify({}, "default")).toBeNull();
  });

  it("checks installation and sign-in before trusting retained models", () => {
    expect(classify({ installed: false })?.reason).toBe("provider_not_installed");
    expect(classify({ availability: "unavailable" })?.reason).toBe("provider_not_installed");
    expect(classify({ status: "warning", auth: { status: "unauthenticated" } })?.reason).toBe(
      "provider_unauthenticated",
    );
  });

  it("identifies a missing Antigravity account without rejecting other absent providers", () => {
    const missing = { providers: [], settings };
    expect(classifyModelSelectionAvailability(missing, selection, null)?.reason).toBe(
      "provider_not_installed",
    );
    expect(
      classifyModelSelectionAvailability(
        missing,
        { instanceId: ProviderInstanceId.make("codex"), model: "saved" },
        null,
      ),
    ).toBeNull();
    expect(classifyModelSelectionAvailability(null, selection, projectId)).toBeNull();
    expect(
      classifyModelSelectionAvailability(
        missing,
        { instanceId: ProviderInstanceId.make("antigravity"), model: selection.model },
        null,
      )?.reason,
    ).toBe("provider_not_installed");
  });

  it("applies policy and project restrictions before offering recovery on a provider", () => {
    const config = {
      settings: {
        ...settings,
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
      providers: [provider],
    };
    expect(classifyModelSelectionAvailability(config, selection, projectId)?.reason).toBe(
      "disabled_for_project",
    );
    expect(
      classifyModelSelectionAvailability({ ...config, providers: [] }, selection, projectId)
        ?.reason,
    ).toBe("disabled_for_project");
    expect(classifyModelSelectionAvailability(config, selection, null)).toBeNull();
    const managedPolicy = {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
    } as const;
    expect(
      classifyModelSelectionAvailability({ ...config, managedPolicy }, selection, projectId)
        ?.reason,
    ).toBe("disallowed_by_policy");
  });
});

describe("mobile model recovery", () => {
  const permissions = { canManageProviders: true, canRefreshProviders: true };
  const readOnly = { ...permissions, canManageProviders: false };

  it("only offers interactive sign-in for an installed OAuth account with management access", () => {
    const signIn = classify({ auth: { status: "unauthenticated" } });
    expect(modelSelectionRecovery(signIn, permissions)).toEqual({
      label: "Sign in to Antigravity",
      instanceId,
    });
    expect(modelSelectionRecovery(signIn, readOnly)?.instanceId).toBeNull();
    expect(canSignInProvider({ ...provider, installed: false }, true)).toBe(false);
    expect(canSignInProvider({ ...provider, setup: undefined }, true)).toBe(false);
    expect(
      canSignInProvider({ ...provider, setup: { canInstall: true, canAuthenticate: false } }, true),
    ).toBe(false);
    for (const type of ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]) {
      const unavailable = classify({ auth: { status: "unauthenticated", type } });
      expect(modelSelectionRecovery(unavailable, permissions)?.instanceId).toBe(
        type.startsWith("oauth-") ? instanceId : null,
      );
    }
  });

  it("routes an empty catalog to the specific account only if refresh is available", () => {
    const empty = classify({ models: [] });
    expect(modelSelectionRecovery(empty, permissions)?.instanceId).toBe(instanceId);
    expect(modelSelectionRecovery(empty, readOnly)?.instanceId).toBeNull();
    expect(
      modelSelectionRecovery(empty, { ...permissions, canRefreshProviders: false })?.instanceId,
    ).toBeNull();
    expect(modelSelectionRecovery(classify({}, "removed"), permissions)?.instanceId).toBeNull();
    expect(
      modelSelectionRecovery(classify({ installed: false }), permissions)?.instanceId,
    ).toBeNull();
    expect(modelSelectionRecovery(classify({}), permissions)).toBeNull();
  });
});
