import { EnvironmentId, ProviderInstanceId, ThreadId, type ServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { Atom, AtomRegistry } from "effect/reactivity";

import { computeThreadMoveAvailability, createThreadMovePlanner } from "./threadOrder";
import { makeThreadShellFixture } from "../../test-fixtures";
import { createThreadListEnvironmentsAtom } from "../../state/thread-list-environments";
import {
  createThreadRowProviderInstanceResolver,
  resolveThreadProviderInstance,
} from "./thread-provider-instance";

type ModelEntry = { slug: string; name: string; shortName?: string };

function makeConfig(
  providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly displayName?: string;
    readonly accentColor?: string;
    readonly models?: ReadonlyArray<ModelEntry>;
  }>,
): ServerConfig {
  return {
    providers: providers.map((provider) => ({ enabled: true, models: [], ...provider })),
    environment: { capabilities: {}, platform: { machine: "laptop" } },
    settings: {},
  } as unknown as ServerConfig;
}

function makeThread(environmentId: EnvironmentId, instanceId: string, model = "gpt-5.4") {
  return makeThreadShellFixture({
    environmentId,
    modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
  });
}

describe("resolveThreadProviderInstance", () => {
  it("names the thread's model from the provider's catalog", () => {
    const environmentId = EnvironmentId.make("environment-a");
    const thread = makeThread(environmentId, "codex");
    const resolve = (models: ReadonlyArray<ModelEntry>) =>
      resolveThreadProviderInstance(
        makeConfig([{ instanceId: "codex", driver: "codex", models }]).providers,
        thread,
      )?.modelLabel;

    expect(resolve([{ slug: "gpt-5.4", name: "GPT-5.4 Codex", shortName: "5.4" }])).toBe("5.4");
    expect(resolve([{ slug: "gpt-5.4", name: "Some Model" }])).toBe("Some Model");
    expect(resolve([])).toBe("gpt-5.4");
  });

  it("resolves a model change on the same provider instance", () => {
    const environmentId = EnvironmentId.make("environment-a");
    const resolve = createThreadRowProviderInstanceResolver(
      new Map([
        [
          environmentId,
          makeConfig([
            {
              instanceId: "codex",
              driver: "codex",
              models: [
                { slug: "gpt-5.4", name: "Model A" },
                { slug: "other", name: "Model B" },
              ],
            },
          ]).providers,
        ],
      ]),
    );

    expect(resolve(makeThread(environmentId, "codex"))?.modelLabel).toBe("Model A");
    expect(resolve(makeThread(environmentId, "codex", "other"))?.modelLabel).toBe("Model B");
  });
});

describe("thread list reorder availability", () => {
  it.each(["active", "pinned"] as const)(
    "updates %s moves on disconnect and reconnect without changing cached config",
    (section) => {
      const onlineId = EnvironmentId.make("online");
      const offlineId = EnvironmentId.make("offline");
      const config = makeConfig([{ instanceId: "codex", driver: "codex" }]);
      const configs = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
        new Map([
          [onlineId, config],
          [offlineId, config],
        ]),
      );
      const connected = Atom.make<ReadonlyArray<EnvironmentId>>([onlineId, offlineId]);
      const environments = createThreadListEnvironmentsAtom(configs, connected);
      const registry = AtomRegistry.make();
      registry.mount(environments);
      try {
        const ordered = [onlineId, offlineId].map((environmentId, index) =>
          makeThreadShellFixture({
            environmentId,
            id: ThreadId.make(`thread-${index}`),
            pinnedAt: section === "pinned" ? "2026-09-02T00:00:00.000Z" : null,
          }),
        );
        const movedId = `${onlineId}:thread-0`;
        const plannerInput = () => {
          const current = registry.get(environments);
          return {
            ordered,
            section,
            reorderableEnvironmentIds:
              section === "pinned"
                ? current.pinReorderEnvironmentIds
                : current.activeReorderEnvironmentIds,
          };
        };
        // Active rows sort by an implied key, so moving past an unarranged row writes only the mover.
        const expectMoveDown = (neighborWritable: boolean) => {
          const movable = section === "active" || neighborWritable;
          expect(createThreadMovePlanner(plannerInput())(movedId, "down")?.length).toBe(
            movable ? (section === "active" ? 1 : 2) : undefined,
          );
          expect(computeThreadMoveAvailability(plannerInput()).get(movedId)?.canMoveDown).toBe(
            movable,
          );
        };
        expectMoveDown(true);
        const before = registry.get(environments);

        registry.set(connected, [onlineId]);

        expectMoveDown(false);
        expect(registry.get(environments).pinningEnvironmentIds.has(offlineId)).toBe(true);
        expect(registry.get(environments).settlementEnvironmentIds.has(offlineId)).toBe(true);
        expect(registry.get(environments).providersByEnvironmentId.get(offlineId)).toBe(
          before.providersByEnvironmentId.get(offlineId),
        );

        const keyedInput = {
          ...plannerInput(),
          ordered: ordered.map((row, index) => ({
            ...row,
            pinOrderKey: section === "pinned" ? (index === 0 ? "bb" : "dd") : null,
            activeOrderKey: section === "active" ? (index === 0 ? "bb" : "dd") : null,
          })),
        };
        expect(createThreadMovePlanner(keyedInput)(movedId, "down")).toEqual([
          expect.objectContaining({ id: movedId }),
        ]);
        expect(createThreadMovePlanner(keyedInput)(`${offlineId}:thread-1`, "up")).toBeNull();
        expect(computeThreadMoveAvailability(keyedInput).get(movedId)?.canMoveDown).toBe(true);
        expect(computeThreadMoveAvailability(keyedInput).get(`${offlineId}:thread-1`)).toEqual({
          canMoveUp: false,
          canMoveDown: false,
        });

        const updatedConfig = {
          ...config,
          settings: {
            ...config.settings,
            snoozePresets: [{ kind: "after" as const, minutes: 90 }],
          },
        };
        registry.set(
          configs,
          new Map([
            [onlineId, config],
            [offlineId, updatedConfig],
          ]),
        );

        const updated = registry.get(environments);
        expect(updated.snoozePresetsByEnvironmentId.get(offlineId)).toEqual(
          updatedConfig.settings.snoozePresets,
        );
        expect(updated.pinReorderEnvironmentIds.has(offlineId)).toBe(false);
        expect(updated.activeReorderEnvironmentIds.has(offlineId)).toBe(false);
        expectMoveDown(false);

        registry.set(
          configs,
          new Map([
            [onlineId, config],
            [
              offlineId,
              {
                ...updatedConfig,
                settings: {
                  ...updatedConfig.settings,
                  snoozePresets: updatedConfig.settings.snoozePresets.map((preset) => ({
                    ...preset,
                  })),
                },
              },
            ],
          ]),
        );
        expect(registry.get(environments)).toBe(updated);

        registry.set(connected, [onlineId, offlineId]);

        expectMoveDown(true);
        expect(registry.get(environments).snoozePresetsByEnvironmentId.get(offlineId)).toBe(
          updated.snoozePresetsByEnvironmentId.get(offlineId),
        );

        registry.set(configs, new Map([[onlineId, config]]));

        expectMoveDown(false);
      } finally {
        registry.dispose();
      }
    },
  );
});
