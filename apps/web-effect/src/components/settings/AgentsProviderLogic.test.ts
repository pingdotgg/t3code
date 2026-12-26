import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";

import type { AgentsEnvironment } from "../../domain/settings/AgentsModel.ts";
import { buildProviderRows } from "./AgentsProviderLogic.ts";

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
