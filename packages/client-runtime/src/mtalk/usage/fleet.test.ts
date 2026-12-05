import { expect, it } from "vite-plus/test";
import { needsFleetConnection } from "./fleet.ts";

it("individual Connect and Connect all skip every saved Mac, including disabled and disconnected Macs", () => {
  const saved = [
    { environmentId: "cedar", enabled: true, phase: "connected" },
    { environmentId: "birch", enabled: false, phase: "disconnected" },
    { environmentId: "aspen", enabled: true, phase: "disconnected" },
  ];
  const savedIds = new Set(saved.map((environment) => environment.environmentId));
  for (const environment of saved)
    expect(needsFleetConnection(environment.environmentId, savedIds)).toBe(false);
  const discovered = [...saved, { environmentId: "maple", enabled: true, phase: "disconnected" }];
  expect(
    discovered
      .filter((environment) => needsFleetConnection(environment.environmentId, savedIds))
      .map((environment) => environment.environmentId),
  ).toEqual(["maple"]);
  expect(needsFleetConnection("maple", undefined)).toBe(true);
});
