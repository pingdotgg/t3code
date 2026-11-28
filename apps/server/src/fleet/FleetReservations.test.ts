import { describe, expect, it } from "@effect/vitest";

import { fleetNodeFromConfig, parseFleetLeases, WHOLE_NODE_RESERVED } from "./FleetReservations.ts";

describe("parseFleetLeases", () => {
  it("sums shares per node, counts whole-node leases as all, and skips phones, ports and expired leases", () => {
    const stdout = JSON.stringify([
      { resource: "node:pop-os", owner: "a", until: 2_000, mem: 4 },
      { resource: "node:pop-os", owner: "b", until: 2_000, mem: 1.5 },
      { resource: "node:laptop-gerrit", owner: "c", until: 2_000 },
      { resource: "node:debian-nils", owner: "d", until: 500, mem: 8 },
      { resource: "phone:s23", owner: "e", until: 2_000 },
      { resource: "port:22547", owner: "f", until: 2_000 },
    ]);
    expect(parseFleetLeases(stdout, 1_000)).toEqual({
      "pop-os": 5.5 * 1024 ** 3,
      "laptop-gerrit": WHOLE_NODE_RESERVED,
    });
    expect(parseFleetLeases("not json", 1_000)).toEqual({});
  });
});

describe("fleetNodeFromConfig", () => {
  it("takes the controller's own node, else the one named like this machine", () => {
    const config = (local: boolean) =>
      JSON.stringify({
        nodes: [
          { name: "pc", local },
          { name: "pop-os", host: "192.168.178.23" },
        ],
      });
    expect(fleetNodeFromConfig(config(true), "DESKTOP-1234")).toBe("pc");
    expect(fleetNodeFromConfig(config(false), "POP-OS")).toBe("pop-os");
    expect(fleetNodeFromConfig(config(false), "elsewhere")).toBeUndefined();
  });
});
