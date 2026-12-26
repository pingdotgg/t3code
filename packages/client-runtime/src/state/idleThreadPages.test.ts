import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { startIdleThreadPageSaver, threadsThatWentIdle } from "./idleThreadPages.ts";
import type { EnvironmentThreadShell } from "./models.ts";

const environmentId = EnvironmentId.make("environment-1");
const now = "2026-06-01T01:00:00.000Z";

function thread(
  id: string,
  state: "working" | "idle",
  options: {
    readonly run?: string;
    readonly status?: "running" | "waiting";
    readonly hasPendingApprovals?: boolean;
    readonly settled?: boolean;
    readonly snoozedUntil?: string;
    readonly completedAt?: string;
  } = {},
) {
  const working = state === "working";
  const runId = RunId.make(options.run ?? "run-1");
  return {
    id: ThreadId.make(id),
    environmentId,
    hasActionableProposedPlan: false,
    hasPendingApprovals: options.hasPendingApprovals ?? false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    settledOverride: options.settled ? ("settled" as const) : null,
    snoozedUntil: options.snoozedUntil ?? null,
    latestRun: {
      runId,
      status: options.status ?? (working ? ("running" as const) : ("completed" as const)),
      requestedAt: null,
      startedAt: null,
      completedAt: working ? null : (options.completedAt ?? "2026-06-01T00:30:00.000Z"),
      assistantMessageId: null,
    },
    runtime: {
      status: working ? ("running" as const) : ("completed" as const),
      activeRunId: working ? runId : null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: "2026-06-01T00:00:00.000Z",
    },
  };
}

const ids = (result: ReturnType<typeof threadsThatWentIdle>) =>
  result.idle.map((ref) => ref.threadId);

describe("threadsThatWentIdle", () => {
  it("returns a thread that stopped working or appeared since its environment was first listed", () => {
    const first = threadsThatWentIdle(
      new Map(),
      [thread("a", "working"), thread("b", "idle")],
      now,
    );
    expect(ids(first)).toEqual([]);

    const second = threadsThatWentIdle(
      first.seen,
      [thread("a", "idle"), thread("b", "idle"), thread("new", "idle")],
      now,
    );
    expect(ids(second)).toEqual(["a", "new"]);

    expect(ids(threadsThatWentIdle(second.seen, [thread("a", "idle")], now))).toEqual([]);
  });

  it("returns a thread that finished while it was off the list, and only then", () => {
    const rows = [thread("a", "working"), thread("b", "idle")];
    const first = threadsThatWentIdle(new Map(), rows, now);
    const away = threadsThatWentIdle(first.seen, [], now);
    const back = [thread("a", "idle"), thread("b", "idle")];
    expect(ids(threadsThatWentIdle(away.seen, back, now))).toEqual(["a"]);
  });

  it("waits for the run to finish while a guest request is pending", () => {
    const first = threadsThatWentIdle(new Map(), [thread("a", "working")], now);
    const waiting = threadsThatWentIdle(
      first.seen,
      [{ ...thread("a", "working"), pendingGuestMessageCount: 1 }],
      now,
    );
    expect(ids(waiting)).toEqual([]);
    expect(ids(threadsThatWentIdle(waiting.seen, [thread("a", "idle")], now))).toEqual(["a"]);
  });

  it("returns an idle thread whose run changed between updates", () => {
    const first = threadsThatWentIdle(new Map(), [thread("a", "idle", { run: "run-1" })], now);
    expect(
      ids(threadsThatWentIdle(first.seen, [thread("a", "idle", { run: "run-2" })], now)),
    ).toEqual(["a"]);
  });

  it("skips settled and snoozed threads", () => {
    const first = threadsThatWentIdle(
      new Map(),
      [thread("settled", "working"), thread("snoozed", "working"), thread("listed", "working")],
      now,
    );
    const second = threadsThatWentIdle(
      first.seen,
      [
        thread("settled", "idle", { settled: true }),
        thread("snoozed", "idle", { snoozedUntil: "2026-06-02T00:00:00.000Z" }),
        thread("listed", "idle"),
      ],
      now,
    );
    expect(ids(second)).toEqual(["listed"]);
  });

  it("returns a paused thread once its run finishes between updates", () => {
    const paused = threadsThatWentIdle(
      new Map(),
      [thread("a", "working", { hasPendingApprovals: true })],
      now,
    );
    const stillPaused = threadsThatWentIdle(
      paused.seen,
      [thread("a", "working", { hasPendingApprovals: true, status: "waiting" })],
      now,
    );
    expect(ids(stillPaused)).toEqual([]);
    expect(ids(threadsThatWentIdle(stillPaused.seen, [thread("a", "idle")], now))).toEqual(["a"]);
  });
});

describe("startIdleThreadPageSaver", () => {
  it("saves one page at a time, newest finish first, and gives up past the newest 24", async () => {
    const all = (status: "working" | "idle") =>
      Array.from({ length: 30 }, (_, index) =>
        thread(`t${index}`, status, { completedAt: `2026-06-01T00:${10 + index}:00.000Z` }),
      ) as unknown as ReadonlyArray<EnvironmentThreadShell>;
    const [running, finished] = [all("working"), all("idle")];
    // Rows that did not change keep their object, as in the app.
    const rows = (working: (index: number) => boolean) =>
      finished.map((row, index) => (working(index) ? running[index]! : row));
    const registry = AtomRegistry.make();
    const threadsAtom = Atom.make(rows(() => true));
    const saved: string[] = [];
    let finishSave = () => {};
    startIdleThreadPageSaver({
      registry,
      threadsAtom,
      save: ({ threadId }) => {
        saved.push(threadId);
        return new Promise<void>((resolve) => {
          finishSave = resolve;
        });
      },
    });

    registry.set(
      threadsAtom,
      rows((index) => index === 29),
    );
    expect(saved).toEqual(["t28"]);
    // A later finish goes first, and a thread that started again leaves the queue.
    registry.set(
      threadsAtom,
      rows((index) => index === 27),
    );
    for (let count = 0; count < 30; count++) {
      finishSave();
      await Promise.resolve();
      await Promise.resolve();
    }
    const expected = [28, 29, ...Array.from({ length: 22 }, (_, index) => 26 - index)];
    expect(saved).toEqual(expected.map((index) => `t${index}`));
  });

  it("saves each finished thread once while rows keep their object, move and leave the list", async () => {
    const row = (...args: Parameters<typeof thread>) =>
      thread(...args) as unknown as EnvironmentThreadShell;
    const registry = AtomRegistry.make();
    const [a, b, c] = [row("a", "working"), row("b", "working"), row("c", "idle")];
    const threadsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([a, b, c]);
    const saved: string[] = [];
    const stop = startIdleThreadPageSaver({
      registry,
      threadsAtom,
      save: async (ref) => {
        saved.push(ref.threadId);
      },
    });

    const finishedB = row("b", "idle");
    registry.set(threadsAtom, [a, finishedB, c]);
    expect(saved).toEqual(["b"]);

    registry.set(threadsAtom, [finishedB, c]);
    registry.set(threadsAtom, [c, finishedB]);
    expect(saved).toEqual(["b"]);

    await Promise.resolve();
    registry.set(threadsAtom, [c, finishedB, row("a", "idle")]);
    expect(saved).toEqual(["b", "a"]);
    stop();
    registry.dispose();
  });
});
