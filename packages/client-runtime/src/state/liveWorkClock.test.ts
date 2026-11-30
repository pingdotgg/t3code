import { RunId, shellActivityGenerating } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  listedWorkDurationStartedAt,
  liveWorkClockStopped,
  type LiveWorkClockSample,
} from "./models.ts";

function sample(overrides: Partial<LiveWorkClockSample> = {}): LiveWorkClockSample {
  return {
    replyStreaming: false,
    workInProgress: false,
    replyLanded: false,
    ...overrides,
  };
}

describe("liveWorkClockStopped", () => {
  it("stops once the reply has landed and nothing is still running", () => {
    expect(liveWorkClockStopped(sample({ replyLanded: true }))).toBe(true);
  });

  it("keeps the clock while a command is still in progress or a reply is streaming", () => {
    expect(liveWorkClockStopped(sample({ replyLanded: true, workInProgress: true }))).toBe(false);
    expect(liveWorkClockStopped(sample({ replyStreaming: true }))).toBe(false);
    expect(liveWorkClockStopped(sample({ workInProgress: true }))).toBe(false);
  });

  it("keeps Thinking when the prompt has no reply yet", () => {
    expect(liveWorkClockStopped(sample())).toBe(false);
  });
});

describe("shellActivityGenerating", () => {
  const runId = RunId.make("run-1");
  const at = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, second));
  const user = (second: number) => ({
    role: "user",
    runId,
    text: "Build it",
    streaming: false,
    createdAt: at(second),
    attachments: [],
  });
  const assistant = (second: number, streaming = false) => ({
    role: "assistant",
    runId,
    text: "Done",
    streaming,
    createdAt: at(second),
    attachments: [],
  });
  const command = (second: number, status: "running" | "completed") => ({
    type: "command_execution",
    status,
    runId,
    updatedAt: at(second),
  });

  it("stops the list clock once the reply has landed and the command has exited", () => {
    expect(
      shellActivityGenerating({
        activityRun: { id: runId },
        messages: [user(1), assistant(3)],
        turnItems: [command(2, "completed")],
      }),
    ).toBe(false);
  });

  it("keeps the list clock for an unanswered prompt or a command that is still running", () => {
    expect(
      shellActivityGenerating({
        activityRun: { id: runId },
        messages: [user(1)],
        turnItems: [],
      }),
    ).toBe(true);
    expect(
      shellActivityGenerating({
        activityRun: { id: runId },
        messages: [user(1), assistant(4)],
        turnItems: [command(5, "running")],
      }),
    ).toBe(true);
    expect(
      shellActivityGenerating({
        activityRun: { id: runId },
        messages: [user(1), assistant(3), user(6)],
        turnItems: [command(2, "completed")],
      }),
    ).toBe(true);
  });

  it("hides a listed duration when generation has stopped", () => {
    const startedAt = "2026-01-01T00:00:00.000Z";
    const thread = {
      latestRun: { runId, startedAt, requestedAt: startedAt, completedAt: null },
      runtime: { activeRunId: runId, activityStartedAt: startedAt },
    };
    expect(listedWorkDurationStartedAt({ ...thread, activityGenerating: false })).toBeNull();
    expect(listedWorkDurationStartedAt({ ...thread, activityGenerating: true })).toBe(startedAt);
    expect(listedWorkDurationStartedAt(thread)).toBe(startedAt);
  });
});
