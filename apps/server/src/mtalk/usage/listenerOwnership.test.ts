import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import {
  UsageListenerOwnership,
  linuxListenerOwners,
  macListenerOwners,
} from "./listenerOwnership.ts";

// Kernel /proc/net/tcp column order, with synthetic sockets and owners.
const table = (
  address: string,
  uid: string,
  state = "0A",
) => `sl local_address rem_address st tx_queue tr retrnsmt uid timeout inode
0: ${address}:207D 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 123`;
it("reads Linux loopback and wildcard listener owners, ignoring other ports, addresses and non-listeners", () => {
  expect(linuxListenerOwners([table("0100007F", "1000")], 8317)).toEqual([1000]);
  expect(
    linuxListenerOwners(
      [table("00000000", "1000"), table("00000000000000000000000000000000", "2000")],
      8317,
    ),
  ).toEqual([1000, 2000]);
  expect(linuxListenerOwners([table("0000000000000000FFFF00000100007F", "1000")], 8317)).toEqual([
    1000,
  ]);
  expect(linuxListenerOwners([table("0100007F", "1000")], 8318)).toBeUndefined();
  expect(
    linuxListenerOwners([table("0200007F", "1000"), table("0100007F", "1000", "01")], 8317),
  ).toBeUndefined();
  expect(linuxListenerOwners([table("0100007F", "invalid")], 8317)).toBeUndefined();
});
it.effect("does not claim ownership on an unsupported platform", () =>
  Effect.gen(function* () {
    const probe = yield* UsageListenerOwnership;
    expect(yield* probe.owners(8317)).toBeUndefined();
  }).pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.provide(NodeServices.layer)),
);

it("parses macOS owners per process and only for addresses reachable through IPv4 loopback", () => {
  const row = (address: string, uid = "1000") => `p123\nu${uid}\nf9\nn${address}\n`;
  for (const address of ["127.0.0.1:8317", "*:8317", "[::ffff:127.0.0.1]:8317"])
    expect(macListenerOwners(row(address), 8317)).toEqual([1000]);
  for (const address of ["[::1]:8317", "192.0.2.1:8317", "127.0.0.1:8318"])
    expect(macListenerOwners(row(address), 8317)).toBeUndefined();
  expect(macListenerOwners(row("[::1]:8317", "2000") + row("127.0.0.1:8317"), 8317)).toEqual([
    1000,
  ]);
  expect(macListenerOwners(row("*:8317") + row("127.0.0.1:8317", "2000"), 8317)).toEqual([
    1000, 2000,
  ]);
  expect(macListenerOwners(row("127.0.0.1:8317", "invalid"), 8317)).toBeUndefined();
  expect(macListenerOwners("p123\nf9\nn127.0.0.1:8317\n", 8317)).toBeUndefined();
  expect(macListenerOwners("u1000\nn127.0.0.1:8317\n", 8317)).toBeUndefined();
  expect(
    macListenerOwners(row("127.0.0.1:8317") + "p456\nf9\nn127.0.0.1:8317\n", 8317),
  ).toBeUndefined();
});
