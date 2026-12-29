import type { AuthConnectDevice } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  acknowledgeApprovedConnectDevices,
  acknowledgeConnectDevices,
  connectDeviceArrivals,
  type ConnectDevicesSeen,
  mergeConnectDeviceArrivals,
  settleConnectDevices,
} from "./connectDeviceNotices.ts";

const device = (proofKeyThumbprint: string, approvedAt: number): AuthConnectDevice => ({
  proofKeyThumbprint,
  verificationCode: "ABCD-EFGH",
  approvedAt: DateTime.makeUnsafe(approvedAt),
});

const host = (id: string, devices: ReadonlyArray<AuthConnectDevice>, approvalRequired = false) => ({
  environmentId: EnvironmentId.make(id),
  approvalRequired,
  devices,
});

const seenAt = (seenThrough: Record<string, number>): ConnectDevicesSeen => ({
  seenThrough,
  known: {},
});

const noticeFor = (
  hosts: ReadonlyArray<ReturnType<typeof host>>,
  seen: ConnectDevicesSeen,
  own: string | null,
) =>
  mergeConnectDeviceArrivals(
    hosts.map((entry) => connectDeviceArrivals(entry, seen)),
    seen,
    own,
  );

const announce = (hosts: ReadonlyArray<ReturnType<typeof host>>, seen: ConnectDevicesSeen) => {
  const notice = noticeFor(hosts, seen, "own");
  const afterQuiet = settleConnectDevices(seen, notice.quiet);
  return {
    announced: notice.hosts.map(
      ({ environmentId }) =>
        `${environmentId}: ${notice.devices.map((entry) => entry.proofKeyThumbprint).join(" ")}`,
    ),
    afterQuiet,
    afterOk: acknowledgeConnectDevices(afterQuiet, notice.hosts),
  };
};

describe("mergeConnectDeviceArrivals", () => {
  it("starts a new client at the newest key, then reports keys that arrive later", () => {
    const first = announce([host("a", [device("old", 1_000)])], seenAt({}));
    expect(first.announced).toEqual([]);
    expect(first.afterQuiet.seenThrough).toEqual({ a: 1_000 });

    const later = [host("a", [device("old", 1_000), device("stranger", 2_000)])];
    expect(announce(later, first.afterQuiet).announced).toEqual(["a: stranger"]);
  });

  it("counts one key once across hosts and skips hosts with nothing new", () => {
    const phone = (ipAddress: string): AuthConnectDevice => ({
      ...device("phone", 2_000),
      client: { deviceType: "mobile", label: "T3 Code Mobile", ipAddress },
    });
    const notice = noticeFor(
      [
        host("a", [phone("172.56.46.52")]),
        host("quiet", []),
        host("b", [phone("73.231.243.107"), device("laptop", 3_000)]),
      ],
      seenAt({ a: 0, quiet: 0, b: 0 }),
      null,
    );

    expect(notice.hosts.map(({ environmentId }) => environmentId)).toEqual(["a", "b"]);
    expect(notice.devices).toEqual([
      { proofKeyThumbprint: "phone", client: { deviceType: "mobile", label: "T3 Code Mobile" } },
      { proofKeyThumbprint: "laptop" },
    ]);
  });

  it("never announces this client's own key", () => {
    const own = announce([host("a", [device("own", 2_000)])], seenAt({ a: 1_000 }));
    expect(own.announced).toEqual([]);
    expect(own.afterQuiet.seenThrough).toEqual({ a: 2_000 });
  });

  it("does not repeat a device acknowledged on another host", () => {
    const a = host("a", [device("phone", 2_000)]);
    const { afterOk } = announce([a], seenAt({ a: 1_000, b: 1_000 }));
    const b = host("b", [device("phone", 3_000), device("stranger", 3_100)]);
    expect(announce([a, b], afterOk).announced).toEqual(["b: stranger"]);
    // The host it was acknowledged on is asleep.
    expect(announce([b], afterOk).announced).toEqual(["b: stranger"]);
  });

  it("does not take a first-load baseline for an acknowledgement", () => {
    const b = host("b", [device("stranger", 2_100)]);
    const { afterQuiet } = announce([b], seenAt({ a: 1_000 }));
    const a = host("a", [device("stranger", 2_000)]);
    expect(announce([a, b], afterQuiet).announced).toEqual(["a: stranger"]);
  });

  it("announces a revoked device that signs in again", () => {
    const a = host("a", [device("stranger", 2_000)]);
    const b = host("b", [device("stranger", 2_000)]);
    const { afterOk } = announce([a, b], seenAt({ a: 1_000, b: 1_000 }));

    const back = host("a", [device("stranger", 3_000)]);
    // Revoked everywhere, and on this host only.
    expect(announce([back, host("b", [])], afterOk).announced).toEqual(["a: stranger"]);
    expect(announce([back, b], afterOk).announced).toEqual(["a: stranger"]);
    // Revoked on the hosts that knew it, then new to a third.
    const c = host("c", [device("stranger", 3_000)]);
    const seen = { ...afterOk, seenThrough: { ...afterOk.seenThrough, c: 1_000 } };
    expect(announce([host("a", []), host("b", []), c], seen).announced).toEqual(["c: stranger"]);
  });

  it("announces a device revoked on a host that knew it only from the first load", () => {
    const onA = host("a", [device("phone", 1_000)]);
    const onB = host("b", [device("phone", 2_000)]);
    const baseline = announce([onA, host("b", [])], seenAt({})).afterQuiet;
    const { announced, afterOk } = announce([onA, onB], baseline);
    expect(announced).toEqual(["b: phone"]);

    const revoked = announce([host("a", []), onB], afterOk).afterQuiet;
    const back = host("a", [device("phone", 3_000)]);
    expect(announce([back, onB], revoked).announced).toEqual(["a: phone"]);
  });

  it("stops trusting a revoked acknowledgement after its host disconnects", () => {
    const { afterOk } = announce(
      [host("a", [device("stranger", 2_000)])],
      seenAt({ a: 1_000, b: 1_000 }),
    );
    const { afterQuiet } = announce([host("a", [])], afterOk);
    const b = host("b", [device("stranger", 3_000)]);
    expect(announce([b], afterQuiet).announced).toEqual(["b: stranger"]);

    const staleNotice = noticeFor(
      [host("a", [device("stranger", 2_000)])],
      seenAt({ a: 1_000, b: 1_000 }),
      "own",
    );
    const afterRevokedAck = acknowledgeConnectDevices(
      afterQuiet,
      staleNotice.hosts,
      new Map([[EnvironmentId.make("a"), host("a", [])]]),
    );
    expect(afterRevokedAck.seenThrough[EnvironmentId.make("a")]).toBe(2_000);
    expect(announce([b], afterRevokedAck).announced).toEqual(["b: stranger"]);
  });

  it("does not take a silently skipped device for an acknowledged one", () => {
    const p = device("p", 2_000);
    const start = seenAt({ a: 1_000, b: 1_000, c: 1_000 });
    const { afterOk } = announce([host("a", [p])], start);
    const onC = host("c", [p]);

    const skipped = announce([host("a", [p]), host("b", [p])], afterOk);
    expect(skipped.announced).toEqual([]);
    expect(announce([host("a", []), host("b", [p]), onC], skipped.afterQuiet).announced).toEqual([
      "c: p",
    ]);

    // Skipped next to a device that was announced.
    const withStranger = host("b", [p, device("stranger", 2_100)]);
    const mixed = announce([host("a", [p]), withStranger], afterOk);
    expect(mixed.announced).toEqual(["b: stranger"]);
    expect(announce([host("a", []), withStranger, onC], mixed.afterOk).announced).toEqual(["c: p"]);
  });

  it("does not take a device on a host that requires approval for an approved one", () => {
    // It got in before approval was turned on.
    const a = host("a", [device("stranger", 2_000)], true);
    const b = host("b", [device("stranger", 2_001)]);
    const seen = seenAt({ a: 1_000, b: 1_000 });
    expect(announce([a, b], seen).announced).toEqual(["b: stranger"]);
    expect(announce([a, b], announce([a], seen).afterQuiet).announced).toEqual(["b: stranger"]);

    // Explicitly approving the device on host A acknowledges it across hosts without trusting baselines.
    const manuallyApproved = acknowledgeApprovedConnectDevices(
      seen,
      EnvironmentId.make("a"),
      a.devices,
      new Set(["ABCD-EFGH"]),
    );
    expect(manuallyApproved.matchedCodes).toEqual(["ABCD-EFGH"]);
    expect(announce([a, b], manuallyApproved.seen).announced).toEqual([]);
  });
});
