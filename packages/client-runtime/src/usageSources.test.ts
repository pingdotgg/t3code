import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { matrixCount } from "./environmentMatrix.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";
import {
  buildUsageSourceRows,
  saveUsageSource,
  usageSourceForm,
  usageSourceId,
  usageSourceSwitchTargets,
  usageSourceView,
} from "./usageSources.ts";

describe("adding usage limit sources", () => {
  it.each([["http://proxy.test:8318/hub-a", "http://proxy.test:8318/hub-b"]])(
    "retains saved configurations for %s and %s",
    (firstUrl, secondUrl) => {
      let settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const sources = [
        [firstUrl, "First hub", "first-key"],
        [secondUrl, "Second hub", "second-key"],
        [`${secondUrl}/extra`, "Third hub", "third-key"],
      ] as const;
      for (const [url, label, managementKey] of sources) {
        const id = usageSourceId(url, settings.usageLimitSources);
        settings = applyServerSettingsPatch(settings, {
          usageLimitSources: {
            [id]: { kind: "cliproxy", url, label, managementKey, enabled: true },
          },
        });
      }
      expect(Object.values(settings.usageLimitSources)).toEqual(
        sources.map(([url, label, managementKey]) => ({
          kind: "cliproxy",
          url,
          label,
          managementKey,
          enabled: true,
        })),
      );
    },
  );
});

describe("editing a usage limit source", () => {
  const url = "https://hub.test";
  const environment = (id: string, managementKey: string, enabled: boolean, address = url) =>
    ({
      environmentId: EnvironmentId.make(id),
      label: id,
      machine: "laptop",
      online: true,
      canManage: true,
      canWriteSettings: true,
      providers: [],
      config: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          usageLimitSources: {
            [`${id}-hub`]: { kind: "http", url: address, managementKey, enabled },
          },
        },
      },
    }) as unknown as ProvidersEnvironment;
  const environments = [environment("a", "marker-a", false), environment("b", "marker-b", true)];
  const [row] = buildUsageSourceRows(environments);

  it("groups remote HTTP sources with an empty port from the form and saved settings", () => {
    const address = "https://hub.test:/quota";
    const [a, b] = environments;
    const view = usageSourceView(
      {
        ...usageSourceForm([a!], null),
        kind: "http",
        url: address,
      },
      [a!],
    );
    expect(view.source?.url).toBe(address);
    const rows = buildUsageSourceRows([
      environment("a", "", true, view.source!.url),
      environment("b", "", false, address),
    ]);
    expect(rows).toHaveLength(1);
    expect(
      usageSourceSwitchTargets(rows[0]!).map(({ environment }) => environment.environmentId),
    ).toEqual([a!.environmentId, b!.environmentId]);
  });

  it("names the offline owners of identical local HTTP sources in the list and grid", () => {
    const local = "http://localhost:/quota";
    const online = [environment("a", "", true)];
    const rows = buildUsageSourceRows([
      ...online,
      { ...environment("b", "", true, local), online: false },
      { ...environment("c", "", false, local), online: false },
    ]).filter((entry) => entry.url === local);
    expect(rows.map((entry) => matrixCount(entry, online)).sort()).toEqual(["b", "c"]);
    for (const entry of rows) {
      expect(entry.grid?.detail).toBe(`${entry.cells[0]!.environment.label} · ${local}`);
    }
  });

  it("keeps a local quota source's writes on its own machine", () => {
    const local = "http://127.0.0.1:9000/quota";
    const machines = [
      environment("a", "", true, local),
      environment("b", "", false, local),
      environment("c", "", false, local),
    ];
    const rows = buildUsageSourceRows(machines);
    const target = rows.find((entry) => entry.added.has(machines[1]!.environmentId))!;
    expect(usageSourceSwitchTargets(target).map(({ environment }) => environment.label)).toEqual([
      "b",
    ]);
    const form = usageSourceForm(machines, target);
    expect(usageSourceView(form, machines).targets.chosen).toEqual([machines[1]]);
  });

  it.each([
    { patch: { label: "Work" }, keys: ["marker-a", "marker-b"], asksAgain: false },
    { patch: { url: "https://other.test" }, keys: ["", ""], asksAgain: true },
  ])("keeps each environment's own key and switch: $patch", async ({ patch, keys, asksAgain }) => {
    const form = { ...usageSourceForm(environments, row!), ...patch };
    const view = usageSourceView(form, environments);
    expect(view.keyNote !== null).toBe(asksAgain);
    const written: unknown[] = [];
    await saveUsageSource(
      view.targets.chosen,
      form,
      view.source!,
      (id) =>
        environments.find(({ environmentId }) => environmentId === id)?.config?.settings
          .usageLimitSources,
      async (_, { usageLimitSources }) => {
        written.push(usageLimitSources);
        return AsyncResult.success(null);
      },
    );
    const saved = { kind: "http", url, ...patch };
    expect(written).toEqual([
      { "a-hub": { ...saved, managementKey: keys[0], enabled: false } },
      { "b-hub": { ...saved, managementKey: keys[1], enabled: true } },
    ]);
  });
});
