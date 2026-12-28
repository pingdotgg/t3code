import type { AuthConnectDevice } from "@t3tools/contracts/auth";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  connectDeviceNotice,
  type ConnectDevicesSeen,
  markConnectDevicesSeen,
  mergeUnseenConnectDevices,
  unseenConnectDevices,
  type WatchedConnectHost,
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
});

describe("connectDeviceNotice", () => {
  const host = (
    environmentId: string,
    devices: ReadonlyArray<AuthConnectDevice>,
  ): WatchedConnectHost => ({ environmentId, announce: true, devices });
  /** What a client does with every evaluation: save the quiet hosts, and the notice once answered. */
  const settle = (
    hosts: ReadonlyArray<WatchedConnectHost>,
    seen: ConnectDevicesSeen,
    answer = true,
  ) => {
    const notice = connectDeviceNotice(hosts, seen, "own");
    return {
      announced: notice.devices.map(({ proofKeyThumbprint }) => proofKeyThumbprint),
      on: notice.hosts.map(({ environmentId }) => environmentId),
      seen: markConnectDevicesSeen(seen, [...notice.quiet, ...(answer ? notice.hosts : [])]),
    };
  };

  it("does not announce this client's own key when it arrives after the first look", () => {
    const first = settle([host("a", []), host("b", [])], {});
    const own = device("own", 2_000);
    const stranger = device("stranger", 3_000);
    const later = settle([host("a", [own, stranger]), host("b", [])], first.seen);

    expect(first.announced).toEqual([]);
    expect(later).toMatchObject({ announced: ["stranger"], on: ["a"] });
    expect(settle([host("a", [own]), host("b", [])], first.seen)).toMatchObject({
      announced: [],
      seen: { a: 2_000 },
    });
  });

  it("announces a key once across hosts until it is revoked where it was answered for", () => {
    const phone = device("phone", 2_000);
    const start = settle([host("a", []), host("b", [])], {});
    const answered = settle([host("a", [phone]), host("b", [])], start.seen);
    const phoneOnB = device("phone", 5_000);
    const reached = settle([host("a", [phone]), host("b", [phoneOnB])], answered.seen);

    expect(answered).toMatchObject({ announced: ["phone"], on: ["a"] });
    expect(reached).toMatchObject({ announced: [], seen: { b: 5_000 } });
    // Revoked on A, or A no longer watched: nothing vouches for the key.
    expect(settle([host("a", []), host("b", [phoneOnB])], answered.seen).announced).toEqual([
      "phone",
    ]);
    expect(settle([host("b", [phoneOnB])], answered.seen).announced).toEqual(["phone"]);
  });

  it("still announces a key that was only there when this client first looked", () => {
    const old = device("old", 1_000);
    const start = settle([host("a", []), host("b", [old])], {});

    expect(start.announced).toEqual([]);
    expect(settle([host("a", [device("old", 4_000)]), host("b", [old])], start.seen)).toMatchObject(
      { announced: ["old"], on: ["a"] },
    );
  });

  it("saves a quiet host's first look while another host has a notice open", () => {
    const start = settle([host("a", [])], {});
    const open = settle([host("a", [device("x", 2_000)]), host("b", [])], start.seen, false);
    const next = settle(
      [host("a", [device("x", 2_000)]), host("b", [device("y", 3_000)])],
      open.seen,
      false,
    );

    expect(open.seen).toMatchObject({ b: 0 });
    expect(next.announced).toEqual(["x", "y"]);
  });

  it("counts a key approved by hand as known on the hosts that skip approval", () => {
    const start = settle([{ ...host("a", []), announce: false }, host("b", [])], {});
    const approved = { ...host("a", [device("phone", 2_000)]), announce: false };

    expect(settle([approved, host("b", [device("phone", 3_000)])], start.seen)).toMatchObject({
      announced: [],
      seen: { a: 2_000, b: 3_000 },
    });
  });
});
