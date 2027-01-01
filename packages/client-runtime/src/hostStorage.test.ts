import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStorageAnalysisState } from "@t3tools/contracts/resourceTelemetry";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import * as EnvironmentRegistry from "./connection/registry.ts";
import * as Persistence from "./platform/persistence.ts";
import * as EnvironmentServers from "./state/environmentServers.ts";
import * as VcsStatuses from "./state/vcsStatuses.ts";
import { createServerEnvironmentAtoms } from "./state/server.ts";
import { createVcsEnvironmentAtoms } from "./state/vcs.ts";
import { createStorageManager, storageBreadcrumbs } from "./storageManager.ts";
import { summarizeHostStorage } from "./hostStorage.ts";

const GiB = 1024 ** 3;

describe("summarizeHostStorage", () => {
  it("does not add a WSL distro disk to the Windows drives that may hold it", () => {
    const storage = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 900 * GiB, totalBytes: 1000 * GiB },
        { mount: "/mnt/c", freeBytes: 200 * GiB, totalBytes: 500 * GiB, isWslDrive: true },
      ],
    });

    expect(storage?.combined).toBeNull();
    expect(storage?.disks).toHaveLength(2);
    expect(storage?.primary).toMatchObject({ freeBytes: 900 * GiB, totalBytes: 1000 * GiB });
  });

  it("still sums disks when none is a WSL drive", () => {
    const storage = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 20 * GiB, totalBytes: 100 * GiB },
        { mount: "/work", freeBytes: 30 * GiB, totalBytes: 100 * GiB },
      ],
    });

    expect(storage?.combined).toEqual({
      freeBytes: 50 * GiB,
      usedBytes: 150 * GiB,
      totalBytes: 200 * GiB,
      usedPercent: 75,
    });
    expect(storage?.primary).toEqual(storage?.combined);
  });
});

it("keeps explorer breadcrumbs on the host mount regardless of client platform", () => {
  expect(storageBreadcrumbs("/mnt/data", "/mnt/data/Studio/Builds")).toEqual([
    { name: "/mnt/data", path: "/mnt/data" },
    { name: "Studio", path: "/mnt/data/Studio" },
    { name: "Builds", path: "/mnt/data/Studio/Builds" },
  ]);
  expect(storageBreadcrumbs("D:\\", "D:\\Projects\\app").map((item) => item.path)).toEqual([
    "D:\\",
    "D:\\Projects",
    "D:\\Projects\\app",
  ]);
});

it("attaches to a running storage analysis without restarting or cancelling it on navigation", async () => {
  const registry = AtomRegistry.make();
  const unexpected = Effect.die("Attaching to storage should only read the analysis stream.");
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.effect(EnvironmentRegistry.EnvironmentRegistry, unexpected),
      Layer.effect(Persistence.EnvironmentCacheStore, unexpected),
      Layer.effect(EnvironmentServers.EnvironmentServers, unexpected),
      Layer.effect(VcsStatuses.VcsStatuses, unexpected),
    ),
  );
  const permission = Atom.make(true);
  const allowed = { permissionAtom: () => permission, requiredScopes: () => [] };
  const idle: HostStorageAnalysisState = { startedAt: null, report: null, error: null };
  const status = Atom.make(AsyncResult.success(idle));
  const requests: string[] = [];
  const server = {
    ...createServerEnvironmentAtoms(runtime, { initialConfigValueAtom: () => Atom.make(null) }),
    storageAnalysis: () => status,
    startStorageAnalysis: {
      ...allowed,
      label: "start",
      run: () =>
        Effect.sync(() => {
          requests.push("start");
          registry.set(status, AsyncResult.success({ ...idle, startedAt: 10 }));
          return 10;
        }),
    },
    cancelStorageAnalysis: {
      ...allowed,
      label: "cancel",
      run: () =>
        Effect.sync(() => {
          requests.push("cancel");
        }),
    },
  };
  const make = () =>
    createStorageManager(
      registry,
      EnvironmentId.make("test"),
      "/",
      server,
      createVcsEnvironmentAtoms(runtime),
    );
  const first = make();
  const detach = first.subscribe(() => {});
  expect(first.getSnapshot().loading).toBe(false);
  expect(requests).toEqual([]);
  await first.analyze([], [], mSource);
  detach();
  const next = make();
  const stop = next.subscribe(() => {});
  expect(next.getSnapshot()).toMatchObject({ running: true, startedAt: 10 });
  await next.analyze([], [], mSource);
  expect(requests).toEqual(["start"]);
  const folder = {
    mount: "/",
    path: "/",
    parent: null,
    entries: [],
    totalBytes: 1,
    partial: false,
  };
  registry.set(
    status,
    AsyncResult.success({
      ...idle,
      report: {
        startedAt: 10,
        completedAt: 30,
        folder,
        profiles: ["node"],
        disk: true,
        builds: null,
        dev: { entries: [], partial: false },
        worktrees: [],
        incomplete: false,
        appData: null,
      },
    }),
  );
  expect(next.getSnapshot()).toMatchObject({
    running: false,
    scanning: false,
    completedAt: 30,
    durationMs: 20,
    folder,
    dev: { result: { entries: [] } },
    builds: { disk: true },
    trees: { worktrees: [] },
  });
  const progress = { mount: "/mnt/builds", entries: 12456, bytes: 853662 };
  registry.set(status, AsyncResult.success({ ...idle, startedAt: 40, progress }));
  expect(next.getSnapshot()).toMatchObject({ running: true, progress, folder, completedAt: 30 });
  registry.set(status, AsyncResult.success({ ...idle, error: "Cannot read disk" }));
  expect(next.getSnapshot()).toMatchObject({
    running: false,
    progress: null,
    error: "Cannot read disk",
    folder: null,
  });
  stop();
  registry.dispose();
});
