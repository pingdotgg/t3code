import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { createModelFavoriteWrites } from "../providerModels.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { squashAtomCommandFailure } from "./runtime.ts";
import {
  planEnvironmentPatches,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  settingsFilterScope,
} from "./scopedServerSettings.ts";
import {
  applyPendingScopedWrites,
  createScopedSettingsWriter,
  pendingScopedWritesAtom,
  saveEnvironmentSettingsWith,
} from "./scopedSettingsWriter.ts";

const projectId = ProjectId.make("project");

function environment(id: string, settings: ServerSettings = DEFAULT_SERVER_SETTINGS) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: { phase: "connected" as const },
    serverConfig: { settings },
  };
}

const laptop = environment("Laptop");
const server = environment("Server");
const all = settingsFilterScope([laptop, server], null);
const checkout = settingsFilterScope(
  [server],
  [{ environmentId: server.environmentId, id: projectId }],
);

interface Request {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly patch: ServerSettingsPatch };
}

function writer(options: {
  readonly update: (request: Request) => Promise<ServerSettings>;
  readonly copy?: () => ServerSettings;
}) {
  const registry = AtomRegistry.make();
  const update = vi.fn(options.update);
  const write = createScopedSettingsWriter({
    registry,
    updateSettings: {
      label: "update settings",
      run: (_registry, request) => Effect.promise(() => update(request)),
    },
    readSettings: options.copy ?? (() => DEFAULT_SERVER_SETTINGS),
    deniesScope: () => false,
    isServerCurrent: (version) => version === "999.0.0",
  });
  return { registry, update, write };
}

describe("scoped settings writer", () => {
  describe("an environment that saves but drops keys it does not know", () => {
    const outcome = async (
      target: Parameters<ReturnType<typeof writer>["write"]>[0][number],
      reviewGuidesEnabled: boolean,
    ) => {
      const { write } = writer({
        update: async ({ environmentId }) => ({
          ...DEFAULT_SERVER_SETTINGS,
          reviewGuidesEnabled: environmentId === laptop.environmentId && reviewGuidesEnabled,
        }),
      });
      const result = await write([laptop, target], (current) =>
        planScopedSettingsPatch(all, current, { reviewGuidesEnabled }),
      );
      return {
        saved: result.savedEnvironments.map(({ label }) => label),
        failed: result.failedEnvironments.map(({ label, message }) => ({ label, message })),
      };
    };

    it("reports a dropped toggle", async () => {
      expect(await outcome(server, true)).toEqual({
        saved: [laptop.label],
        failed: [
          {
            label: server.label,
            message: "This environment does not support this setting. Update T3 Code on it.",
          },
        ],
      });

      const { write } = writer({ update: async () => DEFAULT_SERVER_SETTINGS });
      const single = await saveEnvironmentSettingsWith(write, server, {
        reviewGuidesEnabled: true,
      });
      expect(single._tag === "Failure" && squashAtomCommandFailure(single)).toMatchObject({
        message: "This environment does not support this setting. Update T3 Code on it.",
      });
    });

    it("does not tell the user to update an environment newer than this app", async () => {
      // A newer server drops a key retired after this client shipped.
      const newerServer = {
        ...server,
        serverConfig: { ...server.serverConfig, environment: { serverVersion: "999.0.0" } },
      };
      const { failed } = await outcome(newerServer, true);
      expect(failed).toHaveLength(1);
      expect(failed[0]!.message).not.toContain("Update T3 Code on it");
    });

    it("accepts a write that matches what the environment already had", async () => {
      expect(await outcome(server, false)).toEqual({
        saved: [laptop.label, server.label],
        failed: [],
      });
    });

    it("accepts a replaced secret, which comes back as the same marker", async () => {
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        observability: {
          otlpTracesUrl: "https://collector.example/v1/traces?key=%3Credacted%3E",
          otlpMetricsUrl: "",
          otlpLogsUrl: "",
        },
      };
      const { write } = writer({ update: async () => settings, copy: () => settings });
      const result = await write([environment("Server", settings)], (current) =>
        planEnvironmentPatches(current, () => ({
          observability: { otlpTracesUrl: "https://collector.example/v1/traces?key=new" },
        })),
      );
      expect(result.failedEnvironments).toEqual([]);
    });

    it("accepts an edited text generator, and reports an ignored edit", async () => {
      const id = ProviderInstanceId.make("generator");
      const generator = {
        kind: "openaiCompatible",
        label: "Local",
        baseUrl: "https://llm.example/v1",
        apiKey: "••••••",
        enabled: true,
      } as const;
      const settings = { ...DEFAULT_SERVER_SETTINGS, textGenerators: { [id]: generator } };
      const edit = (ignored: boolean) => {
        const { write } = writer({
          update: async ({ input }) =>
            ignored ? settings : applyServerSettingsPatch(settings, input.patch),
          copy: () => settings,
        });
        return write([environment("Server", settings)], (current) =>
          planEnvironmentPatches(current, () => ({
            textGenerators: { [id]: { update: { ...generator, enabled: false } } },
          })),
        );
      };
      expect((await edit(false)).failedEnvironments).toEqual([]);
      expect((await edit(true)).failedEnvironments).toHaveLength(1);
    });

    it("accepts a token saved under the host's lowercase name, and reports an ignored reset", async () => {
      const failures = async (
        settings: ServerSettings,
        patch: ServerSettingsPatch,
        saved: ServerSettings,
      ) => {
        const { write } = writer({ update: async () => saved, copy: () => settings });
        const result = await write([environment("Server", settings)], (current) =>
          planEnvironmentPatches(current, () => patch),
        );
        return result.failedEnvironments.length;
      };
      const hosts = (host: string, token: string) => ({
        sourceControlHosts: { github: { tokens: { [host]: token } } },
      });
      expect(
        await failures(DEFAULT_SERVER_SETTINGS, hosts("GitHub.Example.com", "token"), {
          ...DEFAULT_SERVER_SETTINGS,
          ...hosts("github.example.com", "••••••"),
        }),
      ).toBe(0);

      const kept = { enableAgentBrowserAccess: false };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { ...kept, defaultAutoPull: true } },
      };
      const reset = { projectSettingsOverrides: { [projectId]: kept } };
      expect(await failures(settings, reset, settings)).toBe(1);
    });

    it("reports a tool approval revoke only when the server kept the approval", async () => {
      const approval = {
        projectId,
        instanceId: ProviderInstanceId.make("codex"),
        server: "t3-code" as const,
        tool: "read_file",
      };
      const settings = { ...DEFAULT_SERVER_SETTINGS, codexMcpToolApprovals: [approval] };
      const revoke = async (kept: boolean) => {
        const { write } = writer({
          update: async ({ input }) =>
            kept ? settings : applyServerSettingsPatch(settings, input.patch),
          copy: () => settings,
        });
        const result = await write([environment("Server", settings)], (current) =>
          planEnvironmentPatches(current, () => ({ revokeCodexMcpToolApprovals: [approval] })),
        );
        return result.failedEnvironments.length;
      };
      expect(await revoke(false)).toBe(0);
      expect(await revoke(true)).toBe(1);
    });
  });

  it("sends a star changed while disconnected once the environment is back", async () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, favorites: [] };
    let connected = false;
    const { registry, update, write } = writer({
      update: async ({ input }) => {
        if (!connected) {
          throw new EnvironmentRpcUnavailableError({
            environmentId: server.environmentId,
            message: "Server is not connected.",
          });
        }
        return applyServerSettingsPatch(settings, input.patch);
      },
      copy: () => settings,
    });
    const sessions = Atom.make(0).pipe(Atom.keepAlive);
    const favorites = createModelFavoriteWrites();
    const star = {
      provider: ProviderInstanceId.make("codex"),
      model: "gpt",
      favorite: true,
    };
    const failed = await favorites.save({
      environmentId: server.environmentId,
      registry,
      settings: Atom.make(settings),
      sessions,
      patch: { setModelFavorites: [star] },
      // The page's copy still says offline when the new session is counted.
      send: (patch) =>
        saveEnvironmentSettingsWith(
          write,
          { ...environment("Server", settings), connection: { phase: "offline" } },
          patch,
        ),
    });
    expect(failed).toBeNull();
    expect(favorites.read()).toHaveLength(1);

    connected = true;
    update.mockClear();
    registry.set(sessions, 1);
    await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update).toHaveBeenCalledWith({
      environmentId: server.environmentId,
      input: { patch: { setModelFavorites: [star] } },
    });
  });

  it("waits for every target and names the ones that failed", async () => {
    const third = environment("Third");
    const { write } = writer({
      update: async ({ environmentId, input }) => {
        if (environmentId === server.environmentId) {
          throw new EnvironmentAuthorizationError({
            requiredScope: "settings:write",
            message: "This connection lacks permission to change settings.",
          });
        }
        return applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, input.patch);
      },
    });
    const environments = [laptop, server, third];
    const result = await write(environments, (current) =>
      planScopedSettingsPatch(settingsFilterScope(environments, null), current, {
        enableAgentBrowserAccess: false,
      }),
    );
    expect(result.savedEnvironments.map(({ label }) => label)).toEqual([laptop.label, third.label]);
    expect(result.failedEnvironments).toMatchObject([
      { label: server.label, message: "This connection lacks permission to change settings." },
    ]);
  });

  describe("rapid project saves on one environment", () => {
    const saving = (copy: () => ServerSettings) => {
      let stored = copy();
      const save = async ({ input }: { readonly input: Request["input"] }) => {
        stored = applyServerSettingsPatch(stored, input.patch);
        return stored;
      };
      const { update, write } = writer({ update: save, copy });
      return {
        update,
        /** Another client saves. */
        save,
        stored: () => stored,
        write: (plan: Parameters<typeof write>[1]) => write([environment("Server", copy())], plan),
      };
    };

    // regression: #18426 rapid project saves rebuilt overrides from a copy that trailed them
    it("keeps every edit and reset while the client's copy trails its saves", async () => {
      let copy: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
      };
      // No config push arrives, so the client's copy stays as it was before the first save.
      const host = saving(() => copy);
      const save = host.write;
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
      copy = await host.update.mock.results[0]!.value;
      await save((current) =>
        planScopedSettingsPatch(checkout, current, { defaultThreadEnvMode: "worktree" }),
      );
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        defaultAutoPull: true,
        removeAgentCreditsOnMerge: true,
        defaultThreadEnvMode: "worktree",
      });
    });

    it("holds a second page's change until the first page's save is answered, and keeps both", async () => {
      const answer = Promise.withResolvers<void>();
      const sent = Promise.withResolvers<void>();
      const host = saving(() => DEFAULT_SERVER_SETTINGS);
      host.update.mockImplementationOnce(async (request) => {
        sent.resolve();
        await answer.promise;
        return host.save(request);
      });
      const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt" };
      const first = host.write((current) =>
        planScopedSettingsPatch(checkout, current, { defaultModelSelection: model }),
      );
      await sent.promise;
      const second = host.write((current) =>
        planScopedSettingsPatch(checkout, current, { defaultAutoPull: true }),
      );
      expect(host.update).toHaveBeenCalledOnce();
      answer.resolve();
      await Promise.all([first, second]);
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        defaultModelSelection: model,
        defaultAutoPull: true,
      });
    });

    it("keeps a state another client restores once its own saves have come back", async () => {
      let copy: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const host = saving(() => copy);
      const edit = async (patch: ServerSettingsPatch) => {
        await host.write((current) => planScopedSettingsPatch(checkout, current, patch));
        copy = host.stored();
      };
      await edit({ defaultAutoPull: true });
      const restored = host.stored().projectSettingsOverrides[projectId]!;
      await edit({ removeAgentCreditsOnMerge: true });
      // Another client restores the first save's override, and its push reaches this client.
      await host.save({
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
      const host = saving(() => copy);
      const edit = (patch: ServerSettingsPatch) =>
        host.write((current) => planScopedSettingsPatch(checkout, current, patch));
      await edit({ defaultAutoPull: true });
      await edit({ defaultAutoPull: false });
      await edit({ defaultAutoPull: true });
      const [first, second] = await Promise.all(host.update.mock.results.map(({ value }) => value));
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
      const host = saving(() => copy);
      const edit = (patch: ServerSettingsPatch) =>
        host.write((current) => planScopedSettingsPatch(checkout, current, patch));
      host.update.mockRejectedValueOnce(new Error("Disconnected"));
      expect((await edit({ defaultAutoPull: true })).failedEnvironments).toMatchObject([
        { message: "Disconnected" },
      ]);
      expect((await edit({ defaultAutoPull: true })).savedEnvironments).toHaveLength(1);
      // Another client replaces the override, and its push reaches this client.
      await host.save({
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

    it("keeps a reopened model picker on the latest choice until newer settings arrive", async () => {
      let copy: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const replies: ServerSettings[] = [];
      const { registry, write } = writer({
        update: async ({ input }) => {
          const saved = applyServerSettingsPatch(replies.at(-1) ?? copy, input.patch);
          replies.push(saved);
          return saved;
        },
        copy: () => copy,
      });
      const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt" };
      const pick = (defaultModelSelection: typeof model | null) =>
        write([environment("Server", copy)], (current) =>
          planScopedSettingsPatch(checkout, current, { defaultModelSelection }),
        );
      const shown = () =>
        applyPendingScopedWrites(
          [environment("Server", copy)],
          registry.get(pendingScopedWritesAtom),
        )[0]!.serverConfig.settings.projectSettingsOverrides[projectId]?.defaultModelSelection;

      const first = pick(model);
      const second = pick(null);
      expect(shown()).toBeNull();
      await Promise.all([first, second]);
      expect(shown()).toBeNull();
      // The first pick is reported, then another client picks a model.
      copy = replies[0]!;
      expect(shown()).toBeNull();
      const other = { ...model, model: "other" };
      copy = applyServerSettingsPatch(replies[1]!, {
        projectSettingsOverrides: { [projectId]: { defaultModelSelection: other } },
      });
      expect(shown()).toEqual(other);
    });

    it("keeps showing a second save when the first one is reported after it", async () => {
      let copy: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const replies: ServerSettings[] = [];
      const { registry, write } = writer({
        update: async ({ input }) => {
          replies.push(applyServerSettingsPatch(replies.at(-1) ?? copy, input.patch));
          return replies.at(-1)!;
        },
        copy: () => copy,
      });
      const all = settingsFilterScope([server], null);
      const edit = (patch: ServerSettingsPatch) =>
        write([environment("Server", copy)], (current) =>
          planScopedSettingsPatch(all, current, patch),
        );
      const shown = () => {
        const { settings } = applyPendingScopedWrites(
          [environment("Server", copy)],
          registry.get(pendingScopedWritesAtom),
        )[0]!.serverConfig;
        return [settings.enableAgentBrowserAccess, settings.defaultAutoPull];
      };
      await edit({ enableAgentBrowserAccess: false });
      await edit({ defaultAutoPull: true });
      copy = { ...replies[0]! };
      expect(shown()).toEqual([false, true]);
      // Another device turns it off again, among other changes.
      copy = { ...replies[1]!, defaultAutoPull: false, keepAwakeWhileAgentsWork: false };
      expect(shown()).toEqual([false, false]);
    });

    it("follows the environment when no newer settings come after a save", async () => {
      vi.useFakeTimers();
      onTestFinished(() => void vi.useRealTimers());
      // Another device undoes the change before it is reported, so the held copy stays the same.
      const { registry, update, write } = writer({
        update: async ({ input }) => applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, input.patch),
      });
      const shown = () =>
        applyPendingScopedWrites([server], registry.get(pendingScopedWritesAtom))[0]!.serverConfig
          .settings.projectSettingsOverrides[projectId];
      await write([server], (current) =>
        planScopedSettingsPatch(checkout, current, { defaultAutoPull: true }),
      );
      expect(shown()).toEqual({ defaultAutoPull: true });
      await vi.runAllTimersAsync();
      expect(shown()).toBeUndefined();
      // The undone change stays undone when this device saves another one.
      await write([server], (current) =>
        planScopedSettingsPatch(checkout, current, { removeAgentCreditsOnMerge: true }),
      );
      expect(update).toHaveBeenLastCalledWith({
        environmentId: server.environmentId,
        input: {
          patch: { projectSettingsOverrides: { [projectId]: { removeAgentCreditsOnMerge: true } } },
        },
      });
    });

    it("shows every queued edit, and drops an earlier edit once its save fails", async () => {
      const first = Promise.withResolvers<ServerSettings>();
      const second = Promise.withResolvers<ServerSettings>();
      const secondSent = Promise.withResolvers<void>();
      const { registry, update, write } = writer({ update: () => first.promise });
      update.mockReturnValueOnce(first.promise).mockImplementationOnce(() => {
        secondSent.resolve();
        return second.promise;
      });
      const edit = (patch: ServerSettingsPatch) =>
        write([server], (current) => planScopedSettingsPatch(checkout, current, patch));
      const shown = () =>
        applyPendingScopedWrites([server], registry.get(pendingScopedWritesAtom))[0]!.serverConfig
          .settings.projectSettingsOverrides[projectId];

      void edit({ defaultAutoPull: true });
      void edit({ removeAgentCreditsOnMerge: true });
      const last = edit({ enableAgentBrowserAccess: true });
      expect(shown()).toEqual({
        defaultAutoPull: true,
        removeAgentCreditsOnMerge: true,
        enableAgentBrowserAccess: true,
      });

      first.reject(new Error("Disconnected"));
      await secondSent.promise;
      expect(update).toHaveBeenLastCalledWith({
        environmentId: server.environmentId,
        input: {
          patch: { projectSettingsOverrides: { [projectId]: { removeAgentCreditsOnMerge: true } } },
        },
      });
      expect(shown()).toEqual({ removeAgentCreditsOnMerge: true, enableAgentBrowserAccess: true });
      second.reject(new Error("Disconnected"));
      await last;
      expect(shown()).toBeUndefined();
    });
  });
});
