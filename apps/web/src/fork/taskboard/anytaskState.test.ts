import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import {
  ANYTASK_WS_METHODS,
  type AnytaskSnapshot,
  type AnytaskSummary,
  type AnytaskTaskReadResult,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const runtimeMock = vi.hoisted(() => ({
  getBoardCalls: 0,
  readTaskCalls: 0,
  boardGate: null as Deferred.Deferred<void> | null,
  snapshot: {
    status: "ready",
    tasks: [
      {
        id: "t-1",
        title: "Expanded task",
        overview: null,
        state: "in_progress",
        projects: ["t3code"],
        threadKey: null,
        status: "Working",
        ask: null,
        createdAt: "2026-11-29T10:00:00.000000Z",
        updatedAt: "2026-11-29T12:00:00.000000Z",
        hasBody: true,
      },
    ],
    totalDoneCount: 0,
    message: null,
  } as AnytaskSnapshot,
}));

vi.mock(import("../../connection/runtime"), () => {
  const layer = Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.gen(function* () {
      const target = new PrimaryConnectionTarget({
        environmentId: EnvironmentId.make("env-anytask-test"),
        label: "Test environment",
        httpBaseUrl: "https://anytask.example.test",
        wsBaseUrl: "wss://anytask.example.test",
      });
      const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
      });
      const rpcSession = {
        client: {
          [ANYTASK_WS_METHODS.getBoard]: () =>
            Effect.gen(function* () {
              runtimeMock.getBoardCalls += 1;
              if (runtimeMock.boardGate !== null) {
                yield* Deferred.await(runtimeMock.boardGate);
              }
              return runtimeMock.snapshot;
            }),
          [ANYTASK_WS_METHODS.readTask]: () =>
            Effect.sync((): AnytaskTaskReadResult => {
              runtimeMock.readTaskCalls += 1;
              return {
                status: "ok",
                detail: {
                  id: "t-1",
                  updatedAt: "2026-11-29T12:00:00.000000Z",
                  body: "Detailed body",
                },
                message: null,
              };
            }),
        },
      };
      const session = yield* SubscriptionRef.make(Option.some(rpcSession));
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state,
        session:
          session as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]["session"],
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        _environmentId,
        effect,
      ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        _environmentId,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      return EnvironmentRegistry.EnvironmentRegistry.of({
        run,
        followStream,
        stateChanges: () => SubscriptionRef.changes(state),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    }),
  );
  return {
    connectionAtomRuntime: Atom.runtime(layer),
  } as unknown as typeof import("../../connection/runtime");
});

import {
  anytaskBoardAtom,
  anytaskTaskDetailAtom,
  BOARD_POLL_INTERVAL_MS,
  collectAnytaskProjects,
  computeRowEndIndex,
  DONE_DISPLAY_LIMIT,
  EMPTY_ANYTASK_INPUT,
  formatRelativeAge,
  groupAnytaskSections,
  UNAVAILABLE_POLL_INTERVAL_MS,
  useTaskboardUiStore,
} from "./anytaskState";

function makeSummary(overrides: Partial<AnytaskSummary> = {}): AnytaskSummary {
  return {
    id: "t-1",
    title: "Task",
    overview: null,
    state: "todo",
    projects: [],
    threadKey: null,
    status: null,
    ask: null,
    createdAt: "2026-11-29T10:00:00.000000Z",
    updatedAt: "2026-11-29T12:00:00.000000Z",
    hasBody: false,
    ...overrides,
  };
}

describe("anytaskState helpers", () => {
  it("groups tasks preserving server order, caps done to latest 10, and flags truncated filtered totals", () => {
    const tasks: Array<AnytaskSummary> = [
      makeSummary({ id: "t-1", state: "todo", title: "Todo item" }),
      makeSummary({ id: "t-2", state: "blocked", title: "Blocked item", ask: "Decide X?" }),
      makeSummary({ id: "t-3", state: "in_progress", title: "Active item" }),
      ...Array.from({ length: 14 }, (_, idx) => {
        const reverseIdx = 13 - idx;
        return makeSummary({
          id: `t-${reverseIdx + 10}`,
          state: "done",
          title: `Done ${reverseIdx + 1}`,
          projects: reverseIdx < 11 ? ["alpha"] : ["beta"],
          updatedAt: `2026-11-29T${String(reverseIdx).padStart(2, "0")}:00:00.000000Z`,
        });
      }),
    ];

    const unfiltered = groupAnytaskSections(tasks, 42, null);
    expect(unfiltered.map((section) => section.state)).toEqual([
      "blocked",
      "in_progress",
      "todo",
      "done",
    ]);
    const doneAll = unfiltered.find((section) => section.state === "done")!;
    expect(doneAll.items).toHaveLength(DONE_DISPLAY_LIMIT);
    expect(doneAll.totalCount).toBe(42);
    expect(doneAll.totalCountAtLeast).toBe(false);
    expect(doneAll.items[0]?.id).toBe("t-23");

    const alphaTruncated = groupAnytaskSections(tasks, 42, "alpha");
    const doneAlphaTruncated = alphaTruncated.find((section) => section.state === "done")!;
    expect(doneAlphaTruncated.items).toHaveLength(DONE_DISPLAY_LIMIT);
    expect(doneAlphaTruncated.totalCount).toBe(11);
    expect(doneAlphaTruncated.totalCountAtLeast).toBe(true);
    expect(doneAlphaTruncated.items[0]?.id).toBe("t-20");

    const alphaExact = groupAnytaskSections(tasks, 14, "alpha");
    expect(alphaExact.find((section) => section.state === "done")?.totalCountAtLeast).toBe(false);

    const omittedDone = groupAnytaskSections(
      [makeSummary({ id: "t-1", state: "todo", title: "Active only" })],
      null,
      null,
    );
    expect(omittedDone.find((section) => section.state === "done")?.totalCount).toBe(0);
  });

  it("counts active tasks per project, once per task, sorted by count then name", () => {
    const projects = collectAnytaskProjects([
      makeSummary({ id: "t-1", state: "todo", projects: ["zebra", "alpha"] }),
      makeSummary({ id: "t-2", state: "blocked", projects: ["alpha", "mid", "alpha"] }),
      makeSummary({ id: "t-3", state: "in_progress", projects: ["mid"] }),
      makeSummary({ id: "t-4", state: "todo", projects: ["beta"] }),
      makeSummary({ id: "t-5", state: "done", projects: ["zebra", "archive"] }),
      makeSummary({ id: "t-6", state: "done", projects: ["archive"] }),
    ]);
    expect(projects).toEqual([
      { project: "alpha", activeCount: 2 },
      { project: "mid", activeCount: 2 },
      { project: "beta", activeCount: 1 },
      { project: "zebra", activeCount: 1 },
      { project: "archive", activeCount: 0 },
    ]);
  });

  it("keeps a selected project with no tasks at the tail with a zero count", () => {
    const tasks = [
      makeSummary({ id: "t-1", state: "todo", projects: ["alpha"] }),
      makeSummary({ id: "t-2", state: "done", projects: ["zulu"] }),
    ];
    expect(collectAnytaskProjects(tasks, "empty-project")).toEqual([
      { project: "alpha", activeCount: 1 },
      { project: "empty-project", activeCount: 0 },
      { project: "zulu", activeCount: 0 },
    ]);
    expect(collectAnytaskProjects(tasks, "alpha")).toEqual([
      { project: "alpha", activeCount: 1 },
      { project: "zulu", activeCount: 0 },
    ]);
    expect(collectAnytaskProjects([], "empty-project")).toEqual([
      { project: "empty-project", activeCount: 0 },
    ]);
  });

  it("isolates Taskboard UI state per environment and keeps at most one open task", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    useTaskboardUiStore.setState({
      selectedProjectByEnv: {},
      expandedTaskIdByEnv: {},
      detailsExpandedTaskIdsByEnv: {},
      sectionOpenByEnv: {},
    });

    const store = useTaskboardUiStore.getState();
    store.setSelectedProject(envA, "t3code");
    store.toggleTaskExpanded(envA, "t-1");
    store.toggleTaskDetailsExpanded(envA, "t-1");
    store.toggleSectionOpen(envA, "done");

    const after = useTaskboardUiStore.getState();
    expect(after.selectedProjectByEnv[envA]).toBe("t3code");
    expect(after.selectedProjectByEnv[envB]).toBeUndefined();
    expect(after.expandedTaskIdByEnv[envA]).toBe("t-1");
    expect(after.expandedTaskIdByEnv[envB]).toBeUndefined();
    expect(after.detailsExpandedTaskIdsByEnv[envA]).toEqual({ "t-1": true });
    expect(after.sectionOpenByEnv[envA]?.done).toBe(true);
    expect(after.sectionOpenByEnv[envB]).toBeUndefined();

    // Opening another task replaces the open one and resets Details.
    after.toggleTaskExpanded(envA, "t-2");
    expect(useTaskboardUiStore.getState().expandedTaskIdByEnv[envA]).toBe("t-2");
    expect(useTaskboardUiStore.getState().detailsExpandedTaskIdsByEnv[envA]).toEqual({});

    after.toggleTaskDetailsExpanded(envA, "t-2");
    after.toggleTaskExpanded(envA, "t-2");
    expect(useTaskboardUiStore.getState().expandedTaskIdByEnv[envA]).toBeNull();
    expect(useTaskboardUiStore.getState().detailsExpandedTaskIdsByEnv[envA]).toEqual({});

    after.toggleTaskExpanded(envA, "t-3");
    after.toggleTaskDetailsExpanded(envA, "t-3");
    after.collapseTask(envA);
    expect(useTaskboardUiStore.getState().expandedTaskIdByEnv[envA]).toBeNull();
    expect(useTaskboardUiStore.getState().detailsExpandedTaskIdsByEnv[envA]).toEqual({});
  });

  it("finds the last pill on the selected pill's wrapped row", () => {
    // Container 100 wide with gap 10: rows are [40, 40] [30, 50] [90] [20].
    const widths = [40, 40, 30, 50, 90, 20];
    expect(computeRowEndIndex(widths, 10, 100, 0)).toBe(1);
    expect(computeRowEndIndex(widths, 10, 100, 1)).toBe(1);
    expect(computeRowEndIndex(widths, 10, 100, 2)).toBe(3);
    expect(computeRowEndIndex(widths, 10, 100, 4)).toBe(4);
    expect(computeRowEndIndex(widths, 10, 100, 5)).toBe(5);
    // A pill wider than the container still takes a row of its own.
    expect(computeRowEndIndex([30, 140, 30], 10, 100, 1)).toBe(1);
    // Tiny float drift stays on the row, while a wider overshoot wraps cleanly.
    expect(computeRowEndIndex([45, 45.04], 10, 100, 0)).toBe(1);
    expect(computeRowEndIndex([45, 45.3], 10, 100, 0)).toBe(0);
  });

  it("formats relative ages concisely", () => {
    const now = Date.parse("2026-11-29T12:00:00.000Z");
    expect(formatRelativeAge("2026-11-29T11:59:45.000Z", now)).toBe("just now");
    expect(formatRelativeAge("2026-11-29T11:45:00.000Z", now)).toBe("15m ago");
    expect(formatRelativeAge("2026-11-29T09:00:00.000Z", now)).toBe("3h ago");
    expect(formatRelativeAge("2026-11-24T12:00:00.000Z", now)).toBe("5d ago");
  });

  it("waits for slow requests to settle before polling and stops polling immediately on unmount", async () => {
    const testEnvId = EnvironmentId.make("env-anytask-test");
    runtimeMock.getBoardCalls = 0;
    runtimeMock.readTaskCalls = 0;
    runtimeMock.boardGate = Deferred.makeUnsafe<void>();
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    try {
      const unmountBoard = registry.mount(
        anytaskBoardAtom({ environmentId: testEnvId, input: EMPTY_ANYTASK_INPUT }),
      );

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS * 2 + 2_000);
      expect(runtimeMock.getBoardCalls).toBe(1);

      const gate = runtimeMock.boardGate;
      runtimeMock.boardGate = null;
      Deferred.doneUnsafe(gate, Exit.void);
      await vi.advanceTimersByTimeAsync(50);
      expect(runtimeMock.getBoardCalls).toBe(1);

      const unmountDetail = registry.mount(
        anytaskTaskDetailAtom({ environmentId: testEnvId, input: { id: "t-1" } }),
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(runtimeMock.readTaskCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(runtimeMock.getBoardCalls).toBe(2);
      expect(runtimeMock.readTaskCalls).toBe(1);

      unmountDetail();
      unmountBoard();

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS * 4);
      expect(runtimeMock.getBoardCalls).toBe(2);
    } finally {
      runtimeMock.boardGate = null;
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it("backs off polling to 30 seconds while unavailable and resumes 5-second polling on recovery", async () => {
    const testEnvId = EnvironmentId.make("env-anytask-test");
    const originalSnapshot = runtimeMock.snapshot;
    runtimeMock.getBoardCalls = 0;
    runtimeMock.snapshot = {
      status: "unavailable",
      tasks: [],
      totalDoneCount: 0,
      message: "Install anytask",
    };
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    try {
      const unmountBoard = registry.mount(
        anytaskBoardAtom({ environmentId: testEnvId, input: EMPTY_ANYTASK_INPUT }),
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(runtimeMock.getBoardCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS * 2);
      expect(runtimeMock.getBoardCalls).toBe(1);

      runtimeMock.snapshot = originalSnapshot;
      await vi.advanceTimersByTimeAsync(UNAVAILABLE_POLL_INTERVAL_MS - BOARD_POLL_INTERVAL_MS * 2);
      expect(runtimeMock.getBoardCalls).toBe(2);

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(runtimeMock.getBoardCalls).toBe(3);

      unmountBoard();
    } finally {
      runtimeMock.snapshot = originalSnapshot;
      registry.dispose();
      vi.useRealTimers();
    }
  });
});
