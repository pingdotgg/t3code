import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, type TerminalSummary } from "@t3tools/contracts";
import {
  applyTerminalMetadataStreamEvent,
  selectRunningSubprocessTerminalIds,
} from "@t3tools/client-runtime/state/terminal";
import { AsyncResult, AtomRegistry } from "effect/reactivity";

import { attachedTerminalSessionAtom, selectKnownTerminalSessions } from "./terminalSessions";

const attachCalls = vi.hoisted(() => [] as unknown[]);
const metadataAtom = await vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return Atom.make<AsyncResult.AsyncResult<ReadonlyArray<TerminalSummary>>>(
    AsyncResult.initial(true),
  );
});
vi.mock("./terminal", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    terminalEnvironment: {
      attach: (request: unknown) => {
        attachCalls.push(request);
        return Atom.make(AsyncResult.initial(true));
      },
      metadata: () => metadataAtom,
    },
  };
});
vi.mock("./session", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const granted = Atom.make(AsyncResult.success({}));
  return {
    environmentSession: { sessionStateAtom: () => granted },
    sessionHasScope: () => true,
    useEnvironmentScope: () => true,
  };
});

const environmentA = EnvironmentId.make("environment-a");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

function summary(
  threadId: string,
  terminalId: string,
  changes: Partial<TerminalSummary> = {},
): TerminalSummary {
  return {
    threadId,
    terminalId,
    cwd: "/repo",
    worktreePath: null,
    status: "running",
    pid: 123,
    exitCode: null,
    exitSignal: null,
    hasRunningSubprocess: true,
    label: "Terminal",
    updatedAt: "2026-09-04T00:00:00.000Z",
    ...changes,
  };
}

describe("selectKnownTerminalSessions", () => {
  it("changes only the affected group and preserves earlier snapshots", () => {
    const first = summary(threadA, "terminal-1");
    const second = summary(threadA, "terminal-2");
    const other = summary(threadB, "terminal-1");
    const metadata = [first, second, other];
    const beforeA = selectKnownTerminalSessions(metadata, environmentA, threadA);
    const beforeB = selectKnownTerminalSessions(metadata, environmentA, threadB);
    Object.freeze(beforeA);
    Object.freeze(beforeB);
    const exited = {
      ...second,
      status: "exited" as const,
      pid: null,
      exitCode: 0,
      hasRunningSubprocess: false,
      label: "Finished",
      updatedAt: "2026-09-04T00:00:01.000Z",
    };
    const next = [first, other, exited];
    const afterA = selectKnownTerminalSessions(next, environmentA, threadA);
    expect(selectKnownTerminalSessions(next, environmentA, threadB)).toBe(beforeB);
    expect(afterA).not.toBe(beforeA);
    expect(afterA[0]).toBe(beforeA[0]);
    expect(afterA[1]?.state).toMatchObject({
      status: "exited",
      hasRunningSubprocess: false,
      summary: { label: "Finished", pid: null, exitCode: 0 },
    });
    expect(selectRunningSubprocessTerminalIds(afterA)).toEqual(["terminal-1"]);
    expect(beforeA[1]?.state).toMatchObject({
      status: "running",
      hasRunningSubprocess: true,
      summary: { label: "Terminal", pid: 123 },
    });
    expect(selectKnownTerminalSessions(metadata, environmentA, threadA)).toBe(beforeA);

    const renamed = [first, exited, { ...other, label: "Renamed" }];
    expect(selectKnownTerminalSessions(renamed, environmentA, threadA)).toBe(afterA);
    expect(
      selectKnownTerminalSessions(renamed, environmentA, threadB)[0]?.state.summary?.label,
    ).toBe("Renamed");
    expect(selectKnownTerminalSessions([other], environmentA, threadA)).toEqual([]);
    expect(selectKnownTerminalSessions([other], environmentA, threadB)).toBe(beforeB);
  });
});

describe("attachedTerminalSessionAtom", () => {
  it("isolates metadata updates to the affected terminal across persistent terminals", () => {
    const registry = AtomRegistry.make();
    try {
      const threads = [
        ThreadId.make("thread-1"),
        ThreadId.make("thread-2"),
        ThreadId.make("thread-3"),
        ThreadId.make("thread-4"),
      ];
      const terminals = threads.flatMap((threadId) => [
        summary(threadId, "terminal-1", { hasRunningSubprocess: false }),
        summary(threadId, "terminal-2", { hasRunningSubprocess: false }),
      ]);
      let metadata: ReadonlyArray<TerminalSummary> = terminals;
      registry.set(metadataAtom, AsyncResult.success(metadata));

      const notifications = new Map<string, number>();
      const unsubscribes = terminals.map((terminal) => {
        const key = `${terminal.threadId}:${terminal.terminalId}`;
        notifications.set(key, 0);
        const atom = attachedTerminalSessionAtom(environmentA, {
          threadId: ThreadId.make(terminal.threadId),
          terminalId: terminal.terminalId,
          cwd: "/repo",
          cols: 80,
          rows: 24,
        });
        registry.get(atom);
        return registry.subscribe(atom, () => {
          notifications.set(key, (notifications.get(key) ?? 0) + 1);
        });
      });

      const target = terminals[0]!;
      const targetKey = `${target.threadId}:${target.terminalId}`;
      for (let step = 1; step <= 40; step += 1) {
        metadata = applyTerminalMetadataStreamEvent(metadata, {
          type: "upsert",
          terminal: {
            ...target,
            hasRunningSubprocess: step % 2 === 1,
            updatedAt: `2026-09-04T00:00:${String(step).padStart(2, "0")}.000Z`,
          },
        });
        registry.set(metadataAtom, AsyncResult.success(metadata));
      }

      const targetNotifications = notifications.get(targetKey) ?? 0;
      const spuriousNotifications = Array.from(notifications.entries())
        .filter(([key]) => key !== targetKey)
        .reduce((total, [, count]) => total + count, 0);
      const totalNotifications = targetNotifications + spuriousNotifications;

      expect(targetNotifications).toBe(40);
      expect(spuriousNotifications).toBe(0);
      expect(totalNotifications).toBe(40);
      expect(
        registry.get(
          attachedTerminalSessionAtom(environmentA, {
            threadId: ThreadId.make(target.threadId),
            terminalId: target.terminalId,
            cwd: "/repo",
            cols: 80,
            rows: 24,
          }),
        ).hasRunningSubprocess,
      ).toBe(false);

      for (const unsubscribe of unsubscribes) unsubscribe();
    } finally {
      registry.dispose();
    }
  });
});
