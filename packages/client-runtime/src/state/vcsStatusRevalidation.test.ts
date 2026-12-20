import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { createVcsStatusRevalidationAtomFamily } from "./vcsStatusRevalidation.ts";

const environmentId = EnvironmentId.make("environment-1");

function setup(options: { readonly connected?: boolean; readonly wake?: boolean }) {
  const connectedAtom = Atom.make(options.connected ?? false);
  const wakes = new Set<() => void>();
  const run = vi.fn(() => Effect.succeed(null));
  const family = createVcsStatusRevalidationAtomFamily({
    refreshStatus: { label: "refresh-status", run },
    ...(options.connected === undefined ? {} : { connected: () => connectedAtom }),
    ...(options.wake
      ? {
          subscribeWake: (wake: () => void) => {
            wakes.add(wake);
            return () => wakes.delete(wake);
          },
          wakeDebounceMs: 250,
        }
      : {}),
  });
  const registry = AtomRegistry.make();
  const wake = () => {
    for (const listener of wakes) listener();
  };
  return { registry, family, connectedAtom, run, wakes, wake };
}

describe("createVcsStatusRevalidationAtomFamily", () => {
  it("refreshes once per connection, shared by every subscriber, and again on reconnect", () => {
    const { registry, family, connectedAtom, run } = setup({ connected: true });
    const target = { environmentId, cwd: "/repo" };
    const first = registry.mount(family(target));
    const second = registry.mount(family({ environmentId, cwd: "/repo" }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.anything(), { environmentId, input: { cwd: "/repo" } });

    registry.set(connectedAtom, false);
    expect(run).toHaveBeenCalledTimes(1);
    registry.set(connectedAtom, true);
    expect(run).toHaveBeenCalledTimes(2);

    registry.mount(family({ environmentId, cwd: "/other" }))();
    expect(run).toHaveBeenCalledTimes(3);
    first();
    second();
  });

  it("debounces wake signals and stops listening with the last subscriber", () => {
    vi.useFakeTimers();
    try {
      const { registry, family, run, wakes, wake } = setup({ wake: true });
      const unmount = registry.mount(family({ environmentId, cwd: "/repo" }));
      expect(run).not.toHaveBeenCalled();

      wake();
      vi.advanceTimersByTime(100);
      wake();
      vi.advanceTimersByTime(249);
      expect(run).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(run).toHaveBeenCalledTimes(1);

      wake();
      unmount();
      vi.runAllTimers();
      expect(run).toHaveBeenCalledTimes(1);
      expect(wakes.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("shares one wake listener across checkouts and refreshes a checkout once", () => {
    vi.useFakeTimers();
    try {
      const wakes = new Set<() => void>();
      let subscriptions = 0;
      const run = vi.fn(() => Effect.succeed(null));
      const family = createVcsStatusRevalidationAtomFamily({
        refreshStatus: { label: "refresh-status", run },
        subscribeWake: (wake: () => void) => {
          subscriptions++;
          wakes.add(wake);
          return () => wakes.delete(wake);
        },
        wakeDebounceMs: 0,
      });
      const registry = AtomRegistry.make();
      const a = registry.mount(family({ environmentId, cwd: "/a" }));
      const aAgain = registry.mount(family({ environmentId, cwd: "/a" }));
      const b = registry.mount(family({ environmentId, cwd: "/b" }));

      expect(subscriptions).toBe(1);
      expect(wakes.size).toBe(1);
      expect(run).not.toHaveBeenCalled();

      for (const listener of wakes) listener();
      vi.runAllTimers();
      // /a and /b each refresh once; the duplicate /a mount does not double it.
      expect(run).toHaveBeenCalledTimes(2);
      expect(
        (run.mock.calls as Array<ReadonlyArray<unknown>>)
          .map((call) => (call[1] as { input: { cwd: string } }).input.cwd)
          .sort(),
      ).toEqual(["/a", "/b"]);

      a();
      aAgain();
      expect(run).toHaveBeenCalledTimes(2);
      b();
      vi.runAllTimers();
      expect(wakes.size).toBe(0);
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies the wake cooldown while letting reconnects refresh immediately", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const connectedAtom = Atom.make(true);
      const wakes = new Set<() => void>();
      const run = vi.fn(() => Effect.succeed(null));
      const family = createVcsStatusRevalidationAtomFamily({
        refreshStatus: { label: "refresh-status", run },
        connected: () => connectedAtom,
        subscribeWake: (wake: () => void) => {
          wakes.add(wake);
          return () => wakes.delete(wake);
        },
        wakeDebounceMs: 0,
        wakeCooldownMs: 1_000,
      });
      const registry = AtomRegistry.make();
      const wake = () => {
        for (const listener of wakes) listener();
      };
      const unmount = registry.mount(family({ environmentId, cwd: "/repo" }));
      await vi.runAllTimersAsync();
      expect(run).toHaveBeenCalledTimes(1);

      // Inside the cooldown after the initial connect refresh, wake is skipped.
      wake();
      await vi.runAllTimersAsync();
      expect(run).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      wake();
      await vi.runAllTimersAsync();
      expect(run).toHaveBeenCalledTimes(2);

      // Inside the cooldown after a wake refresh, another wake is skipped.
      wake();
      await vi.runAllTimersAsync();
      expect(run).toHaveBeenCalledTimes(2);

      // A reconnect bypasses the cooldown.
      registry.set(connectedAtom, false);
      registry.set(connectedAtom, true);
      await vi.runAllTimersAsync();
      expect(run).toHaveBeenCalledTimes(3);

      unmount();
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips wake refreshes while disconnected and supports wake-only gating via refreshOnConnect: false", async () => {
    vi.useFakeTimers();
    try {
      const connectedAtom = Atom.make(false);
      const wakes = new Set<() => void>();
      const run = vi.fn(() => Effect.succeed(null));
      const family = createVcsStatusRevalidationAtomFamily({
        refreshStatus: { label: "refresh-status", run },
        connected: () => connectedAtom,
        refreshOnConnect: false,
        subscribeWake: (wake: () => void) => {
          wakes.add(wake);
          return () => wakes.delete(wake);
        },
        wakeDebounceMs: 0,
      });
      const registry = AtomRegistry.make();
      const wake = () => {
        for (const listener of wakes) listener();
      };
      const unmount = registry.mount(family({ environmentId, cwd: "/repo" }));

      // Disconnected wake is short-circuited before calling refreshStatus.
      wake();
      await vi.runAllTimersAsync();
      expect(run).not.toHaveBeenCalled();

      // Transitioning to connected does not force an immediate refresh when refreshOnConnect is false.
      registry.set(connectedAtom, true);
      await vi.runAllTimersAsync();
      expect(run).not.toHaveBeenCalled();

      // Once connected, wake refreshes run normally.
      wake();
      await vi.runAllTimersAsync();
      expect(run).toHaveBeenCalledTimes(1);

      // Dropping back to disconnected suppresses subsequent wakes again.
      registry.set(connectedAtom, false);
      wake();
      await vi.runAllTimersAsync();
      expect(run).toHaveBeenCalledTimes(1);

      unmount();
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps concurrent wake refreshes and skips checkouts unmounted while queued", async () => {
    vi.useFakeTimers();
    try {
      const wakes = new Set<() => void>();
      const resolvers: Array<() => void> = [];
      let active = 0;
      let peak = 0;
      const run = vi.fn(() =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              active++;
              peak = Math.max(peak, active);
              resolvers.push(() => {
                active--;
                resolve();
              });
            }),
        ),
      );
      const family = createVcsStatusRevalidationAtomFamily({
        refreshStatus: { label: "refresh-status", run },
        subscribeWake: (wake: () => void) => {
          wakes.add(wake);
          return () => wakes.delete(wake);
        },
        wakeDebounceMs: 0,
        wakeMaxConcurrency: 2,
      });
      const registry = AtomRegistry.make();
      const cwds = ["/a", "/b", "/c", "/d", "/e"] as const;
      const unmounts = cwds.map((cwd) => registry.mount(family({ environmentId, cwd })));
      const flush = async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      };

      for (const listener of wakes) listener();
      vi.runAllTimers();
      expect(run).toHaveBeenCalledTimes(2);
      expect(peak).toBe(2);

      // Finish /a: the next queued checkout (/c) starts, still capped at 2.
      resolvers[0]!();
      await flush();
      expect(run).toHaveBeenCalledTimes(3);
      expect(peak).toBe(2);

      // Unmount the still-queued /d and /e before their turn.
      unmounts[3]!();
      unmounts[4]!();
      vi.runAllTimers();
      await flush();
      resolvers[1]!();
      await flush();
      expect(run).toHaveBeenCalledTimes(3);
      const refreshed = (run.mock.calls as Array<ReadonlyArray<unknown>>).map(
        (call) => (call[1] as { input: { cwd: string } }).input.cwd,
      );
      expect(refreshed).not.toContain("/d");
      expect(refreshed).not.toContain("/e");

      resolvers[2]!();
      await flush();
      for (const unmount of unmounts) unmount();
      expect(peak).toBeLessThanOrEqual(2);
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares wake concurrency across overlapping wake rounds without re-refreshing a checkout", async () => {
    vi.useFakeTimers();
    try {
      const wakes = new Set<() => void>();
      const resolvers: Array<() => void> = [];
      let active = 0;
      let peak = 0;
      const run = vi.fn(() =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              active++;
              peak = Math.max(peak, active);
              resolvers.push(() => {
                active--;
                resolve();
              });
            }),
        ),
      );
      const family = createVcsStatusRevalidationAtomFamily({
        refreshStatus: { label: "refresh-status", run },
        subscribeWake: (wake: () => void) => {
          wakes.add(wake);
          return () => wakes.delete(wake);
        },
        wakeDebounceMs: 0,
        wakeMaxConcurrency: 2,
      });
      const registry = AtomRegistry.make();
      const cwds = ["/a", "/b", "/c", "/d", "/e"] as const;
      const unmounts = cwds.map((cwd) => registry.mount(family({ environmentId, cwd })));
      const flush = async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      };

      for (const listener of wakes) listener();
      vi.runAllTimers();
      expect(run).toHaveBeenCalledTimes(2);
      expect(peak).toBe(2);

      // The first two are still in flight; a second wake must top up the same pool, not
      // start a parallel one.
      for (const listener of wakes) listener();
      vi.runAllTimers();
      expect(run).toHaveBeenCalledTimes(2);
      expect(peak).toBe(2);

      for (let step = 0; step < cwds.length; step++) {
        resolvers.shift()!();
        await flush();
      }
      expect(run).toHaveBeenCalledTimes(cwds.length);
      const refreshed = (run.mock.calls as Array<ReadonlyArray<unknown>>).map(
        (call) => (call[1] as { input: { cwd: string } }).input.cwd,
      );
      expect(refreshed.toSorted()).toEqual([...cwds].toSorted());
      expect(peak).toBeLessThanOrEqual(2);

      for (const unmount of unmounts) unmount();
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not re-enter a checkout that is already refreshing when another wake arrives", async () => {
    vi.useFakeTimers();
    try {
      const wakes = new Set<() => void>();
      const resolvers: Array<() => void> = [];
      const run = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolvers.push(resolve);
          }),
      );
      const refreshRun = vi.fn(() => Effect.promise(() => run()));
      const family = createVcsStatusRevalidationAtomFamily({
        refreshStatus: { label: "refresh-status", run: refreshRun },
        subscribeWake: (wake: () => void) => {
          wakes.add(wake);
          return () => wakes.delete(wake);
        },
        wakeDebounceMs: 0,
      });
      const registry = AtomRegistry.make();
      const unmount = registry.mount(family({ environmentId, cwd: "/repo" }));
      const flush = async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      };

      for (const listener of wakes) listener();
      vi.runAllTimers();
      expect(refreshRun).toHaveBeenCalledTimes(1);

      // The refresh is still in flight, so a second wake must not start another.
      for (const listener of wakes) listener();
      vi.runAllTimers();
      expect(refreshRun).toHaveBeenCalledTimes(1);

      resolvers[0]!();
      await flush();
      for (const listener of wakes) listener();
      vi.runAllTimers();
      expect(refreshRun).toHaveBeenCalledTimes(2);

      unmount();
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards custom refresh inputs built by makeInput", () => {
    const connectedAtom = Atom.make(true);
    const run = vi.fn(() => Effect.succeed(null));
    const family = createVcsStatusRevalidationAtomFamily({
      refreshStatus: { label: "refresh-status", run },
      connected: () => connectedAtom,
      makeInput: (cwd) => ({ cwd, omitResult: true as const }),
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(family({ environmentId, cwd: "/repo" }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: { cwd: "/repo", omitResult: true },
    });
    unmount();
    registry.dispose();
  });
});
