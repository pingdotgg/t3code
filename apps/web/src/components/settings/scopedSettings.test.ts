import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import { resolveProjectSettings, resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  applyPendingScopedWrites,
  createScopedSettingsWriter,
  listProjectOverrides,
  listScopedDelegateRoles,
  pendingScopedWritesAtom,
  persistScopedSettingsPatch,
  planDelegateRoleModelReset,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  resolveScopedDelegateRoleState,
  resolveScopedSettingsTargets,
  scopedSettingsAreMixed,
  scopedSettingsSource,
  selectScopedSettingsEnvironments,
  type ScopedSettingsPatch,
} from "./scopedSettings";
import { resolveSettingsScope } from "./settingsScope";
import { useUpdateScopedSettings } from "./useScopedSettings";

const hook = vi.hoisted(() => ({
  settings: null as ServerSettings | null,
  scope: null as unknown,
  persistServer: vi.fn(),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => hook.persistServer) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  readEnvironment: (() => ({ serverConfig: { settings: hook.settings } })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: hook.scope,
    environments: [environment("Server", { settings: hook.settings! })],
    deviceOnly: false,
  })) as never,
}));

function environment(
  id: string,
  options: {
    connected?: boolean;
    loaded?: boolean;
    settings?: Partial<ServerSettings>;
  } = {},
) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: {
      phase: options.connected === false ? ("offline" as const) : ("connected" as const),
    },
    serverConfig:
      options.loaded === false
        ? null
        : {
            settings: { ...DEFAULT_SERVER_SETTINGS, ...options.settings },
          },
  };
}

const laptop = environment("Laptop");
const server = environment("Server");
const offline = environment("Offline", { connected: false });
const loading = environment("Loading", { loaded: false });
const environments = [laptop, server, offline, loading];
const all = resolveSettingsScope({}, [], environments);
const named = resolveSettingsScope({ machine: server.environmentId }, [], environments);

const projectId = ProjectId.make("project");
const laptopProjectId = ProjectId.make("laptop-project");
const member = {
  id: projectId,
  environmentId: server.environmentId,
  title: "Project",
  workspaceRoot: "/repo",
  physicalProjectKey: `${server.environmentId}:/repo`,
  environmentLabel: server.label,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-09-07T00:00:00.000Z",
  updatedAt: "2026-09-07T00:00:00.000Z",
};
const laptopMember = {
  ...member,
  id: laptopProjectId,
  environmentId: laptop.environmentId,
  physicalProjectKey: `${laptop.environmentId}:/repo`,
  environmentLabel: laptop.label,
};
const group: SidebarProjectSnapshot = {
  ...member,
  projectKey: "project-group",
  displayName: "Project",
  memberProjects: [member, laptopMember],
  memberProjectRefs: [
    { environmentId: server.environmentId, projectId },
    { environmentId: laptop.environmentId, projectId: laptopProjectId },
  ],
  groupedProjectCount: 2,
  environmentPresence: "remote-only",
  allRemoteMembersAreDesktopLocal: false,
  allRemoteMembersAreWsl: false,
  remoteEnvironmentLabels: [server.label, laptop.label],
  pinned: false,
  archived: false,
};
const project = resolveSettingsScope({ project: group.projectKey }, [group], environments);
const checkout = resolveSettingsScope(
  { project: group.projectKey, machine: server.environmentId, checkout: member.physicalProjectKey },
  [group],
  environments,
);

describe("scoped settings targets", () => {
  it("uses the named environment even when a different primary is available", () => {
    const selected = selectScopedSettingsEnvironments(named, environments, laptop.environmentId);
    expect(selected.environments).toEqual([server]);
    expect(selected.environment).toBe(server);
  });

  it("keeps an offline named environment selected without falling back to primary", () => {
    const scope = resolveSettingsScope({ machine: offline.environmentId }, [], environments);
    const selected = selectScopedSettingsEnvironments(scope, environments, laptop.environmentId);
    expect(selected.environments).toEqual([offline]);
    expect(selected.connectedEnvironments).toEqual([]);
    expect(selected.environment).toBeNull();
    expect(
      planScopedSettingsPatch(scope, environments, { enableProviderUpdateChecks: false }),
    ).toMatchObject({
      serverWrites: [],
      unavailableReason: "Connect Offline to save this setting.",
    });
  });

  it("reports config pending only until a selected environment has its first config", () => {
    const pending = (target: Parameters<typeof selectScopedSettingsEnvironments>[1][number]) =>
      selectScopedSettingsEnvironments(
        resolveSettingsScope({ machine: target.environmentId }, [], [target]),
        [target],
        null,
      ).configPending;
    expect(pending(loading)).toBe(true);
    expect(pending({ ...offline, connection: { phase: "connecting" } })).toBe(true);
    expect(pending({ ...loading, connection: { phase: "reconnecting" } })).toBe(false);
    expect(pending(offline)).toBe(false);
    expect(selectScopedSettingsEnvironments(all, environments, null).configPending).toBe(false);
  });

  it("resolves each member's effective settings and source at project scope", () => {
    const overridden = environment("Server", {
      settings: {
        defaultAutoPull: false,
        projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
      },
    });
    const targets = resolveScopedSettingsTargets(project, [laptop, overridden]);
    expect(targets.map((target) => [target.projectId, target.settings.defaultAutoPull])).toEqual([
      [projectId, true],
      [laptopProjectId, false],
    ]);
    expect(scopedSettingsSource(targets, ["defaultAutoPull"])).toBe("mixed");
    expect(scopedSettingsSource([targets[0]!], ["defaultAutoPull"])).toBe("project");
    expect(scopedSettingsSource(targets, ["enableProviderUpdateChecks"])).toBe("environment");
    expect(scopedSettingsAreMixed(targets, ["defaultAutoPull"])).toBe(true);
  });
});

describe("scoped settings writes", () => {
  it("edits the effective machine policy without changing other machines' rules", () => {
    const custom = environment("Laptop", {
      settings: {
        worktreeCleanup: {
          mode: "custom",
          rules: {
            worktreeAfterDays: 12,
            worktreeSettledAfterDays: null,
            worktreeOnDelete: true,
            worktreeOnMerge: true,
            worktreeUnchanged: false,
            worktreeKeepWhen: "uncommitted-changes",
          },
        },
      },
    });
    const disabled = environment("Server", {
      settings: { worktreeCleanup: { mode: "off" } },
    });
    const targets = [custom, disabled];
    const plan = planScopedSettingsPatch(all, targets, {
      storageCleanup: { worktreeOnDelete: false },
    });
    const policies = plan.serverWrites.map((write, index) =>
      resolveWorktreeCleanup(
        applyServerSettingsPatch(targets[index]!.serverConfig!.settings, write.patch),
        null,
      ),
    );
    expect(policies).toEqual([
      {
        worktreeAfterDays: 12,
        worktreeSettledAfterDays: null,
        worktreeOnDelete: false,
        worktreeOnMerge: true,
        worktreeUnchanged: false,
        worktreeKeepWhen: "uncommitted-changes",
      },
      {
        worktreeAfterDays: null,
        worktreeSettledAfterDays: null,
        worktreeOnDelete: false,
        worktreeOnMerge: false,
        worktreeUnchanged: false,
        worktreeKeepWhen: "uncommitted-changes",
      },
    ]);
  });

  it("writes an aggregate preference only to connected environments with loaded configuration", async () => {
    const persistServer = vi.fn().mockResolvedValue({ _tag: "Success" });
    const persistClient = vi.fn();
    await persistScopedSettingsPatch(
      planScopedSettingsPatch(all, environments, { enableProviderUpdateChecks: false }),
      persistServer,
      persistClient,
    );
    expect(persistServer.mock.calls.map(([input]) => input.environmentId)).toEqual([
      laptop.environmentId,
      server.environmentId,
    ]);
    expect(persistClient).not.toHaveBeenCalled();
  });

  describe("an environment that saves but drops keys it does not know", () => {
    const upgradedLaptop = (saved: Partial<ServerSettings>) =>
      vi.fn(async ({ environmentId }: { environmentId: EnvironmentId }) => ({
        _tag: "Success" as const,
        value: {
          ...DEFAULT_SERVER_SETTINGS,
          ...(environmentId === laptop.environmentId ? saved : {}),
        },
      }));
    const outcome = async (
      plan: ReturnType<typeof planScopedSettingsPatch>,
      persistServer: Parameters<typeof persistScopedSettingsPatch>[1],
    ) => {
      const result = await persistScopedSettingsPatch(plan, persistServer, vi.fn());
      return {
        saved: result.savedEnvironments.map(({ label }) => label),
        failed: result.failedEnvironments.map(({ label, message }) => ({ label, message })),
      };
    };
    const unsupported = [
      {
        label: server.label,
        message: "This environment does not support this setting. Update T3 Code on it.",
      },
    ];

    it("reports a dropped toggle", async () => {
      expect(
        await outcome(
          planScopedSettingsPatch(all, environments, { reviewGuidesEnabled: true }),
          upgradedLaptop({ reviewGuidesEnabled: true }),
        ),
      ).toEqual({ saved: [laptop.label], failed: unsupported });
    });

    it("does not tell the user to update an environment newer than this app", async () => {
      // A newer server drops a key retired after this client shipped.
      const newerServer = {
        ...server,
        serverConfig: {
          ...server.serverConfig!,
          environment: { serverVersion: "999.0.0" },
        },
      };
      const result = await outcome(
        planScopedSettingsPatch(all, [laptop, newerServer], { reviewGuidesEnabled: true }),
        upgradedLaptop({ reviewGuidesEnabled: true }),
      );
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]!.message).not.toContain("Update T3 Code on it");
    });

    it("accepts a write that matches what the environment already had", async () => {
      expect(
        await outcome(
          planScopedSettingsPatch(all, environments, { reviewGuidesEnabled: false }),
          upgradedLaptop({}),
        ),
      ).toEqual({ saved: [laptop.label, server.label], failed: [] });
    });
  });

  it("persists client keys locally at any scope alongside server keys", async () => {
    const persistServer = vi.fn().mockResolvedValue({ _tag: "Success" });
    const persistClient = vi.fn();
    await persistScopedSettingsPatch(
      planScopedSettingsPatch(named, environments, {
        diffIgnoreWhitespace: false,
        enableProviderUpdateChecks: false,
      }),
      persistServer,
      persistClient,
    );
    expect(persistClient).toHaveBeenCalledExactlyOnceWith({ diffIgnoreWhitespace: false });
    expect(persistServer).toHaveBeenCalledExactlyOnceWith({
      environmentId: server.environmentId,
      input: { patch: { enableProviderUpdateChecks: false } },
    });
  });

  it("writes project overrides into each member's entry on its environment", () => {
    const withExisting = environment("Server", {
      settings: {
        projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
      },
    });
    const plan = planScopedSettingsPatch(project, [laptop, withExisting], {
      defaultAutoPull: true,
    });
    expect(plan.unavailableReason).toBeNull();
    expect(plan.serverWrites).toEqual([
      {
        environmentId: server.environmentId,
        label: server.label,
        previous: expect.anything(),
        patch: {
          projectSettingsOverrides: {
            [projectId]: { enableAgentBrowserAccess: false, defaultAutoPull: true },
          },
        },
      },
      {
        environmentId: laptop.environmentId,
        label: laptop.label,
        previous: expect.anything(),
        patch: { projectSettingsOverrides: { [laptopProjectId]: { defaultAutoPull: true } } },
      },
    ]);
    expect(
      planScopedSettingsPatch(checkout, [laptop, server], { defaultAutoPull: true }),
    ).toMatchObject({
      serverWrites: [{ environmentId: server.environmentId }],
    });
  });

  it("keeps each project's other cleanup rules when changing one rule across machines", () => {
    const machine = environment("Laptop", {
      settings: {
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeAfterDays: 30 },
      },
    });
    const customized = environment("Server", {
      settings: {
        projectSettingsOverrides: {
          [projectId]: {
            defaultAutoPull: true,
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: 8,
                worktreeSettledAfterDays: null,
                worktreeOnDelete: false,
                worktreeOnMerge: true,
                worktreeUnchanged: false,
                worktreeKeepWhen: "uncommitted-changes",
              },
            },
          },
        },
      },
    });
    const plan = planScopedSettingsPatch(project, [machine, customized], {
      worktreeCleanup: { mode: "custom", rules: { worktreeOnDelete: true } },
    });
    const settledPlan = planScopedSettingsPatch(project, [machine, customized], {
      worktreeCleanup: { mode: "custom", rules: { worktreeSettledAfterDays: 0 } },
    });
    expect(
      settledPlan.serverWrites.map((write) => write.patch.projectSettingsOverrides),
    ).toMatchObject([
      { [projectId]: { worktreeCleanup: { rules: { worktreeSettledAfterDays: 0 } } } },
      { [laptopProjectId]: { worktreeCleanup: { rules: { worktreeSettledAfterDays: 0 } } } },
    ]);
    expect(plan.serverWrites.map((write) => write.patch.projectSettingsOverrides)).toEqual([
      {
        [projectId]: {
          defaultAutoPull: true,
          worktreeCleanup: {
            mode: "custom",
            rules: {
              worktreeAfterDays: 8,
              worktreeSettledAfterDays: null,
              worktreeOnDelete: true,
              worktreeOnMerge: true,
              worktreeUnchanged: false,
              worktreeKeepWhen: "uncommitted-changes",
            },
          },
        },
      },
      {
        [laptopProjectId]: {
          worktreeCleanup: {
            mode: "custom",
            rules: {
              worktreeAfterDays: 30,
              worktreeSettledAfterDays: null,
              worktreeOnDelete: true,
              worktreeOnMerge: false,
              worktreeUnchanged: false,
              worktreeKeepWhen: "uncommitted-changes",
            },
          },
        },
      },
    ]);
    expect(
      planScopedSettingsClear(checkout, [customized], ["worktreeCleanup"]).serverWrites[0]?.patch,
    ).toEqual({
      projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
    });
    expect(
      planScopedSettingsPatch(project, [machine, customized], {
        storageCleanup: { browserArtifactsAfterDays: 8 },
      }).serverWrites,
    ).toEqual([]);
  });

  it("refuses environment-wide keys at project scope", () => {
    expect(
      planScopedSettingsPatch(project, environments, { enableProviderUpdateChecks: false }),
    ).toMatchObject({
      serverWrites: [],
      unavailableReason: "This setting is environment-wide and cannot be overridden by a project.",
    });
  });

  // regression: #35093 client settings saved in project scope overwrote the global default
  it("refuses client-only keys at project scope", () => {
    for (const scope of [project, checkout]) {
      expect(
        planScopedSettingsPatch(scope, environments, {
          browserDefaultViewport: { _tag: "freeform", width: 1440, height: 900 },
        }),
      ).toMatchObject({
        clientPatch: {},
        hasClientWrite: false,
        serverWrites: [],
        unavailableReason:
          "This setting is environment-wide and cannot be overridden by a project.",
      });
      expect(
        planScopedSettingsPatch(
          scope,
          environments,
          { fontSizeInterface: 15 },
          { deviceOnly: true },
        ),
      ).toMatchObject({ clientPatch: { fontSizeInterface: 15 }, unavailableReason: null });
    }
  });

  it("clears overrides per member and removes an emptied entry", () => {
    const withOverrides = environment("Server", {
      settings: {
        projectSettingsOverrides: {
          [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
        },
      },
    });
    const plan = planScopedSettingsClear(checkout, [laptop, withOverrides], ["defaultAutoPull"]);
    expect(plan.serverWrites).toEqual([
      {
        environmentId: server.environmentId,
        label: server.label,
        previous: expect.anything(),
        patch: { projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } } },
      },
    ]);
    expect(
      planScopedSettingsClear(
        checkout,
        [laptop, withOverrides],
        ["defaultAutoPull", "enableAgentBrowserAccess"],
      ).serverWrites[0]?.patch,
    ).toEqual({ projectSettingsOverrides: { [projectId]: null } });
  });

  it("resets one field of an object override and keeps the project's other fields", () => {
    const writingOverride = (followChangeRequestTemplates: boolean) =>
      environment("Server", {
        settings: {
          projectSettingsOverrides: {
            [projectId]: {
              sourceControlWritingStyle: {
                mode: "custom",
                customInstructions: "Keep it short.",
                followChangeRequestTemplates,
              },
            },
          },
        },
      });
    const customized = writingOverride(false);
    const clear = (target: ReturnType<typeof environment>) =>
      planScopedSettingsClear(
        checkout,
        [laptop, target],
        ["sourceControlWritingStyle"],
        "followChangeRequestTemplates",
      ).serverWrites[0]?.patch;

    expect(clear(customized)).toEqual({
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            mode: "custom",
            customInstructions: "Keep it short.",
            followChangeRequestTemplates: true,
          },
        },
      },
    });
    expect(
      listProjectOverrides(
        [writingOverride(true)],
        ["sourceControlWritingStyle"],
        "followChangeRequestTemplates",
      ),
    ).toEqual([]);
    expect(
      listProjectOverrides(
        [customized],
        ["sourceControlWritingStyle"],
        "followChangeRequestTemplates",
      ),
    ).toEqual([{ environmentId: server.environmentId, projectId }]);
  });

  it("resets the writing mode of a project and keeps its pull request templates choice", () => {
    const writingOverride = (mode: "custom" | "repo_conventions") =>
      environment("Server", {
        settings: {
          projectSettingsOverrides: {
            [projectId]: {
              sourceControlWritingStyle: {
                mode,
                customInstructions: mode === "custom" ? "Keep it short." : "",
                followChangeRequestTemplates: false,
              },
            },
          },
        },
      });
    const writingRow = ["mode", "customInstructions"];

    expect(
      planScopedSettingsClear(
        checkout,
        [laptop, writingOverride("custom")],
        ["sourceControlWritingStyle"],
        writingRow,
      ).serverWrites[0]?.patch,
    ).toEqual({
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            mode: "repo_conventions",
            customInstructions: "",
            followChangeRequestTemplates: false,
          },
        },
      },
    });
    expect(
      listProjectOverrides(
        [writingOverride("repo_conventions")],
        ["sourceControlWritingStyle"],
        writingRow,
      ),
    ).toEqual([]);
    expect(
      listProjectOverrides([writingOverride("custom")], ["sourceControlWritingStyle"], writingRow),
    ).toEqual([{ environmentId: server.environmentId, projectId }]);
  });

  it("never substitutes an environment-default write for an invalid scope", () => {
    const scope = resolveSettingsScope({ machine: "removed" }, [group], environments);
    const plan = planScopedSettingsPatch(scope, environments, { enableAgentBrowserAccess: false });
    expect(plan.serverWrites).toEqual([]);
    expect(plan.hasClientWrite).toBe(false);
    expect(plan.unavailableReason).not.toBeNull();
  });

  it("waits for every target and identifies both RPC failures and rejected writes", async () => {
    const third = environment("Third");
    const fourth = environment("Fourth");
    const selected = [...environments, third, fourth];
    const scope = resolveSettingsScope({}, [], selected);
    const persistServer = vi
      .fn()
      .mockResolvedValueOnce({ _tag: "Success" })
      .mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: "settings:write",
            message: "This connection lacks permission to change settings.",
          }),
        ),
      })
      .mockRejectedValueOnce(new Error("Disconnected during save"))
      .mockResolvedValueOnce({ _tag: "Success" });
    const result = await persistScopedSettingsPatch(
      planScopedSettingsPatch(scope, selected, { enableAgentBrowserAccess: false }),
      persistServer,
      vi.fn(),
    );
    expect(result.savedEnvironmentCount).toBe(2);
    expect(result.savedEnvironments.map(({ label }) => label)).toEqual([
      laptop.label,
      fourth.label,
    ]);
    expect(result.failedEnvironments.map(({ message }) => message)).toEqual([
      "This connection lacks permission to change settings.",
      "Disconnected during save",
    ]);
    expect(result.failedEnvironments.map(({ label }) => label)).toEqual([
      server.label,
      third.label,
    ]);
    expect(persistServer).toHaveBeenCalledTimes(4);
  });

  describe("rapid project saves on one environment", () => {
    const saving = (initial: ServerSettings) => {
      let stored = initial;
      const persistServer = vi.fn(async ({ input }: { input: { patch: ServerSettingsPatch } }) => {
        stored = applyServerSettingsPatch(stored, input.patch);
        return { _tag: "Success" as const, value: stored };
      });
      return { persistServer, stored: () => stored };
    };

    // regression: #18426 rapid project saves rebuilt overrides from a copy that trailed them
    it("keeps every edit and reset while the client's copy trails its saves", async () => {
      let copy: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
      };
      const host = saving(copy);
      // No config push arrives, so the client's copy stays as it was before the first save.
      const write = createScopedSettingsWriter(() => copy);
      const save = (plan: Parameters<typeof write>[1]) =>
        write([environment("Server", { settings: copy })], plan, host.persistServer, vi.fn());
      await Promise.all([
        save((current) => planScopedSettingsPatch(checkout, current, { defaultAutoPull: true })),
        save((current) => planScopedSettingsClear(checkout, current, ["enableAgentBrowserAccess"])),
        save((current) =>
          planScopedSettingsPatch(checkout, current, { removeAgentCreditsOnMerge: true }),
        ),
      ]);
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        defaultAutoPull: true,
        removeAgentCreditsOnMerge: true,
      });
      // The first save's push arrives late, after the newer saves have finished.
      copy = (await host.persistServer.mock.results[0]!.value).value;
      await save((current) =>
        planScopedSettingsPatch(checkout, current, { defaultThreadEnvMode: "worktree" }),
      );
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        defaultAutoPull: true,
        removeAgentCreditsOnMerge: true,
        defaultThreadEnvMode: "worktree",
      });
    });

    it("keeps a state another client restores once its own saves have come back", async () => {
      let copy: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const host = saving(copy);
      const write = createScopedSettingsWriter(() => copy);
      const edit = async (patch: ServerSettingsPatch) => {
        await write(
          [environment("Server", { settings: copy })],
          (current) => planScopedSettingsPatch(checkout, current, patch),
          host.persistServer,
          vi.fn(),
        );
        copy = host.stored();
      };
      await edit({ defaultAutoPull: true });
      const restored = host.stored().projectSettingsOverrides[projectId]!;
      await edit({ removeAgentCreditsOnMerge: true });
      // Another client restores the first save's override, and its push reaches this client.
      await host.persistServer({
        input: { patch: { projectSettingsOverrides: { [projectId]: restored } } },
      });
      copy = host.stored();
      await edit({ defaultThreadEnvMode: "worktree" });
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        defaultAutoPull: true,
        defaultThreadEnvMode: "worktree",
      });
    });

    it("keeps later saves when a repeated response's first echo arrives", async () => {
      let copy: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const host = saving(copy);
      const write = createScopedSettingsWriter(() => copy);
      const edit = (patch: ServerSettingsPatch) =>
        write(
          [environment("Server", { settings: copy })],
          (current) => planScopedSettingsPatch(checkout, current, patch),
          host.persistServer,
          vi.fn(),
        );
      const responses = async () =>
        Promise.all(
          host.persistServer.mock.results.map(async (result) => (await result.value).value),
        );
      await edit({ defaultAutoPull: true });
      await edit({ defaultAutoPull: false });
      await edit({ defaultAutoPull: true });
      const [first, second] = await responses();
      copy = first!;
      await edit({ removeAgentCreditsOnMerge: true });
      // The same copy is still current for the next edit.
      await edit({ enableAgentBrowserAccess: true });
      copy = second!;
      await edit({ defaultThreadEnvMode: "worktree" });
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        defaultAutoPull: true,
        removeAgentCreditsOnMerge: true,
        enableAgentBrowserAccess: true,
        defaultThreadEnvMode: "worktree",
      });
    });

    it("plans from a copy that changed after the last save, and saves again after a failure", async () => {
      let copy: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const host = saving(copy);
      const write = createScopedSettingsWriter(() => copy);
      const edit = (patch: ServerSettingsPatch) =>
        write(
          [environment("Server", { settings: copy })],
          (current) => planScopedSettingsPatch(checkout, current, patch),
          host.persistServer,
          vi.fn(),
        );
      host.persistServer.mockRejectedValueOnce(new Error("Disconnected"));
      expect((await edit({ defaultAutoPull: true })).failedEnvironments).toMatchObject([
        { message: "Disconnected" },
      ]);
      expect((await edit({ defaultAutoPull: true })).savedEnvironmentCount).toBe(1);
      // Another client replaces the override, and its push reaches this client.
      await host.persistServer({
        input: {
          patch: { projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } } },
        },
      });
      copy = host.stored();
      await edit({ removeAgentCreditsOnMerge: true });
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        enableAgentBrowserAccess: false,
        removeAgentCreditsOnMerge: true,
      });
    });

    it("shows every queued edit, and drops an earlier edit once its save fails", async () => {
      hook.settings = DEFAULT_SERVER_SETTINGS;
      hook.scope = checkout;
      appAtomRegistry.set(pendingScopedWritesAtom, []);
      const first = Promise.withResolvers<unknown>();
      const second = Promise.withResolvers<unknown>();
      const secondSent = Promise.withResolvers<void>();
      const failure = { _tag: "Failure", cause: Cause.fail(new Error("Disconnected")) };
      hook.persistServer.mockReset();
      hook.persistServer.mockResolvedValue(failure);
      hook.persistServer.mockReturnValueOnce(first.promise).mockImplementationOnce(() => {
        secondSent.resolve();
        return second.promise;
      });
      let update: ReturnType<typeof useUpdateScopedSettings> | undefined;
      renderToStaticMarkup(
        createElement(() => {
          update = useUpdateScopedSettings();
          return null;
        }),
      );
      const shown = () =>
        applyPendingScopedWrites(
          [environment("Server", { settings: hook.settings! })],
          appAtomRegistry.get(pendingScopedWritesAtom),
        )[0]!.serverConfig!.settings.projectSettingsOverrides[projectId];

      update!({ defaultAutoPull: true });
      update!({ removeAgentCreditsOnMerge: true });
      update!({ enableAgentBrowserAccess: true });
      expect(shown()).toEqual({
        defaultAutoPull: true,
        removeAgentCreditsOnMerge: true,
        enableAgentBrowserAccess: true,
      });

      first.resolve(failure);
      await secondSent.promise;
      expect(hook.persistServer).toHaveBeenLastCalledWith({
        environmentId: server.environmentId,
        input: {
          patch: { projectSettingsOverrides: { [projectId]: { removeAgentCreditsOnMerge: true } } },
        },
      });
      expect(shown()).toEqual({ removeAgentCreditsOnMerge: true, enableAgentBrowserAccess: true });
      second.resolve(failure);
    });
  });
});

describe("partial object patches at project scope", () => {
  it("completes a writing style field patch from the target's effective value", () => {
    const environmentId = EnvironmentId.make("laptop");
    const projectId = ProjectId.make("fleet");
    const member = {
      id: projectId,
      environmentId,
      physicalProjectKey: "laptop:/repo",
      environmentLabel: "Laptop",
      title: "fleet",
      workspaceRoot: "/repo",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            mode: "custom" as const,
            customInstructions: "Keep it short.",
            followChangeRequestTemplates: false,
          },
        },
      },
    };
    const plan = planScopedSettingsPatch(
      {
        kind: "project",
        group: {} as never,
        environmentId: null,
        label: "fleet",
        members: [member as never],
        environmentIds: [environmentId],
      },
      [
        {
          environmentId,
          label: "Laptop",
          connection: { phase: "connected" },
          serverConfig: {
            settings,
          },
        },
      ],
      { sourceControlWritingStyle: { customInstructions: "Be terse." } },
    );
    expect(plan.serverWrites[0]?.patch).toEqual({
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            mode: "custom",
            customInstructions: "Be terse.",
            followChangeRequestTemplates: false,
          },
        },
      },
    });
  });
});

describe("model selection patches at project scope", () => {
  const codex = ProviderInstanceId.make("codex");
  const claude = ProviderInstanceId.make("claudeAgent");
  const saved = {
    instanceId: codex,
    model: "gpt-5.6",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const customized = environment("Server", {
    settings: {
      projectSettingsOverrides: {
        [projectId]: {
          defaultModelSelection: saved,
          defaultDelegateModelSelection: saved,
          sourceControlWriterModelSelection: saved,
          reviewGuideModelSelection: saved,
          textGenerationModelSelection: saved,
        },
      },
    },
  });

  // regression: #16581 changing a project's model kept the old model's options
  it("replaces old options when changing model selections", () => {
    const plan = planScopedSettingsPatch(checkout, [customized], {
      defaultModelSelection: { instanceId: claude, model: "claude-opus-4-8" },
      defaultDelegateModelSelection: { instanceId: claude, model: "claude-opus-4-8" },
      sourceControlWriterModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      reviewGuideModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      textGenerationModelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
    });
    expect(plan.serverWrites[0]?.patch.projectSettingsOverrides?.[projectId]).toEqual({
      defaultModelSelection: { instanceId: claude, model: "claude-opus-4-8" },
      defaultDelegateModelSelection: { instanceId: claude, model: "claude-opus-4-8" },
      sourceControlWriterModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      reviewGuideModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      textGenerationModelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
    });
  });
});

describe("listScopedDelegateRoles", () => {
  const withCustom = environment("With", {
    settings: { delegateRoles: { security: { description: "audit auth" } } },
  });
  const withoutCustom = environment("Without", { settings: { delegateRoles: {} } });
  const withTarget = { settings: withCustom.serverConfig!.settings };
  const withoutTarget = { settings: withoutCustom.serverConfig!.settings };

  it("includes custom roles from every target and flags a missing custom role", () => {
    const scoped = listScopedDelegateRoles(withoutTarget, [withoutTarget, withTarget]);
    expect(scoped.map(({ role }) => role.id)).toEqual([
      "explorer",
      "implementer",
      "verifier",
      "reviewer",
      "advisor",
      "security",
    ]);
    expect(scoped.find(({ role }) => role.id === "security")?.missingFromSomeTarget).toBe(true);
    expect(scoped.find(({ role }) => role.id === "reviewer")?.missingFromSomeTarget).toBe(false);
  });

  it("keeps single-target ordering and state", () => {
    const scoped = listScopedDelegateRoles(withTarget, [withTarget]);
    expect(scoped.map(({ role }) => role.id)).toEqual([
      "explorer",
      "implementer",
      "verifier",
      "reviewer",
      "advisor",
      "security",
    ]);
    expect(scoped.every(({ missingFromSomeTarget }) => !missingFromSomeTarget)).toBe(true);
  });

  it("tolerates prototype-named roles and null prompts", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const env = environment("Proto", {
      settings: {
        delegateRoles: {
          constructor: { modelSelection: { instanceId, model: "gpt-5.4" } },
          reviewer: { prompt: null },
        },
      },
    });
    const target = { settings: env.serverConfig!.settings };
    const scoped = listScopedDelegateRoles(target, [target]);
    expect(scoped.find(({ role }) => role.id === "constructor")?.role.modelSelection).toEqual({
      instanceId,
      model: "gpt-5.4",
    });
    expect(scoped.find(({ role }) => role.id === "reviewer")?.role.prompt).toBeNull();
  });

  it("tracks mixed role fields independently and compares model options by value", () => {
    const codex = ProviderInstanceId.make("codex");
    const withModel = environment("WithModel", {
      settings: {
        delegateRoles: {
          reviewer: {
            modelSelection: {
              instanceId: codex,
              model: "gpt-5.4",
              options: [
                { id: "effort", value: "high" },
                { id: "fast", value: true },
              ],
            },
          },
        },
      },
    });
    const reorderedOptions = environment("Reordered", {
      settings: {
        delegateRoles: {
          reviewer: {
            modelSelection: {
              instanceId: codex,
              model: "gpt-5.4",
              options: [
                { id: "fast", value: true },
                { id: "effort", value: "high" },
              ],
            },
          },
        },
      },
    });
    const withoutModel = environment("WithoutModel", {
      settings: { delegateRoles: {} },
    });

    const targetWithModel = { settings: withModel.serverConfig!.settings };
    const targetReordered = { settings: reorderedOptions.serverConfig!.settings };
    const targetWithoutModel = { settings: withoutModel.serverConfig!.settings };

    const reviewerDiffModel = listScopedDelegateRoles(targetWithModel, [
      targetWithModel,
      targetWithoutModel,
    ]).find(({ role }) => role.id === "reviewer")!;
    expect(
      resolveScopedDelegateRoleState(
        targetWithModel,
        [targetWithModel, targetWithoutModel],
        reviewerDiffModel,
      ),
    ).toEqual({
      enabledMixed: false,
      modelMixed: true,
      promptMixed: false,
      detailsMixed: false,
      hasAnyModelOverride: true,
    });

    const reviewerSameModel = listScopedDelegateRoles(targetWithModel, [
      targetWithModel,
      targetReordered,
    ]).find(({ role }) => role.id === "reviewer")!;
    expect(
      resolveScopedDelegateRoleState(
        targetWithModel,
        [targetWithModel, targetReordered],
        reviewerSameModel,
      ).modelMixed,
    ).toBe(false);
  });
});

describe("delegateRoles patches at environment and project scope", () => {
  const codex = ProviderInstanceId.make("codex");
  const claude = ProviderInstanceId.make("claudeAgent");
  const saved = {
    instanceId: codex,
    model: "gpt-5.6",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const savedImplementation = {
    instanceId: claude,
    model: "claude-opus-4-8",
    options: [{ id: "effort", value: "max" }],
  };

  it("merges role entries without leaking options and deletes null roles at environment/all scope", () => {
    const envWithRoles = environment("Server", {
      settings: {
        delegateRoles: {
          reviewer: { modelSelection: saved, prompt: "Review the diff." },
          security: { modelSelection: savedImplementation, description: "audit auth" },
        },
      },
    });
    const otherEnv = environment("Laptop", {
      settings: {
        delegateRoles: {
          reviewer: { modelSelection: saved },
        },
      },
    });
    const envScope = resolveSettingsScope(
      { machine: envWithRoles.environmentId },
      [],
      [envWithRoles, otherEnv],
    );
    const patch: ScopedSettingsPatch = {
      delegateRoles: {
        reviewer: { modelSelection: { instanceId: claude, model: "claude-sonnet-4-6" } },
        security: null,
      },
    };

    const envPlan = planScopedSettingsPatch(envScope, [envWithRoles, otherEnv], patch);
    expect(envPlan.serverWrites).toHaveLength(1);
    expect(envPlan.serverWrites[0]?.patch).toEqual(patch);
    const updated = applyServerSettingsPatch(
      envWithRoles.serverConfig!.settings,
      envPlan.serverWrites[0]!.patch,
    );
    expect(updated.delegateRoles).toEqual({
      reviewer: {
        modelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
        prompt: "Review the diff.",
      },
    });
    expect(updated.delegateRoles.reviewer?.modelSelection?.options).toBeUndefined();

    const allScope = resolveSettingsScope({}, [], [envWithRoles, otherEnv]);
    const allPlan = planScopedSettingsPatch(allScope, [envWithRoles, otherEnv], patch);
    expect(allPlan.serverWrites).toHaveLength(2);
    for (const write of allPlan.serverWrites) {
      expect(write.patch).toEqual(patch);
      const next = applyServerSettingsPatch(write.previous, write.patch);
      expect(next.delegateRoles.reviewer?.modelSelection).toEqual({
        instanceId: claude,
        model: "claude-sonnet-4-6",
      });
      expect("security" in next.delegateRoles).toBe(false);
    }
  });

  it("keeps explicit inheritance when resetting a project role model with no environment model", () => {
    const projectOnlyModel = environment("Server", {
      settings: {
        delegateRoles: { reviewer: { prompt: "Environment review prompt." } },
        projectSettingsOverrides: {
          [projectId]: { delegateRoles: { reviewer: { modelSelection: saved } } },
        },
      },
    });

    const plan = planScopedSettingsPatch(checkout, [projectOnlyModel], {
      delegateRoles: { reviewer: { modelSelection: null } },
    });
    const override =
      plan.serverWrites[0]?.patch.projectSettingsOverrides?.[projectId]?.delegateRoles;
    expect(override).toEqual({ reviewer: { modelSelection: null } });

    const applied = applyServerSettingsPatch(
      projectOnlyModel.serverConfig!.settings,
      plan.serverWrites[0]!.patch,
    );
    expect(
      resolveProjectSettings(applied, projectId).settings.delegateRoles.reviewer?.modelSelection,
    ).toBeNull();
  });

  it("updates and suppresses roles at project scope without copying unrelated environment roles or leaking options", () => {
    const customized = environment("Server", {
      settings: {
        delegateRoles: {
          research: { modelSelection: saved, prompt: "Environment research prompt." },
          reviewer: { modelSelection: saved, prompt: "Environment review prompt." },
        },
        projectSettingsOverrides: {
          [projectId]: {
            delegateRoles: {
              reviewer: { modelSelection: saved },
              test: { modelSelection: savedImplementation, prompt: "Project test prompt." },
            },
          },
        },
      },
    });

    const updatePlan = planScopedSettingsPatch(checkout, [customized], {
      delegateRoles: {
        reviewer: {
          modelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
          prompt: "Project review prompt.",
          description: "Project review description",
        },
      },
    });
    const updateOverride =
      updatePlan.serverWrites[0]?.patch.projectSettingsOverrides?.[projectId]?.delegateRoles;
    expect(updateOverride).toEqual({
      reviewer: {
        modelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
        prompt: "Project review prompt.",
        description: "Project review description",
      },
      test: { modelSelection: savedImplementation, prompt: "Project test prompt." },
    });
    expect(updateOverride && "research" in updateOverride).toBe(false);
    expect(updateOverride?.reviewer?.modelSelection?.options).toBeUndefined();

    const nullPlan = planScopedSettingsPatch(checkout, [customized], {
      delegateRoles: {
        research: null,
        test: null,
      },
    });
    const nullOverride =
      nullPlan.serverWrites[0]?.patch.projectSettingsOverrides?.[projectId]?.delegateRoles;
    expect(nullOverride).toEqual({
      reviewer: { modelSelection: saved },
      research: null,
    });
    expect(nullOverride && "test" in nullOverride).toBe(false);

    const applied = applyServerSettingsPatch(
      customized.serverConfig!.settings,
      nullPlan.serverWrites[0]!.patch,
    );
    expect(resolveProjectSettings(applied, projectId).settings.delegateRoles).toEqual({
      reviewer: { modelSelection: saved, prompt: "Environment review prompt." },
    });
  });

  it("omits delegateRoles when deleting the last project-only role and skips already-inheriting targets on reset", () => {
    const withProjectRole = environment("Server", {
      settings: {
        delegateRoles: {},
        projectSettingsOverrides: {
          [projectId]: { delegateRoles: { docs: { description: "docs" } } },
        },
      },
    });
    const deletePlan = planScopedSettingsPatch(checkout, [withProjectRole], {
      delegateRoles: { docs: null },
    });
    const deleteOverride = deletePlan.serverWrites[0]?.patch.projectSettingsOverrides?.[projectId];
    expect(deleteOverride).toEqual({});
    expect(deleteOverride && "delegateRoles" in deleteOverride).toBe(false);

    const projectAId = ProjectId.make("project-a");
    const projectBId = ProjectId.make("project-b");
    const envA = environment("EnvA", {
      settings: {
        delegateRoles: {},
        projectSettingsOverrides: {
          [projectAId]: { delegateRoles: { reviewer: { modelSelection: saved } } },
        },
      },
    });
    const envB = environment("EnvB", {
      settings: { delegateRoles: {} },
    });
    const projectScope = {
      kind: "project" as const,
      group: {} as never,
      environmentId: null,
      label: "Shared",
      members: [
        { environmentId: envA.environmentId, id: projectAId, label: "EnvA" } as never,
        { environmentId: envB.environmentId, id: projectBId, label: "EnvB" } as never,
      ],
      environmentIds: [envA.environmentId, envB.environmentId],
    };
    const resetPlan = planDelegateRoleModelReset(projectScope, [envA, envB], "reviewer");
    expect(resetPlan.serverWrites).toHaveLength(1);
    expect(resetPlan.serverWrites[0]?.environmentId).toBe(envA.environmentId);
    expect(
      resetPlan.serverWrites[0]?.patch.projectSettingsOverrides?.[projectAId]?.delegateRoles,
    ).toEqual({ reviewer: { modelSelection: null } });
  });
});
