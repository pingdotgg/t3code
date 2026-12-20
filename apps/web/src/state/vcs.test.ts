import type { VcsStatusResult } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { chatGitStatusAtom } from "./vcs";

const { revalidationConfigs } = vi.hoisted(() => ({
  revalidationConfigs: [] as Array<Record<string, unknown>>,
}));

vi.mock("../hooks/useSettings", () => ({ getClientSettings: () => ({ uiLanguage: "en" }) }));
vi.mock("../connection/catalog", () => ({
  environmentCatalog: { stateAtom: () => Atom.make(AsyncResult.initial()) },
}));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("@t3tools/client-runtime/state/vcs", () => ({
  createVcsActionManager: () => ({}),
  createVcsEnvironmentAtoms: () => ({}),
  createVcsStatusRevalidationAtomFamily: (options: Record<string, unknown>) => {
    revalidationConfigs.push(options);
    return () => null;
  },
}));

const status = (changes: Partial<VcsStatusResult> = {}) =>
  AsyncResult.success({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: { files: [], insertions: 1, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...changes,
  } satisfies VcsStatusResult);

describe("vcs revalidation", () => {
  it("coalesces and caps branch refreshes while gating both wake revalidations on connection state", () => {
    const branch = revalidationConfigs.find((config) => "wakeCooldownMs" in config);
    expect(branch).toMatchObject({
      wakeDebounceMs: 250,
      wakeCooldownMs: 15_000,
      wakeMaxConcurrency: 3,
      refreshOnConnect: false,
    });
    expect(typeof branch?.connected).toBe("function");
    const statusConfig = revalidationConfigs.find((config) => !("wakeCooldownMs" in config));
    expect(statusConfig).toMatchObject({
      wakeDebounceMs: 250,
      refreshOnConnect: false,
    });
    expect(typeof statusConfig?.connected).toBe("function");
    expect(statusConfig).not.toHaveProperty("wakeMaxConcurrency");
  });
});

describe("chatGitStatusAtom", () => {
  it("notifies only when a field the chat view reads changes", () => {
    const registry = AtomRegistry.make();
    const source = Atom.make<AsyncResult.AsyncResult<VcsStatusResult, never>>(status());
    const selected = chatGitStatusAtom(source as never);
    const notified: unknown[] = [];
    const unsubscribe = registry.subscribe(selected, (value) => notified.push(value));
    registry.get(selected);
    notified.length = 0;

    registry.set(
      source,
      status({ workingTree: { files: [], insertions: 2, deletions: 0 }, aheadCount: 1 }),
    );
    expect(notified).toEqual([]);

    registry.set(source, status({ refName: "feature" }));
    expect(notified).toHaveLength(1);

    registry.set(source, status({ refName: "feature", hasWorkingTreeChanges: false }));
    expect(notified).toHaveLength(2);

    const pr = () => ({
      number: 42,
      title: "Feature PR",
      url: "https://github.com/pingdotgg/t3code/pull/42",
      baseRef: "main",
      headRef: "feature",
      state: "open" as const,
    });
    const linked = { refName: "feature", hasWorkingTreeChanges: false };
    registry.set(source, status({ ...linked, pr: pr() }));
    expect(notified).toHaveLength(3);

    // A new object with the same data, as each remote status refresh sends.
    registry.set(source, status({ ...linked, pr: pr() }));
    expect(notified).toHaveLength(3);
    unsubscribe();
  });
});
