import type { ProjectReadFileResult } from "@t3tools/contracts";
import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const registryTasks = vi.hoisted(() => new Set<() => void>());

vi.mock("~/rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return {
    appAtomRegistry: AtomRegistry.make({
      scheduleTask: (task) => {
        registryTasks.add(task);
        return () => {
          registryTasks.delete(task);
        };
      },
    }),
  };
});
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getOptimisticProjectFileQueryData,
  resolveProjectFileQueryData,
  setProjectFileQueryData,
} from "./projectFilesQueryState";

const environmentId = EnvironmentId.make("environment-project-files-query-test");

function drainRegistryTasks(): void {
  while (registryTasks.size > 0) {
    const tasks = [...registryTasks];
    registryTasks.clear();
    for (const task of tasks) task();
  }
}

describe("project files queries", () => {
  afterEach(() => {
    clearProjectFileQueryData(environmentId, "/repo", "convex.json");
    drainRegistryTasks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps the latest optimistic draft when an older write finishes", () => {
    vi.stubGlobal("window", new EventTarget());
    const canUnload = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    const initial = {
      relativePath: "convex.json",
      contents: '{"nodeVersion":"20"}',
      byteLength: 20,
      truncated: false,
    } satisfies ProjectReadFileResult;
    const target = [environmentId, "/repo", "convex.json"] as const;
    const first = '{"nodeVersion":"220"}';
    const latest = '{"nodeVersion":"22"}';
    setProjectFileQueryData(...target, first, "original");
    setProjectFileQueryData(...target, latest, "refetched");

    expect(getOptimisticProjectFileQueryData(...target)).toMatchObject({
      contents: latest,
      revision: "original",
    });
    expect(confirmProjectFileQueryData(...target, first, "first")).toBe(false);
    expect(canUnload()).toBe(false);
    expect(resolveProjectFileQueryData(...target, initial)).toEqual({
      ...initial,
      contents: latest,
      revision: "first",
    });

    expect(confirmProjectFileQueryData(...target, latest, "last")).toBe(true);
    expect(canUnload()).toBe(true);
    drainRegistryTasks();
    // With no preview open, the saved overlay stays after its unsaved mount is released.
    expect(getOptimisticProjectFileQueryData(...target)?.contents).toBe(latest);
  });
});
