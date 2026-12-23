import type { SandboxProfileStatus, SandboxServiceStatus } from "@t3tools/contracts/sandboxService";
import { describe, expect, it } from "vitest";

import { keyedSandboxProfiles, presentSandboxService } from "./sandboxService.ts";

const unconfiguredInventory = {
  configured: false,
  configurationStatus: "not-configured",
  configuredPoolCount: 0,
  configuredSlotCount: 0,
  executionModes: [],
  profiles: [],
  recordedReservationCount: 0,
  recordedHostReservationCount: 0,
  recordedVmReservationCount: 0,
  expiredReservationCount: 0,
} as const;
const profile = {
  profile: "remote",
  provider: "e2b",
  connection: "connected",
  workerHeartbeat: "seen",
  checkedAt: "2026-12-21T12:00:00Z",
} as const;

function checked(profileStatus: SandboxProfileStatus): SandboxServiceStatus {
  return {
    broker: {
      configured: true,
      configurationStatus: "ready",
      configuration: { provider: "e2b", profile: profileStatus.profile },
      recordedResourceCount: 0,
    },
    inventory: unconfiguredInventory,
    profiles: [profileStatus],
    issues: [],
  };
}

const present = (status: SandboxServiceStatus) =>
  presentSandboxService({ broker: null, inventory: null, status });

describe("presentSandboxService", () => {
  it("keeps gateway authentication separate from a missing worker heartbeat", () => {
    const missing = present(checked({ ...profile, workerHeartbeat: "missing" }));
    expect(missing.statusLabel).toBe("Needs attention");
    expect(missing.profiles[0]).toMatchObject({
      connectionLabel: "Authenticated",
      heartbeatLabel: "No recent heartbeat at check",
      tone: "warning",
      checkedAt: profile.checkedAt,
    });
    const seen = present(checked(profile));
    expect(seen.statusLabel).toBe("Checks passed");
    expect(seen.profiles[0]?.tone).toBe("ok");
    expect(seen.summary).toContain("A heartbeat does not guarantee a sandbox can start.");
    const rows = keyedSandboxProfiles([...seen.profiles, ...missing.profiles]);
    expect(new Set(rows.map(({ key }) => key)).size).toBe(2);
    expect(
      keyedSandboxProfiles([...missing.profiles, ...seen.profiles]).map(({ key }) => key),
    ).toEqual(rows.map(({ key }) => key));
  });

  it("requires a CLI update instead of trusting heartbeat data without a verified connection", () => {
    const unsupported = present(checked({ ...profile, connection: "unsupported" }));
    expect(unsupported.statusLabel).toBe("Needs attention");
    expect(unsupported.profiles[0]).toMatchObject({
      connectionLabel: "CLI update required",
      heartbeatLabel: "Heartbeat not verified",
      tone: "warning",
      issues: ["Update the Trogon CLI on this server to enable sandbox connection checks."],
    });
  });

  it("does not substitute stale legacy configuration when a new snapshot cannot read it", () => {
    const result = presentSandboxService({
      broker: {
        configured: true,
        configurationStatus: "ready",
        configuration: { provider: "e2b", profile: "prior-profile" },
        resources: [],
      },
      inventory: null,
      status: { broker: null, inventory: null, profiles: [], issues: ["broker-inventory"] },
    });
    expect(result.statusLabel).toBe("Needs attention");
    expect(result.details).toContainEqual({ label: "Sandbox broker", value: "Status unavailable" });
    expect(JSON.stringify(result)).not.toContain("prior-profile");
  });

  it("does not treat host-only configuration as a passed remote connection check", () => {
    const status: SandboxServiceStatus = {
      broker: {
        configured: false,
        configurationStatus: "not-configured",
        recordedResourceCount: 0,
      },
      inventory: {
        ...unconfiguredInventory,
        configured: true,
        configurationStatus: "ready",
        configuredPoolCount: 1,
        configuredSlotCount: 4,
        executionModes: ["host"],
      },
      profiles: [],
      issues: [],
    };
    const local = present(status);
    expect(local.statusLabel).toBe("Configured");
    expect(local.profiles).toEqual([]);
    expect(local.summary).toContain("do not require a remote gateway check");
    expect(
      present({ ...status, broker: null, issues: ["broker-inventory"] }).summary,
    ).not.toContain("Host-only");
  });
});
