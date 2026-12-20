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
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  applyPendingScopedWrites,
  createScopedSettingsWriter,
  listProjectOverrides,
  pendingScopedWritesAtom,
  persistScopedSettingsPatch,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  scopedSettingsAreMixed,
  scopedSettingsSource,
  selectScopedSettingsEnvironments,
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
  readEnvironment: (() => environment("Server", { settings: hook.settings! })) as never,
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
      const write = createScopedSettingsWriter(() => ({
        ...environment("Server"),
        serverConfig: { settings: copy },
      }));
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
      const write = createScopedSettingsWriter(() => ({
        ...environment("Server"),
        serverConfig: { settings: copy },
      }));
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
      const write = createScopedSettingsWriter(() => ({
        ...environment("Server"),
        serverConfig: { settings: copy },
      }));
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
      const write = createScopedSettingsWriter(() => ({
        ...environment("Server"),
        serverConfig: { settings: copy },
      }));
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
      sourceControlWriterModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      reviewGuideModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      textGenerationModelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
    });
    expect(plan.serverWrites[0]?.patch.projectSettingsOverrides?.[projectId]).toEqual({
      defaultModelSelection: { instanceId: claude, model: "claude-opus-4-8" },
      sourceControlWriterModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      reviewGuideModelSelection: { instanceId: codex, model: "gpt-5.6-mini" },
      textGenerationModelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
    });
  });
});

describe("synced settings local override planning", () => {
  const syncedEnv = (id: string, pinned = false) => {
    const base = environment(id);
    const syncedSettings = pinned
      ? {
          [`host:${encodeURIComponent(base.environmentId)}:threadGroupsEnabled`]: {
            value: false,
            stamp: { ms: 1000, counter: 0, envId: base.environmentId },
          },
        }
      : {};
    return {
      ...base,
      serverConfig: {
        settings: { ...DEFAULT_SERVER_SETTINGS, syncSettingsEnabled: true, syncedSettings },
        environment: { serverVersion: "0.0.0", capabilities: { settingsSync: true } },
      },
    };
  };

  it("drops queued override changes when the destination opts out", async () => {
    const a = syncedEnv("Laptop", true);
    const scope = resolveSettingsScope({ machine: a.environmentId }, [], [a]);
    const write = createScopedSettingsWriter(() => ({
      ...a,
      serverConfig: {
        ...a.serverConfig,
        settings: { ...a.serverConfig.settings, syncSettingsEnabled: false },
      },
    }));
    const persist = vi.fn();
    const plan = (current: Parameters<typeof write>[0]) =>
      planScopedSettingsPatch(scope, current, {
        settingsSyncLocalOverrides: { threadGroupsEnabled: false },
      });
    expect(plan([a]).serverWrites).toHaveLength(1);
    const outcome = await write([a], plan, persist, vi.fn());
    expect(persist).not.toHaveBeenCalled();
    expect(outcome.failedEnvironments.map(({ environmentId }) => environmentId)).toEqual([
      a.environmentId,
    ]);
  });

  it("applies explicit bulk cleanup edits even with a legacy cleanup pin", () => {
    const a = syncedEnv("Laptop");
    const b = syncedEnv("Server");
    const pinned = {
      ...a,
      serverConfig: {
        ...a.serverConfig,
        settings: {
          ...a.serverConfig.settings,
          worktreeCleanup: { mode: "off" as const },
          syncedSettings: {
            "host:Laptop:storageCleanup": {
              value: DEFAULT_SERVER_SETTINGS.storageCleanup,
              stamp: { ms: 1000, counter: 0, envId: a.environmentId },
            },
          },
        },
      },
    };
    const plan = planScopedSettingsPatch(all, [pinned, b], {
      storageCleanup: { worktreeOnDelete: true },
    });
    expect(plan.serverWrites.map((write) => write.environmentId)).toEqual([
      a.environmentId,
      b.environmentId,
    ]);
    for (const write of plan.serverWrites) {
      expect(write.patch.settingsSyncLocalOverrides).toBeUndefined();
      expect(
        resolveWorktreeCleanup(applyServerSettingsPatch(write.previous, write.patch), null)
          .worktreeOnDelete,
      ).toBe(true);
    }
    const machine = resolveSettingsScope({ machine: a.environmentId }, [], [pinned, b]);
    const local = planScopedSettingsPatch(machine, [pinned, b], {
      storageCleanup: { logsAfterDays: 30 },
    });
    expect(local.serverWrites[0]?.patch).toEqual({ storageCleanup: { logsAfterDays: 30 } });
  });

  it("keeps a named write local when a sole server enables sync before applying it", () => {
    const a = syncedEnv("Laptop");
    const disabled = {
      ...a,
      serverConfig: {
        ...a.serverConfig,
        settings: { ...a.serverConfig.settings, syncSettingsEnabled: false },
      },
    };
    const scope = resolveSettingsScope({ machine: a.environmentId }, [], [disabled]);
    expect(
      planScopedSettingsPatch(scope, [disabled], { threadGroupsEnabled: true }).serverWrites[0]
        ?.patch,
    ).toEqual({
      threadGroupsEnabled: true,
      settingsSyncLocalOverrides: { threadGroupsEnabled: true },
    });
  });

  it("pins machine edits and sends plain writes in All scope", () => {
    const [a, b, pinnedA] = [syncedEnv("Laptop"), syncedEnv("Server"), syncedEnv("Laptop", true)];
    const cases = [
      [
        resolveSettingsScope({ machine: a.environmentId }, [], [a, b]),
        [a, b],
        undefined,
        [
          {
            environmentId: a.environmentId,
            patch: {
              threadGroupsEnabled: true,
              settingsSyncLocalOverrides: { threadGroupsEnabled: true },
            },
          },
        ],
      ],
      [
        resolveSettingsScope({}, [], [pinnedA]),
        [pinnedA],
        { singleEnvironment: true },
        [
          {
            environmentId: pinnedA.environmentId,
            patch: {
              threadGroupsEnabled: true,
              settingsSyncLocalOverrides: { threadGroupsEnabled: true },
            },
          },
        ],
      ],
      [
        resolveSettingsScope({}, [], [a, b]),
        [a, b],
        undefined,
        [
          { environmentId: a.environmentId, patch: { threadGroupsEnabled: true } },
          { environmentId: b.environmentId, patch: { threadGroupsEnabled: true } },
        ],
      ],
    ] as const;

    for (const [scope, envs, options, expected] of cases) {
      const plan = planScopedSettingsPatch(scope, envs, { threadGroupsEnabled: true }, options);
      expect(
        plan.serverWrites.map(({ environmentId, patch }) => ({ environmentId, patch })),
      ).toEqual(expected);
    }
  });
});
