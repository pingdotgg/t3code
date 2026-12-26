import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { makeUnconfirmedSideChatForks } from "./unconfirmedSideChatFork.ts";

it("keeps a new fork across a restart when the old fork's removal lands late", async () => {
  const stored = new Map<string, string>();
  const removal = Promise.withResolvers<void>();
  const removals: Array<Promise<void>> = [];
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => {
      const removed = removal.promise.then(() => void stored.delete(key));
      removals.push(removed);
      return removed;
    },
  };
  const parent = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("parent"),
  };
  const started = { targetThreadId: ThreadId.make("old"), commandId: CommandId.make("old-fork") };
  const fork = { targetThreadId: ThreadId.make("new"), commandId: CommandId.make("new-fork") };

  const forks = makeUnconfirmedSideChatForks(() => storage);
  forks.write(parent, started);
  forks.readReusable(parent, () => ({ latestRun: {}, latestUserMessageAt: null }));
  forks.write(parent, fork);
  removal.resolve();
  await Promise.all(removals);

  const afterRestart = makeUnconfirmedSideChatForks(() => storage);
  expect(afterRestart.readReusable(parent, () => null)).toEqual(fork);
});

it("keeps cleared forks cleared across a restart when the first removal fails", async () => {
  const stored = new Map<string, string>();
  const firstRemoval = Promise.withResolvers<void>();
  const removed = Promise.withResolvers<void>();
  let removals = 0;
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: async (key: string) => {
      removals += 1;
      if (removals === 1) await firstRemoval.promise;
      stored.delete(key);
      removed.resolve();
    },
  };
  const parent = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("parent"),
  };
  const first = { targetThreadId: ThreadId.make("first"), commandId: CommandId.make("first-fork") };
  const second = {
    targetThreadId: ThreadId.make("second"),
    commandId: CommandId.make("second-fork"),
  };

  const forks = makeUnconfirmedSideChatForks(() => storage);
  forks.write(parent, first);
  forks.clear(parent, first.commandId);
  forks.write(parent, second);
  forks.clear(parent, second.commandId);
  firstRemoval.reject(new Error("delete failed"));
  await removed.promise;

  const afterRestart = makeUnconfirmedSideChatForks(() => storage);
  expect(afterRestart.readReusable(parent, () => null)).toBeNull();
});

it("stores a new fork before it is sent while the old fork's removal is pending", async () => {
  const stored = new Map<string, string>();
  const removal = Promise.withResolvers<void>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => removal.promise.then(() => void stored.delete(key)),
  };
  const parent = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("parent"),
  };
  const started = { targetThreadId: ThreadId.make("old"), commandId: CommandId.make("old-fork") };
  const fork = { targetThreadId: ThreadId.make("new"), commandId: CommandId.make("new-fork") };
  const readShell = (threadId: ThreadId) =>
    threadId === started.targetThreadId ? { latestRun: {}, latestUserMessageAt: null } : null;

  const forks = makeUnconfirmedSideChatForks(() => storage);
  forks.write(parent, started);
  forks.readReusable(parent, readShell);
  const written = forks.write(parent, fork);
  removal.resolve();
  await written;

  const afterRestart = makeUnconfirmedSideChatForks(() => storage);
  expect(afterRestart.readReusable(parent, readShell)).toEqual(fork);
});
