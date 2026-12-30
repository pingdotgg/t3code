import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { resumeThread } from "./resumeThread.ts";
import { startTurnsInMode } from "./startTurnsInMode.ts";

const runId = RunId.make("run-limited");
const failure = AsyncResult.failure(Cause.fail(new Error("not connected")));

function setup(options: { readonly fails?: "startTurn" | "setRuntimeMode" } = {}) {
  const calls: Array<{ readonly command: string; readonly input: unknown }> = [];
  const record = (command: string) => async (request: { readonly input: unknown }) => {
    calls.push({ command, input: request.input });
    return command === options.fails ? failure : AsyncResult.success(undefined);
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
    startTurn: record("startTurn"),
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
    const { calls, base } = setup({ fails: "startTurn" });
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

  it("saves a changed permission mode before releasing the queue, which stays held if that fails", async () => {
    const lowered = {
      runtimeMode: "approval-required",
      resumableRunId: null,
      queueHeld: true,
    } as const;
    const saved = setup();
    await resumeThread({ ...saved.base, ...lowered });
    const refused = setup({ fails: "setRuntimeMode" });
    const result = await resumeThread({ ...refused.base, ...lowered });

    expect(saved.calls.map((call) => call.command)).toEqual(["setRuntimeMode", "resumeQueue"]);
    expect(saved.calls[0]?.input).toMatchObject({ runtimeMode: "approval-required" });
    expect(refused.calls.map((call) => call.command)).toEqual(["setRuntimeMode"]);
    expect(result).toBe(failure);
  });
});

function setupTurns(options: { readonly refuses?: string } = {}) {
  const sent: string[] = [];
  let savedRuntimeMode: RuntimeMode = "full-access";
  const reply = (name: string) => {
    sent.push(name);
    return name === options.refuses ? failure : AsyncResult.success(undefined);
  };
  const turn = (text: string, runtimeMode: RuntimeMode) => ({
    threadId: ThreadId.make("thread"),
    message: { messageId: MessageId.make(text), role: "user" as const, text, attachments: [] },
    runtimeMode,
    interactionMode: "default" as const,
    dispatchMode: "queue" as const,
  });
  const send = (runtimeMode: RuntimeMode, first: string, ...rest: string[]) =>
    startTurnsInMode({
      environmentId: EnvironmentId.make("env"),
      savedRuntimeMode,
      turns: [turn(first, runtimeMode), ...rest.map((text) => turn(text, runtimeMode))],
      setRuntimeMode: async ({ input }) => {
        const result = reply(input.runtimeMode);
        if (result._tag === "Success") savedRuntimeMode = input.runtimeMode;
        return result;
      },
      startTurn: async ({ input }) => reply(input.message.text),
    });
  return { sent, send };
}

describe("startTurnsInMode", () => {
  it("saves each new permission pick on the thread before queueing its message", async () => {
    const { sent, send } = setupTurns();
    await send("approval-required", "A");
    await send("full-access", "B");
    await send("full-access", "/compact", "C");

    expect(sent).toEqual(["approval-required", "A", "full-access", "B", "/compact", "C"]);
  });

  it("sends nothing when the permission change is refused", async () => {
    const { sent, send } = setupTurns({ refuses: "approval-required" });

    expect(await send("approval-required", "A")).toBe(failure);
    expect(sent).toEqual(["approval-required"]);
  });

  it("keeps the message when the compaction before it fails", async () => {
    const { sent, send } = setupTurns({ refuses: "/compact" });

    expect(await send("full-access", "/compact", "A")).toBe(failure);
    expect(sent).toEqual(["/compact"]);
  });
});
