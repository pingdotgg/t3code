import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ANYTASK_WS_METHODS,
  AnytaskReadTaskInput,
  AnytaskSnapshot,
  AnytaskTaskId,
  AnytaskTaskReadResult,
} from "./anytaskDashboard.ts";

describe("anytaskDashboard contracts", () => {
  it("accepts canonical anytask IDs and rejects traversal or flag-like IDs", () => {
    const decodeId = Schema.decodeUnknownSync(AnytaskTaskId);
    expect(decodeId("t-1")).toBe("t-1");
    expect(decodeId("t-42")).toBe("t-42");

    for (const invalid of ["", "t-0", "t-01", "t--1", "--help", "../t-1", "t-1;ls", "1"]) {
      expect(() => decodeId(invalid)).toThrow();
    }
  });

  it("decodes board snapshots and on-demand task details", () => {
    const decodeSnapshot = Schema.decodeUnknownSync(AnytaskSnapshot);
    const snapshot = decodeSnapshot({
      status: "ready",
      tasks: [
        {
          id: "t-7",
          title: "Wire Dashboard tab",
          overview: "Adds the Taskboard tab so agents see host tasks.",
          state: "in_progress",
          projects: ["t3code"],
          threadKey: null,
          status: "Testing RPCs",
          ask: null,
          createdAt: "2026-11-29T10:00:00.000000Z",
          updatedAt: "2026-11-29T10:05:00.000000Z",
          hasBody: true,
        },
      ],
      totalDoneCount: 12,
      message: null,
    });
    expect(snapshot.tasks).toHaveLength(1);
    expect(snapshot.tasks[0]?.overview).toBe("Adds the Taskboard tab so agents see host tasks.");
    expect(snapshot.totalDoneCount).toBe(12);

    const legacyServerSnapshot = decodeSnapshot({
      status: "ready",
      tasks: [
        {
          id: "t-8",
          title: "Legacy server task",
          state: "todo",
          projects: [],
          threadKey: null,
          status: null,
          ask: null,
          createdAt: "2026-11-29T10:00:00.000000Z",
          updatedAt: "2026-11-29T10:05:00.000000Z",
          hasBody: false,
        },
      ],
      totalDoneCount: 0,
      message: null,
    });
    expect(legacyServerSnapshot.tasks[0]?.overview).toBeNull();

    const activeOnlyFallback = decodeSnapshot({
      status: "ready",
      tasks: [],
      totalDoneCount: null,
      message: "Showing active tasks only.",
    });
    expect(activeOnlyFallback.totalDoneCount).toBeNull();

    const decodeInput = Schema.decodeUnknownSync(AnytaskReadTaskInput);
    expect(decodeInput({ id: "t-7" })).toEqual({ id: "t-7" });

    const decodeDetail = Schema.decodeUnknownSync(AnytaskTaskReadResult);
    expect(
      decodeDetail({
        status: "ok",
        detail: {
          id: "t-7",
          updatedAt: "2026-11-29T10:05:00.000000Z",
          body: "See `/home/user/notes.md`.",
        },
        message: null,
      }),
    ).toMatchObject({ status: "ok", detail: { id: "t-7" } });

    expect(ANYTASK_WS_METHODS).toEqual({
      getBoard: "fork.anytask.getBoard",
      readTask: "fork.anytask.readTask",
    });
  });
});
