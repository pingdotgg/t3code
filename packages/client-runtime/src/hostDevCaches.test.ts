import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostDevCacheEntry } from "@t3tools/contracts/resourceTelemetry";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";
import {
  groupDevCaches,
  devCacheBytes,
  devCacheReview,
  createDevCacheCleaner,
} from "./hostDevCaches.ts";

const file: HostDevCacheEntry = {
  id: "cache:npm-cache",
  label: "npm",
  category: "node",
  sizeBytes: 200,
  detail: "",
  explanation: "Packages download again.",
  safety: "regenerable",
  actionKind: "file",
  path: "/test/.npm/_cacache",
  lastModifiedAt: 1,
};
const device: HostDevCacheEntry = {
  ...file,
  id: "simctl:device:A",
  actionKind: "simctl-device",
  category: "simulators",
  path: null,
  unavailable: true,
  sizeBytes: 100,
  safety: "review",
};
const prune: HostDevCacheEntry = {
  ...device,
  unavailable: false,
  id: "simctl:unavailable",
  actionKind: "simctl-unavailable",
  sizeBytes: 300,
};
const entries = [device, file, prune];
it("groups and filters largest first, counting unavailable devices only once", () => {
  expect(groupDevCaches(entries).map((g) => g.category)).toEqual(["simulators", "node"]);
  expect(groupDevCaches(entries, "simulators")).toEqual([
    { category: "simulators", rows: [prune, device] },
  ]);
  expect(devCacheBytes(entries)).toBe(500);
  expect(devCacheBytes([file, device])).toBe(300);
});
it("keeps similar runtimes distinct under a shared warning and confirms the precise target", () => {
  const runtimes = ["iOS-27-2", "iOS-27-2-iPhone19-4"].map((name, index) => ({
    ...device,
    label: "Simulator runtime",
    id: "simctl:runtime:" + index,
    detail: "com.apple.CoreSimulator.SimRuntime." + name + " · 27.2 · " + index,
    unavailable: false,
    actionKind: "simctl-runtime" as const,
    sizeBytes: 500,
  }));
  const review = devCacheReview(
    {
      result: {
        entries: [
          file,
          ...runtimes,
          { ...runtimes[0]!, id: "extra", explanation: "Separate warning", sizeBytes: null },
        ],
        partial: false,
      },
      filter: "all",
      selected: new Set([runtimes[1]!.id]),
      cleaning: false,
      scanning: false,
      feedback: null,
      error: null,
    },
    "host",
    false,
    mSource,
  );
  const group = review.groups[0]!;
  expect(group.category).toBe("simulators");
  expect(group.branches).toHaveLength(2);
  expect(group.branches[0]!.entries.map((row) => row.name)).toEqual([
    "iOS 27.2",
    "iOS 27.2 · iPhone19,4",
  ]);
  expect(group.size).toContain("At least");
  expect(review.entries).toEqual([runtimes[1]]);
  expect(review.message).toContain(runtimes[1]!.detail);
});
it("selects safe files in scope and refuses stale, revoked and detached confirmations", async () => {
  const registry = AtomRegistry.make();
  const permission = Atom.make(true);
  const allowed = { permissionAtom: () => permission, requiredScopes: () => [] };
  const requests: unknown[] = [];
  const cleaner = createDevCacheCleaner(registry, EnvironmentId.make("test"), {
    scanHostDevCaches: {
      ...allowed,
      label: "scan",
      run: () => Effect.succeed({ entries, partial: false }),
    },
    cleanHostDevCaches: {
      ...allowed,
      label: "clean",
      run: (_, { input }) =>
        Effect.sync(() => {
          requests.push(input);
          return { deletedIds: input.ids, failed: [] };
        }),
    },
  });
  const dispose = cleaner.subscribe(() => {});
  await cleaner.scan(mSource);
  cleaner.selectSafe();
  const selected = () => cleaner.getSnapshot().selected;
  const stale = selected();
  expect([...stale]).toEqual([file.id]);
  cleaner.filter("simulators");
  expect(selected().size).toBe(0);
  await cleaner.clean(stale, true, mSource);
  cleaner.toggle(device.id);
  cleaner.toggle(prune.id);
  expect([...selected()]).toEqual([prune.id]);
  expect(devCacheReview(cleaner.getSnapshot(), "host", false, mSource).warning).toContain(
    "permanently",
  );
  registry.set(permission, false);
  await cleaner.clean(selected(), false, mSource);
  registry.set(permission, true);
  cleaner.filter("all");
  cleaner.selectSafe();
  await cleaner.clean(selected(), false, mSource);
  cleaner.selectSafe();
  dispose();
  await cleaner.clean(selected(), true, mSource);
  expect(requests).toEqual([{ ids: [file.id], mode: "trash" }]);
  registry.dispose();
});
