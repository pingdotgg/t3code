import type { AuthConnectDevice } from "@t3tools/contracts/auth";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  answerConnectDevices,
  connectDeviceNotice,
  type ConnectDevicesAnswered,
  markConnectDevicesSeen,
  pruneConnectDevicesAnswered,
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
    announce = true,
  ): WatchedConnectHost => ({ environmentId, announce, devices });
  interface Stored {
    readonly seen: Readonly<Record<string, number>>;
    readonly answered: ConnectDevicesAnswered;
  }
  const fresh: Stored = { seen: {}, answered: {} };
  /** What a client does with every evaluation: prune, save the quiet hosts, and answer the notice. */
  const settle = (hosts: ReadonlyArray<WatchedConnectHost>, stored: Stored, answer = true) => {
    const answered = pruneConnectDevicesAnswered(stored.answered, hosts);
    const notice = connectDeviceNotice(hosts, stored.seen, "own", () => answered);
    return {
      announced: notice.devices.map(({ proofKeyThumbprint }) => proofKeyThumbprint),
      on: notice.hosts.map(({ environmentId }) => environmentId),
      seen: markConnectDevicesSeen(stored.seen, [...notice.quiet, ...(answer ? notice.hosts : [])]),
      answered: answer ? answerConnectDevices(answered, notice.hosts, hosts) : answered,
    };
  };

  it("does not announce this client's own key when it arrives after the first look", () => {
    const first = settle([host("a", []), host("b", [])], fresh);
    const own = device("own", 2_000);
    const later = settle([host("a", [own, device("stranger", 3_000)]), host("b", [])], first);

    expect(first.announced).toEqual([]);
    expect(later).toMatchObject({ announced: ["stranger"], on: ["a"] });
    expect(settle([host("a", [own]), host("b", [])], first)).toMatchObject({
      announced: [],
      seen: { a: 2_000 },
    });
  });

  it("announces an answered key once across hosts, also while its first host is not loaded", () => {
    const phone = device("phone", 2_000);
    const start = settle([host("a", []), host("b", [])], fresh);
    const answered = settle([host("a", [phone]), host("b", [])], start);
    const phoneOnB = host("b", [device("phone", 5_000)]);

    expect(answered).toMatchObject({ announced: ["phone"], on: ["a"] });
    expect(settle([host("a", [phone]), phoneOnB], answered)).toMatchObject({
      announced: [],
      seen: { b: 5_000 },
    });
    expect(settle([phoneOnB], answered).announced).toEqual([]);
  });

  it("announces a key again once the host it was answered on stops listing it", () => {
    const start = settle([host("a", []), host("b", [])], fresh);
    const answered = settle([host("a", [device("phone", 2_000)]), host("b", [])], start);
    // A loads without the key and goes away before the key reaches B.
    const revoked = settle([host("a", [])], answered);

    expect(settle([host("b", [device("phone", 5_000)])], revoked).announced).toEqual(["phone"]);
  });

  it("announces a key that returns to the host it was revoked on while another still lists it", () => {
    const start = settle([host("a", []), host("b", [])], fresh);
    const onB = device("x", 20);
    const answered = settle([host("a", [device("x", 10)]), host("b", [onB])], start);
    const revoked = settle([host("a", []), host("b", [onB])], answered);
    const returned = settle([host("a", [device("x", 30)]), host("b", [onB])], revoked);

    expect(answered).toMatchObject({ announced: ["x"], on: ["a", "b"] });
    expect(revoked.announced).toEqual([]);
    expect(returned).toMatchObject({ announced: ["x"], on: ["a"] });
    // The same when this client never saw A without the key.
    expect(settle([host("a", [device("x", 30)]), host("b", [onB])], answered)).toMatchObject({
      announced: ["x"],
      on: ["a"],
    });
  });

  it("does not let an alert answered after its key was revoked vouch for the key", () => {
    const start = settle([host("a", []), host("b", [])], fresh);
    const shown = connectDeviceNotice(
      [host("a", [device("phone", 2_000)])],
      start.seen,
      null,
      () => ({}),
    );
    const late = answerConnectDevices(start.answered, shown.hosts, [host("a", [])]);

    expect(late).toEqual({});
  });

  it("does not take a key on a host that requires approval for one somebody approved", () => {
    const start = settle([host("a", []), host("b", [])], fresh);
    // X got into A unanswered, then approval was turned on there, then X reached B.
    const x = device("x", 2_000);
    const later = settle([host("a", [x], false), host("b", [device("x", 3_000)])], start);

    expect(later).toMatchObject({ announced: ["x"], on: ["b"], seen: { a: 2_000 } });
  });

  it("saves a quiet host's first look while another host has a notice open", () => {
    const start = settle([host("a", [])], fresh);
    const open = settle([host("a", [device("x", 2_000)]), host("b", [])], start, false);
    const next = settle(
      [host("a", [device("x", 2_000)]), host("b", [device("y", 3_000)])],
      open,
      false,
    );

    expect(open.seen).toMatchObject({ b: 0 });
    expect(next.announced).toEqual(["x", "y"]);
  });
});
