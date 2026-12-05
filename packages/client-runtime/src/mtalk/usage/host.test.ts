import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { usageHostWriter } from "./host.ts";
const cedar = EnvironmentId.make("cedar");
const birch = EnvironmentId.make("birch");
it("uses only writable connected Macs with permission, preferring the primary Mac on web", () => {
  const mac = (writable?: boolean, phase = "connected") => ({
    connection: { phase },
    serverConfig: writable === undefined ? {} : { mtalkUsageHostWritable: writable },
  });
  const all = new Map([
    [cedar, mac(true)],
    [birch, mac(true)],
  ]);
  expect(usageHostWriter(all, () => true, birch)).toBe(birch);
  for (const unavailable of [mac(false), mac(undefined), mac(true, "disconnected")]) {
    all.set(birch, unavailable);
    expect(usageHostWriter(all, () => true, birch)).toBe(cedar);
  }
  all.set(birch, mac(true));
  expect(usageHostWriter(all, (id) => id === cedar, birch)).toBe(cedar);
  expect(usageHostWriter(all, () => false, birch)).toBeNull();
});
