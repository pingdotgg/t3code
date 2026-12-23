import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { previewThreads, seededPreviewRandom } from "./threadRowPreviewThreads.ts";

it("puts every sample title first about equally often across seeds", () => {
  const seeds = 1600;
  const firstCounts = new Map<string, number>();
  for (let seed = 0; seed < seeds; seed += 1) {
    const [first] = previewThreads({
      environmentId: EnvironmentId.make("environment-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      now: 0,
      random: seededPreviewRandom(seed),
    });
    firstCounts.set(first!.thread.title, (firstCounts.get(first!.thread.title) ?? 0) + 1);
  }
  const expected = seeds / firstCounts.size;
  expect(firstCounts.size).toBe(8);
  for (const count of firstCounts.values()) {
    expect(Math.abs(count - expected)).toBeLessThan(expected * 0.25);
  }
});
