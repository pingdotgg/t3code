import {
  modelOverrideSwitch,
  turnsOnModelOverride,
} from "@t3tools/client-runtime/scoped-model-selection";
import {
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  settingsFilterScope,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  applyPendingScopedWrites,
  createScopedSettingsWriter,
  pendingScopedWritesAtom,
} from "@t3tools/client-runtime/state/scoped-settings-writer";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { defaultModelSelectionsAreMixed, offersScopedModel } from "../../modelSelection";

function environment(id: string, settings: ServerSettings) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: { phase: "connected" as const },
    serverConfig: { settings },
  };
}

const laptop = environment("Laptop", DEFAULT_SERVER_SETTINGS);
const server = environment("Server", DEFAULT_SERVER_SETTINGS);
const all = settingsFilterScope([laptop, server], null);

describe("model selections across environments", () => {
  const local: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "chatgpt",
      email: "work@example.com",
      workspaceId: "team",
      subscriptionAccount: true,
    },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: "gpt-6-luna", name: "Luna", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  };
  const remote = {
    ...local,
    instanceId: ProviderInstanceId.make("codex_server"),
    auth: { ...local.auth, type: "maxplan", email: "Work@example.com" },
  };
  const otherWorkspace = { ...local, auth: { ...local.auth, workspaceId: "other" } };
  const selection = {
    instanceId: local.instanceId,
    model: "gpt-6-luna",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  const onServer = { ...selection, instanceId: remote.instanceId };
  const accountSettings = (account: ServerProvider) => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [account.instanceId]: { driver: account.driver, enabled: true } },
  });
  const localSettings = accountSettings(local);
  const remoteSettings = accountSettings(remote);
  const configured = [environment("Laptop", localSettings), environment("Server", remoteSettings)];
  const options = (providers: readonly ServerProvider[] | undefined) => ({
    modelSource: {
      projectId: null,
      settings: localSettings,
      offersModel: offersScopedModel(DEFAULT_CLIENT_SETTINGS),
      providers: [local],
      providersFor: (id: EnvironmentId) => (id === laptop.environmentId ? [local] : providers),
    },
  });

  const modelTarget = (providers: ServerProvider[], choice: typeof selection | null) => ({
    projectId: null,
    providers,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        providers.map((p) => [p.instanceId, { driver: p.driver }]),
      ),
      defaultModelSelection: choice,
    },
  });
  const laptopChoice = modelTarget([local], selection);
  const mixed = (...targets: ReturnType<typeof modelTarget>[]) =>
    defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, targets);

  it("saves the matching account even when the same ID belongs to another workspace", () => {
    const patch = { defaultModelSelection: selection, textGenerationModelSelection: selection };
    const plan = planScopedSettingsPatch(all, configured, patch, options([otherWorkspace, remote]));
    expect(plan.serverWrites.map((write) => write.patch)).toEqual([
      patch,
      { defaultModelSelection: onServer, textGenerationModelSelection: onServer },
    ]);
  });

  it("treats the same slot as shared when each machine signs in to it differently", () => {
    const apiKey = { ...local, auth: { status: "authenticated" as const, type: "apiKey" } };
    const targets = [configured[0]!, environment("Server", localSettings)];
    const patch = { defaultModelSelection: selection };
    for (const slot of [otherWorkspace, apiKey]) {
      const plan = planScopedSettingsPatch(all, targets, patch, options([slot]));
      expect(plan.serverWrites.map((write) => write.patch)).toEqual([patch, patch]);
      for (const choice of [selection, null]) {
        expect(mixed(modelTarget([local], choice), modelTarget([slot], choice))).toBe(false);
      }
    }
  });

  it("keeps an older server's matching ID without using its email to infer a different ID", () => {
    const { subscriptionAccount: _flag, ...auth } = local.auth;
    const patch = { defaultModelSelection: selection };
    expect(
      planScopedSettingsPatch(
        all,
        [configured[0]!, environment("Server", localSettings)],
        patch,
        options([{ ...local, auth }]),
      ).serverWrites[1]?.patch,
    ).toEqual(patch);
    expect(
      planScopedSettingsPatch(all, configured, patch, options([{ ...remote, auth }])).serverWrites,
    ).toEqual([]);
  });

  it("never redirects a subscription to an API that shadows its ID", () => {
    const patch = { textGenerationModelSelection: selection };
    const settings = {
      ...remoteSettings,
      textGenerators: {
        [remote.instanceId]: {
          kind: "openaiCompatible" as const,
          baseUrl: "https://example.com/v1",
          enabled: true,
          apiKey: "",
        },
      },
    };
    const targets = [configured[0]!, environment("Server", settings)];
    const plan = planScopedSettingsPatch(all, targets, patch, options([remote]));
    expect(plan.unavailableReason).toContain("Server");
    expect(plan.serverWrites).toEqual([]);
  });

  it("compares workspaces and model options consistently from either environment", () => {
    const server = (choice: typeof selection) => modelTarget([otherWorkspace, remote], choice);
    expect(mixed(laptopChoice, server(onServer))).toBe(false);
    expect(mixed(server(onServer), laptopChoice)).toBe(false);
    expect(mixed(laptopChoice, server(selection))).toBe(true);
    expect(mixed(modelTarget([], selection), laptopChoice, server(selection))).toBe(true);
    const noWorkspace = { ...local, auth: { ...local.auth, workspaceId: undefined } };
    expect(mixed(laptopChoice, modelTarget([noWorkspace], selection))).toBe(false);
    const high = { ...onServer, options: [{ id: "reasoningEffort", value: "high" }] };
    expect(mixed(laptopChoice, server(high))).toBe(true);
  });

  it("turns a mixed override on, and clears it only when no other machine has the model", () => {
    const key = "sourceControlWriterModelSelection";
    const targets = resolveScopedSettingsTargets(all, [
      environment("Laptop", { ...localSettings, [key]: selection }),
      environment("Server", localSettings),
    ]);
    expect(modelOverrideSwitch(targets, key)).toEqual({
      overridden: true,
      switchState: { checked: false, mixed: true },
    });
    const turnsOn = (providers: ServerProvider[]) =>
      turnsOnModelOverride(targets, options(providers).modelSource, key, selection);
    expect(turnsOn([local])).toBe(true);
    expect(turnsOn([])).toBe(false);
  });

  it("saves a project's model under the ID its account has on each machine", () => {
    const project = ProjectId.make("project");
    const scope = settingsFilterScope(
      configured,
      configured.map(({ environmentId }) => ({ environmentId, id: project })),
    );
    const patch = { defaultModelSelection: selection };
    const plan = planScopedSettingsPatch(scope, configured, patch, options([remote]));
    expect(plan.serverWrites.map((write) => write.patch.projectSettingsOverrides)).toEqual([
      { [project]: { defaultModelSelection: selection } },
      { [project]: { defaultModelSelection: onServer } },
    ]);
  });

  it("does not send a queued model choice after the destination account disappears", async () => {
    const readSettings = (id: EnvironmentId) =>
      id === laptop.environmentId ? localSettings : remoteSettings;
    const registry = AtomRegistry.make();
    const sent: [EnvironmentId, ServerSettingsPatch][] = [];
    let finishEarlierSave = () => {};
    const earlierSave = new Promise<void>((resolve) => (finishEarlierSave = resolve));
    const write = createScopedSettingsWriter({
      registry,
      updateSettings: {
        label: "update settings",
        run: (_registry, { environmentId, input }) =>
          Effect.promise(async () => {
            sent.push([environmentId, input.patch]);
            await earlierSave;
            return applyServerSettingsPatch(readSettings(environmentId), input.patch);
          }),
      },
      readSettings,
      deniesScope: () => false,
    });
    const providers: ServerProvider[] = [remote];
    const earlier = { reviewGuidesEnabled: true };
    const patch = { defaultModelSelection: selection };
    const first = write(configured, (current) => planScopedSettingsPatch(all, current, earlier));
    const queued = write(configured, (current) =>
      planScopedSettingsPatch(all, current, patch, options(providers)),
    );
    const shown = () =>
      applyPendingScopedWrites(configured, registry.get(pendingScopedWritesAtom)).map(
        ({ serverConfig }) => serverConfig.settings.defaultModelSelection,
      );
    expect(shown()).toEqual([selection, onServer]);

    // Server loses its account while the choice waits behind the earlier save.
    providers.pop();
    expect(shown()).toEqual([selection, null]);
    finishEarlierSave();
    await first;
    const result = await queued;

    expect(sent).toEqual([
      [laptop.environmentId, earlier],
      [server.environmentId, earlier],
      [laptop.environmentId, patch],
    ]);
    expect(result.savedEnvironments).toMatchObject([{ environmentId: laptop.environmentId }]);
    expect(result.failedEnvironments).toMatchObject([
      {
        environmentId: server.environmentId,
        message: expect.stringContaining("unavailable on Server"),
      },
    ]);
  });

  it("does not save when no slot matches and the account is unknown or ambiguous", () => {
    const cases: (ServerProvider[] | undefined)[] = [
      undefined,
      [remote, { ...remote, instanceId: ProviderInstanceId.make("other") }],
      [{ ...remote, auth: { ...remote.auth, endpoint: "https://example.test" } }],
      [{ ...remote, auth: { ...remote.auth, workspaceId: undefined } }],
    ];
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...localSettings.providerInstances,
        ...remoteSettings.providerInstances,
        [ProviderInstanceId.make("other")]: { driver: local.driver },
      },
    };
    const targets = [configured[0]!, environment("Server", settings)];
    for (const providers of cases) {
      const plan = planScopedSettingsPatch(
        all,
        targets,
        { defaultModelSelection: selection },
        options(providers),
      );
      expect(plan.serverWrites).toEqual([]);
      expect(plan.unavailableReason).toContain("Server");
    }
  });
});
