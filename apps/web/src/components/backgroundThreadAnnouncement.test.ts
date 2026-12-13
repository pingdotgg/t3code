import { RunId, RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  type BackgroundThreadMemory,
  type BackgroundThreadSnapshot,
  type InitialTitleFailureMemory,
  nextBackgroundThreadAnnouncement,
  nextInitialTitleFailures,
  resolveBackgroundThreadRequest,
  resolveBackgroundThreadRunStatus,
  resolveInitialTitleFailure,
} from "./backgroundThreadAnnouncement";

const firstRun = RunId.make("run-1");
const secondRun = RunId.make("run-2");

function thread(
  key: string,
  title: string,
  state: Partial<Omit<BackgroundThreadSnapshot, "key" | "title">> = {},
): BackgroundThreadSnapshot {
  return {
    key,
    title,
    request: null,
    requestId: null,
    runId: firstRun,
    runStatus: "running",
    activeRunId: null,
    snoozed: false,
    ...state,
  };
}
const login = (state?: Partial<BackgroundThreadSnapshot>) =>
  thread("env:login", "Fix login redirect", state);
const docs = (state?: Partial<BackgroundThreadSnapshot>) =>
  thread("env:docs", "Update docs", state);

function speak(
  frames: ReadonlyArray<{
    readonly threads: ReadonlyArray<BackgroundThreadSnapshot>;
    readonly open?: string;
  }>,
) {
  let memory: BackgroundThreadMemory = new Map();
  const spoken: string[] = [];
  for (const frame of frames) {
    const result = nextBackgroundThreadAnnouncement(memory, frame.threads, frame.open ?? null);
    memory = result.memory;
    if (result.announcement !== null) spoken.push(result.announcement);
  }
  return spoken;
}

describe("nextBackgroundThreadAnnouncement", () => {
  it("names the thread with the same words the open thread uses", () => {
    expect(
      speak([
        { threads: [login()] },
        { threads: [login({ request: "approval" })] },
        { threads: [login()] },
        { threads: [login({ request: "input" })] },
        { threads: [login({ runStatus: "completed" })] },
        { threads: [login({ runId: secondRun, runStatus: "failed" })] },
        { threads: [login({ runId: RunId.make("run-3"), runStatus: "interrupted" })] },
      ]),
    ).toEqual([
      "Needs approval: Fix login redirect",
      "Needs your input: Fix login redirect",
      "Done: Fix login redirect",
      "Failed: Fix login redirect",
      "Stopped: Fix login redirect",
    ]);
  });

  it("announces each run's ending once", () => {
    expect(
      speak([
        { threads: [login()] },
        { threads: [login({ runStatus: "completed" })] },
        // Marking the thread unread or renaming it changes nothing about the run.
        { threads: [login({ runStatus: "completed", title: "Fix the login redirect" })] },
        // The next run can finish between two updates, so it never looks busy here.
        { threads: [login({ runId: secondRun, runStatus: "completed" })] },
        { threads: [login({ runId: RunId.make("run-3"), runStatus: "rolled_back" })] },
      ]),
    ).toEqual(["Done: Fix login redirect", "Done: Fix login redirect"]);
  });

  it("announces a second request of the same kind", () => {
    expect(
      speak([
        { threads: [login()] },
        { threads: [login({ request: "approval", requestId: "request-1" })] },
        { threads: [login({ request: "approval", requestId: "request-2" })] },
      ]),
    ).toEqual(["Needs approval: Fix login redirect", "Needs approval: Fix login redirect"]);
  });

  it("doesn't call a thread stopped when a queued message is cancelled while it works", () => {
    expect(
      speak([
        { threads: [login({ activeRunId: firstRun })] },
        {
          threads: [login({ runId: secondRun, runStatus: "cancelled", activeRunId: firstRun })],
        },
        { threads: [login({ runId: secondRun, runStatus: "cancelled" })] },
      ]),
    ).toEqual([]);
  });

  it("stays quiet for threads it sees for the first time, like on launch or reconnect", () => {
    expect(
      speak([
        { threads: [login({ runStatus: "completed" }), docs({ request: "approval" })] },
        { threads: [login({ runStatus: "completed" }), docs({ request: "approval" })] },
        // The environment drops out while it resyncs, then comes back changed.
        { threads: [] },
        {
          threads: [
            login({ runId: secondRun, runStatus: "failed" }),
            docs({ runStatus: "completed" }),
          ],
        },
      ]),
    ).toEqual([]);
  });

  it("leaves the open thread to its own announcer", () => {
    expect(
      speak([
        { threads: [login(), docs()], open: "env:login" },
        { threads: [login({ runStatus: "completed" }), docs()], open: "env:login" },
        // Switching away from a thread doesn't replay its ending.
        { threads: [login({ runStatus: "completed" }), docs()], open: "env:docs" },
        {
          threads: [login({ runStatus: "completed" }), docs({ request: "input" })],
          open: "env:login",
        },
      ]),
    ).toEqual(["Needs your input: Update docs"]);
  });

  it("keeps a snoozed thread quiet, even after it wakes", () => {
    expect(
      speak([
        { threads: [login({ snoozed: true })] },
        { threads: [login({ snoozed: true, runStatus: "completed" })] },
        { threads: [login({ runStatus: "completed" })] },
      ]),
    ).toEqual([]);
  });

  it("speaks threads that change together in one announcement", () => {
    expect(
      speak([
        { threads: [login(), docs()] },
        { threads: [login({ runStatus: "completed" }), docs({ request: "approval" })] },
      ]),
    ).toEqual(["Done: Fix login redirect. Needs approval: Update docs"]);
  });
});

describe("resolveBackgroundThreadRequest", () => {
  const question = (id: string) => ({
    id: RuntimeRequestId.make(id),
    kind: "user_input" as const,
    createdAt: DateTime.makeUnsafe(0),
  });
  const childApproval = (parentQuestion: string | null) =>
    resolveBackgroundThreadRequest({
      hasPendingApprovals: false,
      hasPendingUserInput: parentQuestion !== null,
      pendingSubagentRequest: "approval",
      source: { pendingRuntimeRequest: parentQuestion === null ? null : question(parentQuestion) },
    });

  it("raises a subagent's request on the parent without borrowing the parent's request id", () => {
    expect(childApproval(null)).toEqual({ request: "approval", requestId: null });
    // The parent's own questions come and go while the child's approval waits.
    expect(
      speak([
        { threads: [login()] },
        { threads: [login(childApproval(null))] },
        { threads: [login(childApproval("question-1"))] },
        { threads: [login(childApproval("question-2"))] },
        { threads: [login(childApproval(null))] },
      ]),
    ).toEqual(["Needs approval: Fix login redirect"]);
  });
});

describe("resolveBackgroundThreadRunStatus", () => {
  const threadStatus = (overrides?: {
    readonly status?: "completed" | "failed" | "interrupted";
    readonly pendingBackgroundTasks?: ReadonlyArray<{
      readonly taskId: string;
      readonly kind: "command" | "monitor" | "subagent" | "background_task";
      readonly awaited?: true;
    }>;
    readonly latestRunBackgroundWake?: boolean;
    readonly latestRunStopRequested?: boolean;
  }) => {
    const pendingBackgroundTasks = overrides?.pendingBackgroundTasks ?? [];
    return resolveBackgroundThreadRunStatus({
      latestRun: { status: overrides?.status ?? "completed" },
      pendingBackgroundTasks,
      source: {
        pendingBackgroundTasks,
        latestRunBackgroundWake: overrides?.latestRunBackgroundWake ?? false,
        latestRunStopRequested: overrides?.latestRunStopRequested ?? false,
      },
    });
  };

  it("suppresses Done while awaited background work or a monitor wake holds completion, or when stop was requested", () => {
    const heldCases = [
      { latestRunStopRequested: true },
      { pendingBackgroundTasks: [{ taskId: "sub-1", kind: "subagent" as const }] },
      {
        pendingBackgroundTasks: [
          { taskId: "cmd-1", kind: "command" as const, awaited: true as const },
        ],
      },
      {
        latestRunBackgroundWake: true,
        pendingBackgroundTasks: [{ taskId: "mon-1", kind: "monitor" as const }],
      },
    ];
    for (const input of heldCases) {
      expect(threadStatus(input)).toBeNull();
    }
  });

  it("keeps Done for unawaited background work and keeps non-completed outcomes", () => {
    expect(
      threadStatus({
        pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command" }],
      }),
    ).toBe("completed");
    expect(
      threadStatus({
        latestRunBackgroundWake: false,
        pendingBackgroundTasks: [{ taskId: "mon-1", kind: "monitor" }],
      }),
    ).toBe("completed");
    expect(
      threadStatus({
        status: "failed",
        pendingBackgroundTasks: [{ taskId: "sub-1", kind: "subagent" }],
      }),
    ).toBe("failed");
    expect(
      threadStatus({
        status: "interrupted",
        latestRunStopRequested: true,
      }),
    ).toBe("interrupted");
  });
});

describe("nextInitialTitleFailures", () => {
  const failed = (requestId: string, message?: string) => ({
    initialTitleFailure: { requestId, message },
  });

  it("reports a new initial failure once and stays quiet for a pre-existing one", () => {
    let memory: InitialTitleFailureMemory = new Map();
    const frames = [
      [login(failed("req-old", "model unavailable"))],
      [login(failed("req-old", "model unavailable"))],
      [login(failed("req-new", "model unavailable"))],
      [login(failed("req-new", "model unavailable"))],
      [login()],
      [login(failed("req-newer", "quota exhausted"))],
    ];
    const reported: Array<string | undefined> = [];
    for (const threads of frames) {
      const next = nextInitialTitleFailures(memory, threads);
      memory = next.memory;
      reported.push(...next.failures.map((failure) => failure.message));
    }
    expect(reported).toEqual(["model unavailable", "quota exhausted"]);
  });

  it("only resolves failed initial outcomes", () => {
    const source = (lastTitleRegeneration: unknown) =>
      ({ source: { lastTitleRegeneration } }) as Parameters<typeof resolveInitialTitleFailure>[0];
    expect(
      resolveInitialTitleFailure(
        source({ status: "failed", kind: "initial", requestId: "req-1", message: "nope" }),
      ),
    ).toEqual({ requestId: "req-1", message: "nope" });
    expect(
      resolveInitialTitleFailure(
        source({ status: "failed", kind: "regenerate", requestId: "req-2", message: "nope" }),
      ),
    ).toBeNull();
    expect(
      resolveInitialTitleFailure(
        source({ status: "renamed", kind: "initial", requestId: "req-3" }),
      ),
    ).toBeNull();
    expect(resolveInitialTitleFailure(source(null))).toBeNull();
    expect(resolveInitialTitleFailure(source(undefined))).toBeNull();
  });
});
