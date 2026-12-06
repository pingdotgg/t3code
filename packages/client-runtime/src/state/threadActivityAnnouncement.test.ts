import { RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  isProjectionBehindShell,
  nextThreadAnnouncement,
  type ThreadActivitySnapshot,
  type ThreadAnnouncementMemory,
} from "./threadActivityAnnouncement.ts";

const firstRun = RunId.make("run-1");
const secondRun = RunId.make("run-2");

const idle = (
  runId: RunId | null,
  runStatus: ThreadActivitySnapshot["runStatus"],
): ThreadActivitySnapshot => ({ status: "idle", requestId: null, runId, runStatus });
const busy = (
  status: Exclude<ThreadActivitySnapshot["status"], "idle"> = "working",
  runId: RunId | null = secondRun,
  runStatus: ThreadActivitySnapshot["runStatus"] = "running",
  requestId: string | null = status === "working" ? null : "request-1",
): ThreadActivitySnapshot => ({ status, requestId, runId, runStatus });

function speak(snapshots: ReadonlyArray<ThreadActivitySnapshot>) {
  let memory: ThreadAnnouncementMemory | null = null;
  const spoken: string[] = [];
  for (const snapshot of snapshots) {
    const result = nextThreadAnnouncement(memory, snapshot);
    memory = result.memory;
    if (result.announcement !== null) spoken.push(result.announcement);
  }
  return spoken;
}

describe("nextThreadAnnouncement", () => {
  it("follows a turn from start to finish", () => {
    expect(
      speak([idle(firstRun, "completed"), busy(), busy(), idle(secondRun, "completed")]),
    ).toEqual(["Working", "Done"]);
  });

  it("stays silent when a thread opens mid-turn or after one", () => {
    expect(speak([idle(firstRun, "completed"), idle(firstRun, "completed")])).toEqual([]);
    expect(speak([busy(), busy()])).toEqual([]);
  });

  it("announces each request once without repeating that work resumed", () => {
    expect(
      speak([
        busy(),
        busy("approval"),
        busy("approval"),
        busy(),
        busy("input"),
        idle(secondRun, "completed"),
      ]),
    ).toEqual(["Needs approval", "Needs your input", "Done"]);
  });
});

describe("isProjectionBehindShell", () => {
  const makeProjection = (
    runs: ReadonlyArray<{ readonly id: RunId; readonly status: ThreadActivitySnapshot["runStatus"] }>,
  ) =>
    ({
      thread: { id: "thread-1", providerInstanceId: "claude" },
      runs: runs.map((run, index) => ({
        id: run.id,
        ordinal: index + 1,
        status: run.status,
        requestedAt: DateTime.makeUnsafe("2026-12-03T10:26:14Z"),
        startedAt: DateTime.makeUnsafe("2026-12-03T10:26:14Z"),
        completedAt:
          run.status === "completed" ? DateTime.makeUnsafe("2026-12-03T10:27:10Z") : null,
        activeAttemptId: null,
        providerInstanceId: "claude",
      })),
      turnItems: [],
      providerSessions: [],
      providerTurns: [],
      messages: [],
    }) as unknown as Parameters<typeof isProjectionBehindShell>[0];

  it("detects when a cached projection lags behind the shell without mistaking an ahead detail", () => {
    const staleRunning = makeProjection([{ id: firstRun, status: "running" }]);
    const aheadRunning = makeProjection([
      { id: firstRun, status: "completed" },
      { id: secondRun, status: "running" },
    ]);
    const shellCompletedFirst = {
      latestRun: {
        runId: firstRun,
        status: "completed" as const,
        requestedAt: "2026-12-03T10:26:14Z",
        startedAt: "2026-12-03T10:26:14Z",
        completedAt: "2026-12-03T10:27:10Z",
        assistantMessageId: null,
      },
    };
    const shellCompletedSecond = {
      latestRun: {
        runId: secondRun,
        status: "completed" as const,
        requestedAt: "2026-12-06T11:03:50Z",
        startedAt: "2026-12-06T11:03:50Z",
        completedAt: "2026-12-06T11:03:54Z",
        assistantMessageId: null,
      },
    };

    expect(isProjectionBehindShell(staleRunning, shellCompletedFirst)).toBe(true);
    expect(isProjectionBehindShell(staleRunning, shellCompletedSecond)).toBe(true);
    expect(isProjectionBehindShell(aheadRunning, shellCompletedFirst)).toBe(false);
    expect(isProjectionBehindShell(aheadRunning, { latestRun: null })).toBe(false);

    const boundedNewer = makeProjection([{ id: secondRun, status: "running" }]);
    expect(
      isProjectionBehindShell(
        {
          ...boundedNewer!,
          runs: boundedNewer!.runs.map((run) => ({
            ...run,
            requestedAt: DateTime.makeUnsafe("2026-12-06T12:00:00Z"),
          })),
        } as unknown as Parameters<typeof isProjectionBehindShell>[0],
        shellCompletedFirst,
      ),
    ).toBe(false);

    const retriedFirst = makeProjection([{ id: firstRun, status: "preparing" }]);
    expect(
      isProjectionBehindShell(
        {
          ...retriedFirst!,
          runs: retriedFirst!.runs.map((run) => ({
            ...run,
            requestedAt: DateTime.makeUnsafe("2026-12-06T12:00:00Z"),
          })),
        } as unknown as Parameters<typeof isProjectionBehindShell>[0],
        shellCompletedFirst,
      ),
    ).toBe(false);
  });
});
