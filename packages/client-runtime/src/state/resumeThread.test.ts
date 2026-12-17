import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { resumeThread, withThreadRuntimeMode } from "./resumeThread.ts";

const runId = RunId.make("run-limited");
const failure = AsyncResult.failure(Cause.fail(new Error("not connected")));

describe("withThreadRuntimeMode", () => {
  it("saves the selected permissions before sending on an existing thread", async () => {
    const { calls, base } = setup();
    await withThreadRuntimeMode({
      thread: base.thread,
      runtimeMode: "approval-required",
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      run: async () => {
        calls.push({ command: "send", input: undefined });
        return AsyncResult.success(undefined);
      },
    });

    expect(calls).toEqual([
      {
        command: "setRuntimeMode",
        input: {
          threadId: base.thread.id,
          runtimeMode: "approval-required",
          createdAt: base.createdAt,
        },
      },
      { command: "send", input: undefined },
    ]);
  });

  it("does not send when the server rejects the permission change", async () => {
    const { calls, base } = setup();
    const result = await withThreadRuntimeMode({
      thread: base.thread,
      runtimeMode: "approval-required",
      createdAt: base.createdAt,
      setRuntimeMode: async () => failure,
      run: async () => {
        calls.push({ command: "send", input: undefined });
        return AsyncResult.success(undefined);
      },
    });

    expect(result).toEqual(failure);
    expect(calls).toEqual([]);
  });

  it("sends without updating an unchanged runtime mode", async () => {
    const { calls, base } = setup();
    await withThreadRuntimeMode({
      thread: base.thread,
      runtimeMode: base.runtimeMode,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      run: async () => {
        calls.push({ command: "send", input: undefined });
        return AsyncResult.success(undefined);
      },
    });

    expect(calls.map((call) => call.command)).toEqual(["send"]);
  });
});

function setup(options: { readonly startTurnFails?: boolean } = {}) {
  const calls: Array<{ readonly command: string; readonly input: unknown }> = [];
  const record =
    (command: string, fails = false) =>
    async (request: { readonly input: unknown }) => {
      calls.push({ command, input: request.input });
      return fails ? failure : AsyncResult.success(undefined);
    };
  const base = {
    thread: {
      environmentId: EnvironmentId.make("env"),
      id: ThreadId.make("thread"),
      runtimeMode: "full-access",
      interactionMode: "default",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    modelSelection: null,
    messageId: MessageId.make("message"),
    createdAt: "2026-10-30T00:00:00.000Z",
    setRuntimeMode: record("setRuntimeMode"),
    setInteractionMode: record("setInteractionMode"),
    startTurn: record("startTurn", options.startTurnFails),
    resumeQueue: record("resumeQueue"),
  } as const;
  return { calls, base };
}

describe("resumeThread", () => {
  it("continues the limited run before resuming its held queue", async () => {
    const { calls, base } = setup();
    const result = await resumeThread({ ...base, resumableRunId: runId, queueHeld: true });

    expect(result._tag).toBe("Success");
    expect(calls.map((call) => call.command)).toEqual(["startTurn", "resumeQueue"]);
    expect(calls[0]?.input).toMatchObject({
      manualContinuationOfRunId: runId,
      dispatchMode: "start",
    });
  });

  it("does not resume the queue when the continuation fails", async () => {
    const { calls, base } = setup({ startTurnFails: true });
    const result = await resumeThread({ ...base, resumableRunId: runId, queueHeld: true });

    expect(result).toBe(failure);
    expect(calls.map((call) => call.command)).toEqual(["startTurn"]);
  });

  it("saves changed modes to the thread before continuing", async () => {
    const { calls, base } = setup();
    await resumeThread({
      ...base,
      runtimeMode: "approval-required",
      interactionMode: "plan",
      resumableRunId: runId,
      queueHeld: false,
    });

    expect(calls.map((call) => call.command)).toEqual([
      "setRuntimeMode",
      "setInteractionMode",
      "startTurn",
    ]);
  });

  it("resumes a held queue directly when no run needs continuing", async () => {
    const { calls, base } = setup();
    await resumeThread({ ...base, resumableRunId: null, queueHeld: true });

    expect(calls.map((call) => call.command)).toEqual(["resumeQueue"]);
  });
});
