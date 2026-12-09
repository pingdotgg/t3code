import type { ThreadRunSummary, ThreadRuntimeSummary } from "@t3tools/client-runtime/state/models";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2RunStatus,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { sidebarSubagentKey } from "../sidebar/subagentIndex.logic";
import {
  limitStoppedDescendants,
  limitStoppedStateOf,
  limitTreeArmCommand,
} from "./limitStoppedTree.logic";

const STOPPED_AT = "2026-11-20T10:00:00.000Z";
const RESET_AT = "2026-11-20T12:00:00.000Z";
const BEFORE_RESET = Date.parse("2026-11-20T11:00:00.000Z");
const AFTER_RESET = Date.parse("2026-11-20T12:30:00.000Z");

function child(
  id: string,
  options: {
    runStatus?: OrchestrationV2RunStatus;
    runtimeStatus?: ThreadRuntimeSummary["status"];
    errorClass?: ThreadRuntimeSummary["lastErrorClass"];
    resetAt?: string | null;
  } = {},
): SidebarThreadSummary {
  const runId = RunId.make(`run-${id}`);
  const latestRun: ThreadRunSummary = {
    runId,
    status: options.runStatus ?? "failed",
    requestedAt: "2026-11-20T09:00:00.000Z",
    startedAt: "2026-11-20T09:00:01.000Z",
    completedAt: STOPPED_AT,
    assistantMessageId: null,
  };
  const runtime: ThreadRuntimeSummary = {
    status: options.runtimeStatus ?? "failed",
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: "limit",
    lastErrorClass: options.errorClass === undefined ? "usage_limit" : options.errorClass,
    usageLimitResetAt: options.resetAt === undefined ? RESET_AT : options.resetAt,
    updatedAt: STOPPED_AT,
  };
  return makeThreadFixture({
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    latestRun,
    runtime,
  });
}

const root = makeThreadFixture({
  id: ThreadId.make("root"),
  environmentId: EnvironmentId.make("env"),
});

describe("limitStoppedStateOf", () => {
  it("is ready once the reset has passed, and waiting before it", () => {
    expect(limitStoppedStateOf(child("a"), AFTER_RESET)?.state).toBe("ready");
    expect(limitStoppedStateOf(child("a"), BEFORE_RESET)?.state).toBe("waiting");
  });

  it("ignores interrupted, cancelled and completed runs", () => {
    expect(
      limitStoppedStateOf(
        child("a", { runStatus: "interrupted", runtimeStatus: "interrupted" }),
        AFTER_RESET,
      ),
    ).toBeNull();
    expect(
      limitStoppedStateOf(
        child("a", { runStatus: "cancelled", runtimeStatus: "cancelled" }),
        AFTER_RESET,
      ),
    ).toBeNull();
    expect(
      limitStoppedStateOf(
        child("a", { runStatus: "completed", runtimeStatus: "idle", errorClass: null }),
        AFTER_RESET,
      ),
    ).toBeNull();
  });

  it("ignores failures that are not usage limits", () => {
    expect(
      limitStoppedStateOf(child("a", { errorClass: "provider_error" }), AFTER_RESET),
    ).toBeNull();
  });

  it("ignores a thread already resumed into a new running run", () => {
    expect(
      limitStoppedStateOf(
        child("a", { runStatus: "running", runtimeStatus: "running" }),
        AFTER_RESET,
      ),
    ).toBeNull();
  });

  it("counts a thread whose recovery is armed for this run as scheduled", () => {
    const thread = child("a");
    const armed = {
      ...thread,
      limitRecovery: { runId: thread.latestRun!.runId, resetAt: RESET_AT, autoResume: true },
    };
    expect(limitStoppedStateOf(armed, AFTER_RESET)?.state).toBe("scheduled");
    // Recovery armed for an older run does not cover this one.
    const stale = {
      ...thread,
      limitRecovery: { runId: RunId.make("older"), resetAt: RESET_AT, autoResume: true },
    };
    expect(limitStoppedStateOf(stale, AFTER_RESET)?.state).toBe("ready");
  });

  it("needs a manual retry without a reset time, or with one before the stop", () => {
    expect(limitStoppedStateOf(child("a", { resetAt: null }), AFTER_RESET)?.state).toBe("manual");
    expect(
      limitStoppedStateOf(child("a", { resetAt: "2026-11-20T09:30:00.000Z" }), AFTER_RESET)?.state,
    ).toBe("manual");
  });

  it("skips settled threads and threads waiting on the user", () => {
    expect(limitStoppedStateOf({ ...child("a"), settledOverride: "settled" }, AFTER_RESET)).toBe(
      null,
    );
    expect(limitStoppedStateOf({ ...child("a"), hasPendingApprovals: true }, AFTER_RESET)).toBe(
      null,
    );
  });

  it("waits while a snooze runs past the reset", () => {
    const snoozed = { ...child("a"), snoozedUntil: "2026-11-20T13:00:00.000Z" };
    expect(limitStoppedStateOf(snoozed, AFTER_RESET)?.state).toBe("waiting");
  });
});

describe("limitStoppedDescendants", () => {
  it("walks the whole tree, skips the root, and survives cycles", () => {
    const a = child("a");
    const b = child("b", { resetAt: "2026-11-20T14:00:00.000Z" });
    const done = child("done", { runStatus: "completed", runtimeStatus: "idle", errorClass: null });
    const limitedRoot = child("root");
    const children = new Map([
      [sidebarSubagentKey(root), [a, done]],
      [sidebarSubagentKey(a), [b, limitedRoot]],
      [sidebarSubagentKey(b), [a]],
    ]);
    const tree = limitStoppedDescendants(root, children, AFTER_RESET);
    expect(tree.stopped.map((entry) => entry.thread.id)).toEqual(["a", "b"]);
    expect(tree.ready.map((entry) => entry.thread.id)).toEqual(["a"]);
    expect(tree.nextResumableAt).toBe("2026-11-20T14:00:00.000Z");
  });

  it("counts a snooze that outlasts the reset as the time a waiting thread can resume", () => {
    const snoozed = { ...child("a"), snoozedUntil: "2026-11-20T13:00:00.000Z" };
    const tree = limitStoppedDescendants(
      root,
      new Map([[sidebarSubagentKey(root), [snoozed]]]),
      AFTER_RESET,
    );
    expect(tree.nextResumableAt).toBe("2026-11-20T13:00:00.000Z");
  });

  it("reports nothing for a tree without limit stops", () => {
    const tree = limitStoppedDescendants(root, new Map(), AFTER_RESET);
    expect(tree).toEqual({ stopped: [], ready: [], nextResumableAt: null });
  });
});

describe("limitTreeArmCommand", () => {
  it("arms auto-resume for the stopped run in the thread's own environment", () => {
    const thread = { ...child("a"), environmentId: EnvironmentId.make("linked-env") };
    const entry = limitStoppedStateOf(thread, AFTER_RESET)!;
    const command = limitTreeArmCommand(entry);
    expect(command?.environmentId).toBe("linked-env");
    expect(command?.input.threadId).toBe("a");
    expect(command?.input.limitRecovery).toEqual({
      runId: "run-a",
      resetAt: RESET_AT,
      autoResume: true,
    });
  });

  it("repeats its command id for the same arm and changes it after a cancel", () => {
    const entry = limitStoppedStateOf(child("a"), AFTER_RESET)!;
    const first = limitTreeArmCommand(entry)?.input.commandId;
    expect(limitTreeArmCommand(entry)?.input.commandId).toBe(first);
    const cancelled = {
      ...entry,
      thread: {
        ...entry.thread,
        limitRecovery: {
          runId: entry.runId,
          resetAt: RESET_AT,
          autoResume: false,
          requestId: CommandId.make("cancel-1"),
        },
      },
    };
    expect(limitTreeArmCommand(cancelled)?.input.commandId).not.toBe(first);
  });

  it("has nothing to send without a reset time", () => {
    const entry = limitStoppedStateOf(child("a", { resetAt: null }), AFTER_RESET)!;
    expect(limitTreeArmCommand(entry)).toBeNull();
  });
});
