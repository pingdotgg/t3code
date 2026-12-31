import type { AuthConnectDevice } from "@t3tools/contracts/auth";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { mergeUnseenConnectDevices, unseenConnectDevices } from "./connectDeviceNotices.ts";

const device = (proofKeyThumbprint: string, approvedAt: number): AuthConnectDevice => ({
  proofKeyThumbprint,
  verificationCode: "ABCD-EFGH",
  approvedAt: DateTime.makeUnsafe(approvedAt),
});

describe("unseenConnectDevices", () => {
  it("starts a new client at the newest key, then reports keys that arrive later", () => {
    const own = device("own", 1_000);
    const first = unseenConnectDevices([own], undefined);
    expect(first).toEqual({ unseen: [], newest: 1_000 });

    const stranger = device("stranger", 2_000);
    expect(unseenConnectDevices([own, stranger], first.newest)).toEqual({
      unseen: [stranger],
      newest: 2_000,
    });
  });
});

describe("mergeUnseenConnectDevices", () => {
  it("counts one key once across hosts and skips hosts with nothing new", () => {
    const phone = (ipAddress: string): AuthConnectDevice => ({
      ...device("phone", 2_000),
      client: { deviceType: "mobile", label: "base-layer Mobile", ipAddress },
    });
    const merged = mergeUnseenConnectDevices([
      { label: "BeeBox", unseen: [phone("172.56.46.52")] },
      { label: "Quiet", unseen: [] },
      { label: "WoodRig", unseen: [phone("73.231.243.107"), device("laptop", 3_000)] },
    ]);

    expect(merged.hosts.map((host) => host.label)).toEqual(["BeeBox", "WoodRig"]);
    expect(merged.devices).toEqual([
      { proofKeyThumbprint: "phone", client: { deviceType: "mobile", label: "base-layer Mobile" } },
      { proofKeyThumbprint: "laptop" },
    ]);
  });
});
