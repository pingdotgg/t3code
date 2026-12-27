import type { AuthConnectDevice } from "@t3tools/contracts/auth";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  knownConnectDeviceKeys,
  mergeUnseenConnectDevices,
  partitionQuietConnectHosts,
  unseenConnectDevices,
} from "./connectDeviceNotices.ts";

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
      client: { deviceType: "mobile", label: "T3 Code Mobile", ipAddress },
    });
    const merged = mergeUnseenConnectDevices([
      { label: "BeeBox", unseen: [phone("172.56.46.52")] },
      { label: "Quiet", unseen: [] },
      { label: "WoodRig", unseen: [phone("73.231.243.107"), device("laptop", 3_000)] },
    ]);

    expect(merged.hosts.map((host) => host.label)).toEqual(["BeeBox", "WoodRig"]);
    expect(merged.devices).toEqual([
      { proofKeyThumbprint: "phone", client: { deviceType: "mobile", label: "T3 Code Mobile" } },
      { proofKeyThumbprint: "laptop" },
    ]);
  });

  it("ignores this client's own key and devices already seen on another host", () => {
    const macMini = device("mac-mini", 1_000);
    const phone = device("phone", 1_500);
    const windows = device("windows", 2_000);
    const phoneOnWindows = device("phone", 2_500);

    expect(unseenConnectDevices([macMini], 0, "mac-mini")).toEqual({
      unseen: [],
      newest: 1_000,
    });

    const knownKeys = knownConnectDeviceKeys(
      [
        { devices: [phone, windows], seenThrough: 1_500 },
        { devices: [macMini, phoneOnWindows], seenThrough: 1_000 },
      ],
      "mac-mini",
    );
    const merged = mergeUnseenConnectDevices(
      [
        {
          label: "Mac Mini",
          ...unseenConnectDevices([phone, windows], 1_500, "mac-mini"),
        },
        {
          label: "Windows",
          ...unseenConnectDevices([macMini, phoneOnWindows], 1_000, "mac-mini"),
        },
      ],
      { knownProofKeyThumbprints: knownKeys },
    );

    expect(merged.hosts.map((host) => host.label)).toEqual(["Mac Mini"]);
    expect(merged.devices).toEqual([{ proofKeyThumbprint: "windows" }]);
  });

  it("preserves a pending warning on an existing host when a newly watched host initializes with the same key", () => {
    const phone = device("phone", 1_500);
    const stranger = device("stranger", 2_000);
    const strangerOnNewHost = device("stranger", 2_100);
    const quietHostDevice = device("existing", 1_200);

    const watched = [
      {
        label: "Host A",
        devices: [phone, stranger],
        seenThrough: 1_500 as number | undefined,
        ...unseenConnectDevices([phone, stranger], 1_500, "own"),
      },
      {
        label: "Host B",
        devices: [phone, strangerOnNewHost],
        seenThrough: undefined as number | undefined,
        ...unseenConnectDevices([phone, strangerOnNewHost], undefined, "own"),
      },
      {
        label: "Host C",
        devices: [quietHostDevice],
        seenThrough: undefined as number | undefined,
        ...unseenConnectDevices([quietHostDevice], undefined, "own"),
      },
    ];

    const knownKeys = knownConnectDeviceKeys(watched, "own");
    expect(knownKeys.has("stranger")).toBe(false);
    expect(knownKeys.has("phone")).toBe(true);

    const notice = mergeUnseenConnectDevices(watched, { knownProofKeyThumbprints: knownKeys });
    expect(notice.hosts.map((host) => host.label)).toEqual(["Host A"]);
    expect(notice.devices).toEqual([{ proofKeyThumbprint: "stranger" }]);

    const { quiet, deferred } = partitionQuietConnectHosts(watched, notice);
    expect(quiet.map((host) => host.label)).toEqual(["Host C"]);
    expect(deferred.map((host) => host.label)).toEqual(["Host B"]);
  });
});
