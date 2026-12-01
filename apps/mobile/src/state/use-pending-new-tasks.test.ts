import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const atoms = vi.hoisted(() => ({}) as { environments: Atom.Writable<ReadonlyArray<unknown>> });

vi.mock("@effect/atom-react", () => ({ useAtomValue: vi.fn() }));
vi.mock("gt-react-native", () => ({ msg: (value: string) => value, useMessages: vi.fn() }));
vi.mock("./pending-new-tasks-model", () => ({}));
vi.mock("./pending-thread-creation", () => ({}));
vi.mock("./thread-outbox-model", () => ({}));
vi.mock("./threads", () => ({ environmentThreadShells: {} }));
vi.mock("./use-composer-drafts", () => ({}));
vi.mock("./use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    retryingQueuedMessageIdsAtom: Atom.make({}),
    threadOutboxShellStatusesAtom: Atom.make(() => new Map()),
  };
});
vi.mock("./session", async () => {
  const { Atom } = await import("effect/reactivity");
  const session = Atom.make(null);
  return {
    environmentSession: { sessionStateAtom: () => session },
    sessionHasScope: () => true,
  };
});
vi.mock("./workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  atoms.environments = Atom.make<ReadonlyArray<unknown>>([]);
  return { workspaceConnections: { environmentsAtom: atoms.environments } };
});

import { threadOutboxSendGateAtom } from "./use-pending-new-tasks";

const environmentId = EnvironmentId.make("environment-1");

describe("threadOutboxSendGateAtom", () => {
  it("keeps its value while a reconnect leaves the connected set unchanged", () => {
    const registry = AtomRegistry.make();
    const connected = { environmentId, connectionState: "connected" };
    registry.set(atoms.environments, [connected]);
    const listener = vi.fn();
    const unsubscribe = registry.subscribe(threadOutboxSendGateAtom, listener);
    try {
      const before = registry.get(threadOutboxSendGateAtom);

      registry.set(atoms.environments, [{ ...connected, connectionState: "connecting" }]);
      const disconnected = registry.get(threadOutboxSendGateAtom);
      expect(disconnected.connectedEnvironmentIds.has(environmentId)).toBe(false);

      listener.mockClear();
      registry.set(atoms.environments, [{ ...connected, label: "Renamed" }]);
      registry.set(atoms.environments, [{ ...connected, label: "Renamed again" }]);
      const reconnected = registry.get(threadOutboxSendGateAtom);

      expect(reconnected.connectedEnvironmentIds).toEqual(before.connectedEnvironmentIds);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      registry.dispose();
    }
  });
});
