import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { followMatrixRow, matrixPage } from "./environmentMatrix.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";
import {
  buildUsageSourceRows,
  removeUsageSource,
  saveUsageSource,
  usageSourceForm,
  usageSourceId,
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

const environmentWith = (id: string, usageLimitSources: object) =>
  ({
    environmentId: EnvironmentId.make(id),
    label: id,
    machine: "laptop",
    online: true,
    canManage: true,
    canWriteSettings: true,
    providers: [],
    config: { settings: { ...DEFAULT_SERVER_SETTINGS, usageLimitSources } },
  }) as unknown as ProvidersEnvironment;

it("removes one of two sources at the same address, and only its namesake elsewhere", async () => {
  const source = (label: string) => ({
    kind: "http",
    url: "https://hub.test",
    label,
    managementKey: "marker",
    enabled: true,
  });
  const rows = buildUsageSourceRows([
    environmentWith("a", { "a-personal": source("Personal"), "a-team": source("Team") }),
    environmentWith("b", { "b-team": source("Team") }),
  ]);
  const written: unknown[] = [];
  await removeUsageSource(
    rows.find(({ name }) => name === "Personal")!.cells,
    async (environmentId, patch) => {
      written.push([environmentId, patch]);
      return AsyncResult.success(null);
    },
  );
  expect(written).toEqual([["a", { usageLimitSources: { "a-personal": null } }]]);
  expect(rows.find(({ name }) => name === "Team")!.cells.map(({ id }) => id)).toEqual([
    "a-team",
    "b-team",
  ]);
});

it("keeps namesakes at a repeated localhost address separate on each machine", () => {
  const source = (label: string) => ({
    kind: "http",
    url: "http://localhost:9000/quota",
    label,
    managementKey: "marker",
    enabled: true,
  });
  const rows = buildUsageSourceRows([
    environmentWith("a", { "a-personal": source("Personal"), "a-team": source("Team") }),
    environmentWith("b", { "b-personal": source("Personal"), "b-team": source("Team") }),
  ]);
  expect(rows.map(({ cells }) => cells.map(({ id }) => id)).toSorted()).toEqual([
    ["a-personal"],
    ["a-team"],
    ["b-personal"],
    ["b-team"],
  ]);
});

describe("a source's open page while another at its address is removed", () => {
  const source = { kind: "http", url: "https://hub.test", managementKey: "marker", enabled: true };
  const rowsWith = (saved: Record<string, ReadonlyArray<string>>) =>
    buildUsageSourceRows(
      Object.entries(saved).map(([environment, ids]) =>
        environmentWith(environment, Object.fromEntries(ids.map((id) => [id, source]))),
      ),
    );
  const placesOf = (row: ReturnType<typeof rowsWith>[number] | undefined) =>
    row?.cells.map(({ environment, id }) => `${environment.environmentId}:${id}`);

  it.each([
    {
      name: "an earlier one, by this client",
      before: { a: ["hub", "hub-2", "hub-3"] },
      open: "a:hub-2",
      removeHere: "a:hub",
      after: { a: ["hub-2", "hub-3"] },
      shows: ["a:hub-2"],
    },
    {
      name: "an earlier one, by another client on one of two environments",
      before: { a: ["hub", "hub-2", "hub-3"], b: ["hub", "hub-2", "hub-3"] },
      open: "a:hub-2",
      after: { a: ["hub-2", "hub-3"], b: ["hub", "hub-2", "hub-3"] },
      shows: ["a:hub-2", "b:hub-2"],
    },
    {
      name: "the open one, by another client",
      before: { a: ["hub", "hub-2", "hub-3"] },
      open: "a:hub",
      after: { a: ["hub-2", "hub-3"] },
      shows: undefined,
    },
    {
      name: "the open one, replaced while this client was offline",
      before: { a: ["hub"] },
      open: "a:hub",
      after: { a: ["hub-2"] },
      shows: undefined,
    },
  ])("$name", async ({ before, open, removeHere, after, shows }) => {
    const rows = rowsWith(before);
    const rowAt = (place: string) => rows.find((row) => placesOf(row)!.includes(place))!;
    const { page } = followMatrixRow(rows, matrixPage(rowAt(open).key));
    if (removeHere !== undefined) {
      const written: unknown[] = [];
      await removeUsageSource(rowAt(removeHere).cells, async (environmentId, patch) => {
        written.push([environmentId, patch]);
        return AsyncResult.success(null);
      });
      expect(written).toEqual([["a", { usageLimitSources: { hub: null } }]]);
    }
    expect(placesOf(followMatrixRow(rowsWith(after), page).row)).toEqual(shows);
  });
});

describe("editing a usage limit source", () => {
  const url = "https://hub.test";
  const environment = (id: string, managementKey: string, enabled: boolean) =>
    environmentWith(id, { [`${id}-hub`]: { kind: "http", url, managementKey, enabled } });
  const environments = [environment("a", "marker-a", false), environment("b", "marker-b", true)];
  const [row] = buildUsageSourceRows(environments);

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

it("lists a loopback quota source once per environment", () => {
  const environment = (id: string, url: string) =>
    ({
      environmentId: EnvironmentId.make(id),
      label: id,
      online: true,
      config: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          usageLimitSources: { quota: { kind: "http", url, managementKey: "", enabled: true } },
        },
      },
    }) as unknown as ProvidersEnvironment;
  const targets = (url: string) =>
    buildUsageSourceRows([environment("a", url), environment("b", url)]).map(({ cells }) =>
      cells.map((cell) => cell.environment.environmentId),
    );
  expect(targets("https://quota.test/quota")).toEqual([["a", "b"]]);
  expect(targets("http://127.0.0.1:9000/quota")).toEqual([["a"], ["b"]]);
});
