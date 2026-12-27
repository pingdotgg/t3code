import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";
import type { HostBuildArtifactEntry } from "@t3tools/contracts/resourceTelemetry";
import {
  createArtifactCleaner,
  artifactRows,
  artifactTarget,
  olderArtifacts,
} from "./buildArtifacts.ts";

it("selects only projects strictly older than 30 days after filtering and sorting", () => {
  const now = Date.UTC(2026, 11, 27);
  const node: HostBuildArtifactEntry = {
    path: "/app/node_modules",
    projectName: "app",
    projectPath: "/app",
    name: "node_modules",
    profile: "node",
    lastModifiedAt: now - 30 * 86_400_000,
    sizeBytes: 150,
  };
  const flutter: HostBuildArtifactEntry = {
    path: "C:\\client\\ios\\Pods",
    projectName: "client",
    projectPath: "C:\\client",
    name: "Pods",
    profile: "flutter",
    lastModifiedAt: node.lastModifiedAt - 1,
    sizeBytes: 100,
  };
  const entries = [flutter, node];
  expect(artifactRows(entries, "size")).toEqual([node, flutter]);
  expect(artifactRows(entries, "age")).toEqual([flutter, node]);
  expect(artifactRows(entries, "name")).toEqual([node, flutter]);
  expect(artifactRows(entries, "path")).toEqual([node, flutter]);
  expect(olderArtifacts(artifactRows(entries, "size", "node"), now)).toEqual([]);
  expect(olderArtifacts(artifactRows(entries, "path", "flutter"), now)).toEqual([flutter.path]);
  expect(olderArtifacts(entries, now)).toEqual([flutter.path]);
  expect(artifactTarget(flutter)).toBe("ios/Pods");
  expect(artifactTarget(node)).toBe("node_modules");
});

it("invalidates stale cleanup confirmations on selection, scope, access and session changes", async () => {
  const registry = AtomRegistry.make();
  const permission = Atom.make(true);
  const allowed = { permissionAtom: () => permission, requiredScopes: () => [] };
  const entry = {
    path: "/web/.next",
    profile: "node" as const,
    name: ".next",
    projectName: "web",
    projectPath: "/web",
    sizeBytes: 100,
    lastModifiedAt: 1,
  };
  const deleted: string[] = [];
  const cleaner = createArtifactCleaner(registry, EnvironmentId.make("test"), "/", {
    scanBuildArtifacts: {
      ...allowed,
      label: "scan",
      run: () =>
        Effect.succeed({
          entries: [entry],
          totalBytes: 100,
          scannedRoots: ["/web"],
          skippedCount: 0,
          truncated: false,
        }),
    },
    cleanBuildArtifacts: {
      ...allowed,
      label: "clean",
      run: (_, { input }) =>
        Effect.sync(() => {
          deleted.push(...input.paths);
          return { deletedPaths: input.paths, reclaimedBytes: 100, failed: [] };
        }),
    },
  });
  const dispose = cleaner.subscribe(() => {});
  await cleaner.scan(mSource);
  cleaner.select([entry.path, "/web"]);
  const first = cleaner.getSnapshot().selected;
  expect([...first]).toEqual([entry.path]);
  cleaner.toggle(entry.path);
  await cleaner.clean(first, "permanent", mSource);
  cleaner.select([entry.path]);
  const second = cleaner.getSnapshot().selected;
  registry.set(permission, false);
  await cleaner.clean(second, "trash", mSource);
  registry.set(permission, true);
  cleaner.setDisk(true);
  await cleaner.clean(second, "permanent", mSource);
  await cleaner.scan(mSource);
  cleaner.select([entry.path]);
  dispose();
  await cleaner.clean(cleaner.getSnapshot().selected, "permanent", mSource);
  expect(deleted).toEqual([]);
  registry.dispose();
});
