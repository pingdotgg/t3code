import {
  AuthProvidersManageScope,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProviderEnvironmentOptions,
  buildProviderInstanceOverridePatch,
  providerAccountMatches,
  resolveRemoteOperateAccess,
  resolveSelectedProviderEnvironmentId,
} from "./ProviderSettingsPanel.logic";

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

describe("providerAccountMatches", () => {
  const live = (instanceId: string, type: string, email: string): ServerProvider => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", type, email },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  });
  const accounts = [
    {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      live: live("claudeAgent", "max", "me@home.example"),
    },
    {
      instanceId: "claude_api",
      driver: "claudeAgent",
      live: live("claude_api", "apiKey", "ops@work.example"),
      name: "Work API",
    },
    { instanceId: "codex", driver: "codex", live: undefined },
  ];
  const matching = (filters: {
    query?: string;
    driverFilter?: string;
    billingFilter?: "all" | "subscription" | "api" | "unknown";
  }) =>
    accounts
      .filter((account) =>
        providerAccountMatches({
          query: filters.query ?? "",
          driverFilter: filters.driverFilter ?? "all",
          billingFilter: filters.billingFilter ?? "all",
          instanceId: ProviderInstanceId.make(account.instanceId),
          driver: account.driver,
          driverLabel: account.driver === "codex" ? "Codex" : "Claude",
          instance:
            account.name === undefined
              ? undefined
              : { driver: ProviderDriverKind.make(account.driver), displayName: account.name },
          liveProvider: account.live,
        }),
      )
      .map((account) => account.instanceId);

  it("searches names, emails and provider labels", () => {
    expect(matching({ query: "work" })).toEqual(["claude_api"]);
    expect(matching({ query: "HOME.example" })).toEqual(["claudeAgent"]);
    expect(matching({ query: "codex" })).toEqual(["codex"]);
    expect(matching({ query: "nothing like it" })).toEqual([]);
  });

  it("filters by provider and by billing", () => {
    expect(matching({ driverFilter: "claudeAgent" })).toEqual(["claudeAgent", "claude_api"]);
    expect(matching({ billingFilter: "api" })).toEqual(["claude_api"]);
    expect(matching({ billingFilter: "subscription" })).toEqual(["claudeAgent"]);
    expect(matching({ billingFilter: "unknown" })).toEqual(["codex"]);
    expect(matching({ driverFilter: "codex", billingFilter: "api" })).toEqual([]);
  });
});
