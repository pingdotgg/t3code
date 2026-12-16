import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { createThreadListEnvironmentsAtom } from "./threadListEnvironments.ts";
import { createThreadRowProviderInstanceResolver } from "./threadProviderInstance.ts";

function makeConfig(
  options: {
    readonly providers?: ReadonlyArray<{
      readonly instanceId: string;
      readonly driver: string;
      readonly enabled?: boolean;
      readonly displayName?: string;
      readonly accentColor?: string;
      readonly iconUrl?: string;
      readonly checkedAt?: string;
    }>;
    readonly machine?: "laptop" | "desktop" | "server";
    readonly threadAutoSettleOptOut?: boolean;
    readonly snoozePresets?: ReadonlyArray<SnoozePresetSetting> | undefined;
    readonly providerInstances?: Record<string, { readonly driver: string; enabled: boolean }>;
    readonly projectSettingsOverrides?: Record<
      string,
      { readonly providerInstances: Record<string, { readonly enabled: boolean }> }
    >;
  } = {},
): ServerConfig {
  return {
    providers: (
      options.providers ?? [{ instanceId: "codex", driver: "codex", displayName: "Codex" }]
    ).map((provider) => ({ enabled: true, ...provider })),
    environment: {
      capabilities:
        options.threadAutoSettleOptOut === undefined
          ? {}
          : { threadAutoSettleOptOut: options.threadAutoSettleOptOut },
      platform: { machine: options.machine ?? "laptop" },
    },
    settings: {
      providerInstances: options.providerInstances ?? {},
      projectSettingsOverrides: options.projectSettingsOverrides ?? {},
      ...(options.snoozePresets === undefined ? {} : { snoozePresets: [...options.snoozePresets] }),
    },
  } as unknown as ServerConfig;
}

describe("createThreadListEnvironmentsAtom", () => {
  it("keeps the 8 unaffected collections stable as 12 hosts connect one at a time", () => {
    const hostIds = Array.from({ length: 12 }, (_, index) =>
      EnvironmentId.make(`host-${String(index + 1).padStart(2, "0")}`),
    );
    const configFor = (index: number, checkedAt = "2026-01-01T00:00:00.000Z") =>
      makeConfig({
        providers: [
          {
            instanceId: "codex",
            driver: "codex",
            displayName: `Codex ${index + 1}`,
            accentColor: "#3b82f6",
            checkedAt,
          },
        ],
        machine: index % 3 === 0 ? "desktop" : "laptop",
        threadAutoSettleOptOut: index % 2 === 0,
        snoozePresets: [{ kind: "after", minutes: 60 }],
      });

    const configsAtom = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
      new Map(hostIds.map((id, index) => [id, configFor(index)])),
    );
    const connectedAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);
    const environmentsAtom = createThreadListEnvironmentsAtom(configsAtom, connectedAtom);
    const registry = AtomRegistry.make();
    registry.mount(environmentsAtom);
    try {
      const initial = registry.get(environmentsAtom);
      expect(initial.pinReorderEnvironmentIds.size).toBe(0);
      expect(initial.activeReorderEnvironmentIds.size).toBe(0);
      expect(initial.settlementEnvironmentIds.size).toBe(12);

      let previous = initial;
      for (let index = 0; index < hostIds.length; index += 1) {
        const hostId = hostIds[index]!;
        if (index >= 6) {
          const refreshed = new Map(registry.get(configsAtom));
          refreshed.set(
            hostId,
            configFor(index, `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`),
          );
          registry.set(configsAtom, refreshed);
        }
        registry.set(connectedAtom, hostIds.slice(0, index + 1));

        const current = registry.get(environmentsAtom);
        expect(current.providersByEnvironmentId).toBe(initial.providersByEnvironmentId);
        expect(current.machineByEnvironmentId).toBe(initial.machineByEnvironmentId);
        expect(current.settlementEnvironmentIds).toBe(initial.settlementEnvironmentIds);
        expect(current.snoozeEnvironmentIds).toBe(initial.snoozeEnvironmentIds);
        expect(current.pinningEnvironmentIds).toBe(initial.pinningEnvironmentIds);
        expect(current.autoSettleOptOutEnvironmentIds).toBe(initial.autoSettleOptOutEnvironmentIds);
        expect(current.titleRegenerationEnvironmentIds).toBe(
          initial.titleRegenerationEnvironmentIds,
        );
        expect(current.snoozePresetsByEnvironmentId).toBe(initial.snoozePresetsByEnvironmentId);
        expect(current.pinReorderEnvironmentIds).not.toBe(previous.pinReorderEnvironmentIds);
        expect(current.activeReorderEnvironmentIds).not.toBe(previous.activeReorderEnvironmentIds);
        expect(current.pinReorderEnvironmentIds.has(hostId)).toBe(true);
        expect(current.activeReorderEnvironmentIds.has(hostId)).toBe(true);
        expect(current.pinReorderEnvironmentIds.size).toBe(index + 1);
        previous = current;
      }

      // Connecting an environment without a loaded config or pushing volatile-only fields is a no-op.
      const unknownId = EnvironmentId.make("host-unknown");
      registry.set(connectedAtom, [...hostIds, unknownId]);
      expect(registry.get(environmentsAtom)).toBe(previous);

      const volatileConfigs = new Map(registry.get(configsAtom));
      volatileConfigs.set(hostIds[0]!, configFor(0, "2026-01-01T00:05:00.000Z"));
      registry.set(configsAtom, volatileConfigs);
      expect(registry.get(environmentsAtom)).toBe(previous);
    } finally {
      registry.dispose();
    }
  });

  it("propagates real provider, machine, capability, settings, and membership changes without churning unaffected collections", () => {
    const hostA = EnvironmentId.make("host-a");
    const hostB = EnvironmentId.make("host-b");
    const hostC = EnvironmentId.make("host-c");
    const configA = makeConfig({
      providers: [{ instanceId: "codex", driver: "codex", displayName: "Work" }],
      machine: "laptop",
      threadAutoSettleOptOut: false,
      snoozePresets: undefined,
    });
    const configB = makeConfig({
      providers: [{ instanceId: "claude", driver: "claudeAgent", displayName: "Personal" }],
      machine: "server",
      threadAutoSettleOptOut: true,
      snoozePresets: [{ kind: "after", minutes: 60 }],
    });

    const configsAtom = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
      new Map([
        [hostA, configA],
        [hostB, configB],
      ]),
    );
    const connectedAtom = Atom.make<ReadonlyArray<EnvironmentId>>([hostA]);
    const environmentsAtom = createThreadListEnvironmentsAtom(configsAtom, connectedAtom);
    const registry = AtomRegistry.make();
    registry.mount(environmentsAtom);
    try {
      const initial = registry.get(environmentsAtom);

      // 1. Provider metadata change updates only providersByEnvironmentId.
      const configAProviders = makeConfig({
        providers: [
          {
            instanceId: "codex",
            driver: "codex",
            displayName: "Work Renamed",
            accentColor: "#ef4444",
          },
        ],
        machine: "laptop",
        threadAutoSettleOptOut: false,
        snoozePresets: undefined,
      });
      registry.set(
        configsAtom,
        new Map([
          [hostA, configAProviders],
          [hostB, configB],
        ]),
      );
      const afterProvider = registry.get(environmentsAtom);
      expect(afterProvider.providersByEnvironmentId).not.toBe(initial.providersByEnvironmentId);
      expect(afterProvider.providersByEnvironmentId.get(hostA)?.[0]?.displayName).toBe(
        "Work Renamed",
      );
      expect(afterProvider.providersByEnvironmentId.get(hostB)).toBe(
        initial.providersByEnvironmentId.get(hostB),
      );
      expect(afterProvider.machineByEnvironmentId).toBe(initial.machineByEnvironmentId);
      expect(afterProvider.settlementEnvironmentIds).toBe(initial.settlementEnvironmentIds);
      expect(afterProvider.autoSettleOptOutEnvironmentIds).toBe(
        initial.autoSettleOptOutEnvironmentIds,
      );
      expect(afterProvider.pinReorderEnvironmentIds).toBe(initial.pinReorderEnvironmentIds);
      expect(afterProvider.snoozePresetsByEnvironmentId).toBe(initial.snoozePresetsByEnvironmentId);

      // 2. Machine kind change updates only machineByEnvironmentId.
      const configAMachine = makeConfig({
        providers: [
          {
            instanceId: "codex",
            driver: "codex",
            displayName: "Work Renamed",
            accentColor: "#ef4444",
          },
        ],
        machine: "desktop",
        threadAutoSettleOptOut: false,
        snoozePresets: undefined,
      });
      registry.set(
        configsAtom,
        new Map([
          [hostA, configAMachine],
          [hostB, configB],
        ]),
      );
      const afterMachine = registry.get(environmentsAtom);
      expect(afterMachine.machineByEnvironmentId).not.toBe(afterProvider.machineByEnvironmentId);
      expect(afterMachine.machineByEnvironmentId.get(hostA)).toBe("desktop");
      expect(afterMachine.providersByEnvironmentId).toBe(afterProvider.providersByEnvironmentId);
      expect(afterMachine.settlementEnvironmentIds).toBe(afterProvider.settlementEnvironmentIds);
      expect(afterMachine.autoSettleOptOutEnvironmentIds).toBe(
        afterProvider.autoSettleOptOutEnvironmentIds,
      );
      expect(afterMachine.pinReorderEnvironmentIds).toBe(afterProvider.pinReorderEnvironmentIds);
      expect(afterMachine.snoozePresetsByEnvironmentId).toBe(
        afterProvider.snoozePresetsByEnvironmentId,
      );

      // 3. Capability change updates only autoSettleOptOutEnvironmentIds.
      const configACapability = makeConfig({
        providers: [
          {
            instanceId: "codex",
            driver: "codex",
            displayName: "Work Renamed",
            accentColor: "#ef4444",
          },
        ],
        machine: "desktop",
        threadAutoSettleOptOut: true,
        snoozePresets: undefined,
      });
      registry.set(
        configsAtom,
        new Map([
          [hostA, configACapability],
          [hostB, configB],
        ]),
      );
      const afterCapability = registry.get(environmentsAtom);
      expect(afterCapability.autoSettleOptOutEnvironmentIds).not.toBe(
        afterMachine.autoSettleOptOutEnvironmentIds,
      );
      expect(afterCapability.autoSettleOptOutEnvironmentIds.has(hostA)).toBe(true);
      expect(afterCapability.providersByEnvironmentId).toBe(afterMachine.providersByEnvironmentId);
      expect(afterCapability.machineByEnvironmentId).toBe(afterMachine.machineByEnvironmentId);
      expect(afterCapability.settlementEnvironmentIds).toBe(afterMachine.settlementEnvironmentIds);
      expect(afterCapability.pinReorderEnvironmentIds).toBe(afterMachine.pinReorderEnvironmentIds);
      expect(afterCapability.snoozePresetsByEnvironmentId).toBe(
        afterMachine.snoozePresetsByEnvironmentId,
      );

      // 4. Snooze preset change (including undefined -> explicit array -> empty array) updates only snoozePresetsByEnvironmentId.
      const configASnooze = makeConfig({
        providers: [
          {
            instanceId: "codex",
            driver: "codex",
            displayName: "Work Renamed",
            accentColor: "#ef4444",
          },
        ],
        machine: "desktop",
        threadAutoSettleOptOut: true,
        snoozePresets: [{ kind: "at", day: "tomorrow", time: "09:00" }],
      });
      registry.set(
        configsAtom,
        new Map([
          [hostA, configASnooze],
          [hostB, configB],
        ]),
      );
      const afterSnooze = registry.get(environmentsAtom);
      expect(afterSnooze.snoozePresetsByEnvironmentId).not.toBe(
        afterCapability.snoozePresetsByEnvironmentId,
      );
      expect(afterSnooze.snoozePresetsByEnvironmentId.get(hostA)).toEqual([
        { kind: "at", day: "tomorrow", time: "09:00" },
      ]);
      expect(afterSnooze.snoozePresetsByEnvironmentId.get(hostB)).toBe(
        afterCapability.snoozePresetsByEnvironmentId.get(hostB),
      );
      expect(afterSnooze.providersByEnvironmentId).toBe(afterCapability.providersByEnvironmentId);
      expect(afterSnooze.settlementEnvironmentIds).toBe(afterCapability.settlementEnvironmentIds);
      expect(afterSnooze.autoSettleOptOutEnvironmentIds).toBe(
        afterCapability.autoSettleOptOutEnvironmentIds,
      );
      expect(afterSnooze.pinReorderEnvironmentIds).toBe(afterCapability.pinReorderEnvironmentIds);

      const configASnoozeEmpty = makeConfig({
        providers: [
          {
            instanceId: "codex",
            driver: "codex",
            displayName: "Work Renamed",
            accentColor: "#ef4444",
          },
        ],
        machine: "desktop",
        threadAutoSettleOptOut: true,
        snoozePresets: [],
      });
      registry.set(
        configsAtom,
        new Map([
          [hostA, configASnoozeEmpty],
          [hostB, configB],
        ]),
      );
      const afterSnoozeEmpty = registry.get(environmentsAtom);
      expect(afterSnoozeEmpty.snoozePresetsByEnvironmentId.get(hostA)).toEqual([]);

      // 5. Adding a disconnected host without auto-settle opt-out keeps opt-out and reorder sets stable.
      const configC = makeConfig({ machine: "server", threadAutoSettleOptOut: false });
      registry.set(
        configsAtom,
        new Map([
          [hostA, configASnoozeEmpty],
          [hostB, configB],
          [hostC, configC],
        ]),
      );
      const afterAdd = registry.get(environmentsAtom);
      expect(afterAdd.settlementEnvironmentIds.has(hostC)).toBe(true);
      expect(afterAdd.snoozeEnvironmentIds.has(hostC)).toBe(true);
      expect(afterAdd.pinningEnvironmentIds.has(hostC)).toBe(true);
      expect(afterAdd.titleRegenerationEnvironmentIds.has(hostC)).toBe(true);
      expect(afterAdd.autoSettleOptOutEnvironmentIds).toBe(
        afterSnoozeEmpty.autoSettleOptOutEnvironmentIds,
      );
      expect(afterAdd.pinReorderEnvironmentIds).toBe(afterSnoozeEmpty.pinReorderEnvironmentIds);
      expect(afterAdd.activeReorderEnvironmentIds).toBe(
        afterSnoozeEmpty.activeReorderEnvironmentIds,
      );

      // 6. Removing a connected host with auto-settle opt-out updates every affected collection.
      registry.set(
        configsAtom,
        new Map([
          [hostB, configB],
          [hostC, configC],
        ]),
      );
      const afterRemove = registry.get(environmentsAtom);
      expect(afterRemove.settlementEnvironmentIds.has(hostA)).toBe(false);
      expect(afterRemove.autoSettleOptOutEnvironmentIds.has(hostA)).toBe(false);
      expect(afterRemove.pinReorderEnvironmentIds.has(hostA)).toBe(false);
      expect(afterRemove.activeReorderEnvironmentIds.has(hostA)).toBe(false);
      expect(afterRemove.providersByEnvironmentId.has(hostA)).toBe(false);
      expect(afterRemove.machineByEnvironmentId.has(hostA)).toBe(false);
      expect(afterRemove.snoozePresetsByEnvironmentId.has(hostA)).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  it("resolves a row's badge letters from the accounts its project enables", () => {
    const names = { work: "Claude Work", web: "Claude Web", west: "Client West" };
    const environmentId = EnvironmentId.make("env");
    const environmentsAtom = createThreadListEnvironmentsAtom(
      Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
        new Map([
          [
            environmentId,
            makeConfig({
              providers: Object.entries(names).map(([instanceId, displayName]) => ({
                instanceId,
                driver: "claudeAgent",
                displayName,
              })),
              providerInstances: Object.fromEntries(
                Object.keys(names).map((id) => [id, { driver: "claudeAgent", enabled: true }]),
              ),
              projectSettingsOverrides: {
                "project-a": { providerInstances: { west: { enabled: false } } },
              },
            }),
          ],
        ]),
      ),
      Atom.make<ReadonlyArray<EnvironmentId>>([environmentId]),
    );
    const registry = AtomRegistry.make();
    registry.mount(environmentsAtom);
    try {
      const resolve = createThreadRowProviderInstanceResolver(
        registry.get(environmentsAtom).providersByEnvironmentId,
      );
      const badges = (projectId: string) =>
        ["work", "web"].map(
          (instanceId) =>
            resolve({
              environmentId,
              projectId,
              runtime: null,
              modelSelection: { instanceId, model: "" },
            } as unknown as EnvironmentThreadShell)?.badgeText,
        );

      expect(badges("project-a")).toEqual(["WO", "WE"]);
      expect(badges("project-b")).toEqual(["CW", "CW"]);
    } finally {
      registry.dispose();
    }
  });
});
