import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  managedMachineUpdateDenial,
  updateServers,
  updateServersResultText,
  type UpdatableMachine,
} from "./updateServers.ts";

function machine(
  id: string,
  serverVersion: string,
  overrides: Partial<UpdatableMachine> & { readonly selfUpdate?: "boot-service" | null } = {},
): UpdatableMachine {
  const { selfUpdate = "boot-service", ...rest } = overrides;
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          ...(selfUpdate === null ? {} : { serverSelfUpdate: selfUpdate }),
        },
      } as NonNullable<UpdatableMachine["serverConfig"]>["environment"],
    },
    connected: true,
    canMaintain: true,
    updateState: { status: "idle" },
    ...rest,
  };
}

describe("updateServers", () => {
  it("moves each server along its own channel and reports the ones it could not update", async () => {
    const newest: Record<string, string | null> = {
      "2.0.0": "2.1.0",
      "2.1.0": null,
      "2.2.0-nightly.20261201.1": "2.2.0-nightly.20261202.1",
    };
    const asked: string[][] = [];
    const result = await updateServers(
      [
        machine("stable", "2.0.0"),
        machine("nightly", "2.2.0-nightly.20261201.1"),
        machine("current", "2.1.0"),
        machine("offline", "2.0.0", { connected: false }),
        machine("manual", "2.0.0", { selfUpdate: null }),
        machine("viewer", "2.0.0", { canMaintain: false }),
        machine("fails", "2.0.0"),
        machine("raced", "2.0.0"),
      ],
      {
        findUpdate: async (version) => newest[version] ?? null,
        confirm: async (servers) => {
          asked.push(servers.map(({ label, targetVersion }) => `${label} ${targetVersion}`));
          return true;
        },
        // Another client updated this one while the question was open.
        runningVersion: (environmentId) => (environmentId === "raced" ? "2.1.0" : "2.0.0"),
        update: async ({ label }) =>
          label === "fails" || label === "raced" ? "not a newer version" : null,
        errorText: String,
      },
    );

    expect(asked.map((servers) => servers.toSorted())).toEqual([
      ["fails 2.1.0", "nightly 2.2.0-nightly.20261202.1", "raced 2.1.0", "stable 2.1.0"],
    ]);
    expect(result?.updated).toBe(2);
    expect(updateServersResultText(result!)).toMatchObject({
      summary: "Updated 2 servers.",
      problem: "3 servers were not updated",
    });
    expect(result?.issues.map(({ label }) => label).toSorted()).toEqual([
      "fails",
      "manual",
      "viewer",
    ]);
  });

  it("denies non-nightly/non-preview prereleases when managed policy allows only stable releases", () => {
    const config = {
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { updates: { mode: "auto" as const, allowNightly: false } },
      },
    };
    expect(managedMachineUpdateDenial(config, "1.2.0")).toBeUndefined();
    expect(managedMachineUpdateDenial(config, "1.2.0-nightly.20261028.1")).toContain(
      "Only stable releases",
    );
    expect(managedMachineUpdateDenial(config, "1.2.0-pr.12345.1")).toContain(
      "Only stable releases",
    );
    expect(managedMachineUpdateDenial(config, "1.2.0-rc.1")).toContain("Only stable releases");
  });
});
