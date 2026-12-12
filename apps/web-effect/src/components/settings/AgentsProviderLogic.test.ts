import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import type { AgentsEnvironment } from "../../domain/settings/AgentsModel.ts";
import {
  buildProviderRows,
  filterModelEntries,
  shownCheckedAt,
  valueRowKeys,
} from "./AgentsProviderLogic.ts";

describe("buildProviderRows", () => {
  it("lists an ACP instance once when its id is a built-in driver's default id (#51499)", () => {
    const id = ProviderInstanceId.make("antigravity");
    const environment: AgentsEnvironment = {
      environmentId: EnvironmentId.make("local"),
      environmentLabel: "Local",
      serverVersion: "0.0.0",
      platform: "darwin",
      cwd: "/tmp",
      providers: [],
      providerInstances: {
        [id]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
        },
      },
      hiddenModels: {},
      secretProviderSettings: false,
      secretProviders: [],
      secretSources: [],
      secretSourceCheck: false,
      textGeneratorUpdates: true,
      enableAgentBrowserAccess: false,
      enableDeviceSupport: false,
      enableAgentDeviceAccess: false,
      projectSettingsOverrides: {},
      offeredSourceControlProviders: {},
    };
    const rows = buildProviderRows(environment).filter((row) => row.instanceId === id);
    assert.deepStrictEqual(
      rows.map((row) => [row.driver, row.isDefault]),
      [["acpRegistry", false]],
    );
  });
});

describe("filterModelEntries", () => {
  it("finds an accented model name however the accent was written", () => {
    const models = [
      { name: "Modèle rapide", slug: "fast" },
      { name: "Other", slug: "other" },
    ];
    assert.deepStrictEqual(
      filterModelEntries(models, "Modèle").map((entry) => entry.slug),
      ["fast"],
    );
  });
});

describe("shownCheckedAt", () => {
  const environment = (checkedAt: ReadonlyArray<string>) => ({
    providers: checkedAt.map((stamp) => ({ checkedAt: stamp })),
  });
  const stamp = {
    refreshedAt: "2026-12-07T10:05:00.000Z",
    serverCheckedAt: "2026-12-07T10:00:00.000Z",
  };

  it("shows a manual refresh while the server's newest check stays the one it saw", () => {
    assert.strictEqual(
      shownCheckedAt(environment(["2026-12-07T09:00:00.000Z", "2026-12-07T10:00:00.000Z"]), stamp),
      "2026-12-07T10:05:00.000Z",
    );
    assert.strictEqual(
      shownCheckedAt(environment(["2026-12-07T10:06:00.000Z"]), stamp),
      "2026-12-07T10:06:00.000Z",
    );
    assert.isNull(shownCheckedAt(environment([]), stamp));
  });
});

describe("valueRowKeys", () => {
  it("keeps row keys across an outside edit unless a duplicate value lost a copy", () => {
    const keys = valueRowKeys(["--a", "--b", "--x", "--x"]);
    assert.deepStrictEqual(valueRowKeys(["--b", "--x", "--x"]), keys.slice(1));
    const afterDuplicateRemoved = valueRowKeys(["--a", "--b", "--x"]);
    assert.deepStrictEqual(afterDuplicateRemoved.slice(0, 2), keys.slice(0, 2));
    assert.notInclude(keys, afterDuplicateRemoved[2]);
  });
});
