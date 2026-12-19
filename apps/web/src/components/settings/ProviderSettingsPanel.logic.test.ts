import {
  AuthProvidersManageScope,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProviderEnvironmentOptions,
  buildProviderInstanceOverridePatch,
  canInstallRecommendedVersion,
  resolveRemoteOperateAccess,
  resolveSelectedProviderEnvironmentId,
} from "./ProviderSettingsPanel.logic";

describe("canInstallRecommendedVersion", () => {
  const provider = {
    enabled: true,
    auth: { status: "authenticated" },
    compatibilityAdvisory: { message: "Use the recommended version." },
    versionAdvisory: { canInstallVersion: true },
  };
  const eligible = {
    readOnly: false,
    instanceConfigured: true,
    provider,
    recommendedVersion: "1.0.5",
  };

  it("offers the install only for a configured, authenticated, enabled provider", () => {
    expect(canInstallRecommendedVersion(eligible)).toBe(true);
    expect(canInstallRecommendedVersion({ ...eligible, readOnly: true })).toBe(false);
    expect(canInstallRecommendedVersion({ ...eligible, instanceConfigured: false })).toBe(false);
    expect(
      canInstallRecommendedVersion({ ...eligible, provider: { ...provider, enabled: false } }),
    ).toBe(false);
    expect(
      canInstallRecommendedVersion({
        ...eligible,
        provider: { ...provider, auth: { status: "unauthenticated" } },
      }),
    ).toBe(false);
  });

  it("needs an advisory, a recommended version, and an installable version", () => {
    expect(canInstallRecommendedVersion({ ...eligible, recommendedVersion: undefined })).toBe(
      false,
    );
    expect(canInstallRecommendedVersion({ ...eligible, provider: undefined })).toBe(false);
    expect(
      canInstallRecommendedVersion({
        ...eligible,
        provider: { ...provider, compatibilityAdvisory: { message: null } },
      }),
    ).toBe(false);
    expect(
      canInstallRecommendedVersion({
        ...eligible,
        provider: { ...provider, versionAdvisory: { canInstallVersion: false } },
      }),
    ).toBe(false);
  });
});

describe("buildProviderInstanceOverridePatch", () => {
  const projectId = ProjectId.make("project-a");
  const instanceId = ProviderInstanceId.make("codex_work");

  it("writes the same choice to every checkout of the project", () => {
    const siblingId = ProjectId.make("project-a-worktree");
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [siblingId]: { newWorktreesStartFromOrigin: true },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId, siblingId], instanceId, false),
    ).toEqual({
      [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      [siblingId]: {
        newWorktreesStartFromOrigin: true,
        providerInstances: { [instanceId]: { enabled: false } },
      },
    });
  });

  it("sends providerInstances: {} explicitly when clearing the last instance override leaves other keys", () => {
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [projectId]: {
          newWorktreesStartFromOrigin: true,
          providerInstances: { [instanceId]: { enabled: true } },
        },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId], instanceId, undefined),
    ).toEqual({
      [projectId]: { newWorktreesStartFromOrigin: true, providerInstances: {} },
    });
  });
});

describe("remote operate access", () => {
  it("does not treat the old orchestration grant as provider management", () => {
    expect(
      resolveRemoteOperateAccess({
        session: {
          authenticated: true,
          scopes: ["orchestration:operate"],
          auth: { serverUpdateScope: "environment:maintain" },
        },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });

  it("accepts the orchestration grant from a server that predates providers:manage", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:operate"], auth: {} },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
  });
  it("derives access from the environment session's granted scopes", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: [AuthProvidersManageScope] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:read"] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: false },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });
});

describe("buildProviderEnvironmentOptions", () => {
  it("orders pinned environments ahead of the primary and unpinned environments", () => {
    const primary = EnvironmentId.make("env-primary");
    const alpha = EnvironmentId.make("env-alpha");
    const zeta = EnvironmentId.make("env-zeta");
    const beta = EnvironmentId.make("env-beta");

    const ordered = buildProviderEnvironmentOptions(
      [
        { environmentId: alpha, label: "Alpha" },
        { environmentId: primary, label: "Primary" },
        { environmentId: zeta, label: "Zeta", pinned: true },
        { environmentId: beta, label: "Beta", pinned: true },
      ],
      primary,
    );

    expect(ordered.map((env) => env.environmentId)).toEqual([beta, zeta, primary, alpha]);
    // Implicit selection ignores pin order so pinning does not silently switch the active server.
    expect(resolveSelectedProviderEnvironmentId(ordered, null, null)).toBe(alpha);
  });
});
