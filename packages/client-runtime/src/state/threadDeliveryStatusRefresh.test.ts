import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { createThreadDeliveryStatusRefresh } from "./threadDeliveryStatusRefresh.ts";

const ref = {
  environmentId: EnvironmentId.make("env-delivery-status"),
  threadId: ThreadId.make("thread-delivery-status"),
};

function setup(initial: { readonly supported?: boolean; readonly activeRunId?: string } = {}) {
  const shellAtom = Atom.make({
    runtime: { activeRunId: initial.activeRunId ?? null },
    updatedAt: 0,
  });
  const configAtom = Atom.make({
    environment: { capabilities: { threadDeliveryStatusRefresh: initial.supported ?? true } },
  });
  const permissionAtom = Atom.make(true);
  const requests: Array<Deferred.Deferred<void, string>> = [];
  const refresh = createThreadDeliveryStatusRefresh({
    refresh: {
      label: "test-refresh",
      run: () =>
        Effect.suspend(() => {
          const request = Deferred.makeUnsafe<void, string>();
          requests.push(request);
          return Deferred.await(request);
        }),
      permissionAtom: () => permissionAtom,
    },
    serverConfigAtom: () => configAtom,
    threadShellAtom: () => shellAtom,
  });
  // The registry drops an unmounted atom in a scheduled task; `close` runs it at once.
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  return {
    requests,
    open: () => {
      const unmount = registry.mount(refresh.openAtom(ref));
      return () => {
        unmount();
        for (const task of tasks.splice(0)) task();
      };
    },
    refreshing: () => registry.get(refresh.refreshingAtom(ref)),
    /** Resolves when the refreshing mark next clears. */
    cleared: () =>
      new Promise<void>((resolve) => {
        const stop = registry.subscribe(refresh.refreshingAtom(ref), (value) => {
          if (value) return;
          stop();
          resolve();
        });
      }),
    tickShell: () => {
      registry.set(shellAtom, { ...registry.get(shellAtom), updatedAt: 1 });
      for (const task of tasks.splice(0)) task();
    },
  };
}

it("asks once per open, and clears the mark when the request fails too", async () => {
  const t = setup();
  const close = t.open();
  expect(t.requests).toHaveLength(1);
  expect(t.refreshing()).toBe(true);

  // The shell changes many times while a thread is open; none of them is another open.
  t.tickShell();
  expect(t.requests).toHaveLength(1);

  const cleared = t.cleared();
  Deferred.doneUnsafe(t.requests[0]!, Effect.fail("disconnected"));
  await cleared;
  expect(t.refreshing()).toBe(false);

  close();
  t.open();
  expect(t.requests).toHaveLength(2);
  expect(t.refreshing()).toBe(true);
});

it.each([
  { name: "a server without the refresh", initial: { supported: false } },
  { name: "a thread with a running turn", initial: { activeRunId: "run-1" } },
])("does not ask $name", ({ initial }) => {
  const t = setup(initial);
  t.open();
  expect(t.requests).toHaveLength(0);
  expect(t.refreshing()).toBe(false);
});
