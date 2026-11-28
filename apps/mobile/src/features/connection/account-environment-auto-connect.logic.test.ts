import { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { describe, expect, it } from "vite-plus/test";

import {
  ACCOUNT_DISCOVERY_INTERVAL_MS,
  accountDiscoveryDue,
  accountEnvironmentsToConnect,
} from "./account-environment-auto-connect.logic";

function accountEnvironment(environmentId: string): RelayClientEnvironmentRecord {
  return {
    environmentId: EnvironmentId.make(environmentId),
    label: environmentId,
    endpoint: {
      httpBaseUrl: `https://${environmentId}.cloud.example.test/`,
      wsBaseUrl: `wss://${environmentId}.cloud.example.test/ws`,
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-01-01T00:00:00.000Z",
  };
}

const base = {
  enabled: true,
  signedIn: true,
  catalogReady: true,
  discovered: ["saved", "removed", "registering", "new"].map(accountEnvironment),
  catalogEnvironmentIds: new Set([EnvironmentId.make("saved")]),
  dismissedEnvironmentIds: new Set(["removed"]),
  inFlightEnvironmentIds: new Set([EnvironmentId.make("registering")]),
};

describe("accountEnvironmentsToConnect", () => {
  it("connects only account machines that are not saved, removed, or already registering", () => {
    expect(
      accountEnvironmentsToConnect(base).map((environment) => environment.environmentId),
    ).toEqual(["new"]);
  });

  it("connects nothing when off, signed out, or before the saved machines are loaded", () => {
    for (const patch of [{ enabled: false }, { signedIn: false }, { catalogReady: false }]) {
      expect(accountEnvironmentsToConnect({ ...base, ...patch })).toEqual([]);
    }
  });
});

describe("accountDiscoveryDue", () => {
  it("asks the account again at most every five minutes", () => {
    expect(accountDiscoveryDue(null, 0)).toBe(true);
    expect(accountDiscoveryDue(0, ACCOUNT_DISCOVERY_INTERVAL_MS - 1)).toBe(false);
    expect(accountDiscoveryDue(0, ACCOUNT_DISCOVERY_INTERVAL_MS)).toBe(true);
  });
});
