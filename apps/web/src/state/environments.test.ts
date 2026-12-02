import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const registry = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    connected: [] as string[],
    listeners,
    setConnected(ids: string[]) {
      this.connected = ids;
      for (const listener of listeners) listener();
    },
  };
});

vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: () => registry.connected,
    subscribe: (_atom: unknown, listener: () => void) => {
      registry.listeners.add(listener);
      return () => registry.listeners.delete(listener);
    },
  },
}));

import { retryOnceReconnected } from "./environments";

describe("retryOnceReconnected", () => {
  const environmentId = EnvironmentId.make("environment-a");

  it("fails with the error while the environment is connected", async () => {
    registry.connected = [environmentId];
    const failure = new Error("file changed");
    const read = vi.fn(async () => "contents");

    await expect(retryOnceReconnected(environmentId, failure, read)).rejects.toBe(failure);
    expect(read).not.toHaveBeenCalled();
  });

  it("reads again once a dropped connection returns", async () => {
    registry.connected = [];
    const read = vi.fn(async () => "contents");

    const result = retryOnceReconnected(environmentId, new Error("interrupted"), read);
    registry.setConnected([EnvironmentId.make("environment-b")]);
    expect(read).not.toHaveBeenCalled();
    registry.setConnected([environmentId]);

    await expect(result).resolves.toBe("contents");
    expect(read).toHaveBeenCalledTimes(1);
    expect(registry.listeners.size).toBe(0);
  });
});
