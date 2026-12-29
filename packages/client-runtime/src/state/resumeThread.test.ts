import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentShellState } from "./environmentShells.ts";
import type { RpcSession } from "../rpc/session.ts";

import {
  createThreadRuntimeModeSync,
  resumeThread,
  runtimeModePickReleaseOutcome,
} from "./resumeThread.ts";

const runId = RunId.make("run-limited");
const failure = AsyncResult.failure(Cause.fail(new Error("not connected")));

describe("createThreadRuntimeModeSync", () => {
  function harness(options?: { readonly omitReceipt?: boolean }) {
    const log: Array<string> = [];
    const sequences: Array<number> = [];
    // What the client's snapshot shows; the server's acknowledgements can run ahead of it.
    const session = {} as RpcSession;
    const snapshot: {
      runtimeMode: RuntimeMode;
      sequence: number;
      commandHistory?: EnvironmentShellState["commandHistory"];
    } = { runtimeMode: "approval-required", sequence: 1 };
    const replaceHistory = () => {
      snapshot.sequence = 0;
      snapshot.commandHistory = {
        rewind: { generation: 1, session, bootstrap: false },
        synchronizedSession: session,
      };
    };
    const saveReplies: Array<() => void> = [];
    const saveStarted: Array<() => void> = [];
    const waitForSave = () =>
      saveReplies.length > 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => saveStarted.push(resolve));
    let serverSequence = snapshot.sequence;
    const sendWith = createThreadRuntimeModeSync();
    const send = (name: string, runtimeMode: RuntimeMode | undefined, saveFails = false) =>
      sendWith({
        thread: { environmentId: EnvironmentId.make("env"), id: ThreadId.make("thread") },
        runtimeMode,
        current: () => snapshot,
        setRuntimeMode: async (mode) => {
          log.push(`save ${mode}`);
          if (saveFails) return AsyncResult.failure(Cause.fail(new Error("not connected")));
          const dispatched = { session, history: snapshot.commandHistory };
          await new Promise<void>((resolve) => {
            saveReplies.push(resolve);
            saveStarted.shift()?.();
          });
          return AsyncResult.success({
            sequence: ++serverSequence,
            dispatched: options?.omitReceipt ? undefined : dispatched,
          });
        },
        run: async (mode, sequence) => {
          sequences.push(sequence);
          log.push(`${name} ${mode}`);
          return AsyncResult.success(undefined);
        },
      });
    return { log, sequences, snapshot, saveReplies, waitForSave, send, replaceHistory };
  }

  it("reports the acknowledged sequence until the snapshot catches up", async () => {
    const { sequences, snapshot, saveReplies, waitForSave, send } = harness();
    const first = send("a", "full-access");
    await waitForSave();
    saveReplies.shift()?.();
    await first;
    await send("b", "full-access");
    snapshot.sequence = 5;
    snapshot.runtimeMode = "approval-required";
    await send("c", undefined);
    expect(sequences).toEqual([2, 2, 5]);
  });

  it("requires a fresh acknowledgement after authoritative history replacement", async () => {
    const { log, saveReplies, waitForSave, send, replaceHistory } = harness();
    const first = send("a", "full-access");
    await waitForSave();
    saveReplies.shift()?.();
    await first;

    replaceHistory();
    const result = await send("b", "full-access", true);
    expect(result._tag).toBe("Failure");
    expect(log).toEqual(["save full-access", "a full-access", "save full-access"]);
  });

  it("does not dispatch a message if its permission save lost its history", async () => {
    const { log, saveReplies, waitForSave, send, replaceHistory } = harness();
    const first = send("a", "full-access");
    await waitForSave();
    replaceHistory();
    saveReplies.shift()?.();
    expect((await first)._tag).toBe("Failure");
    expect(log).toEqual(["save full-access"]);
  });

  it("keeps the message unsent if an authoritative update superseded the save", async () => {
    const { log, snapshot, saveReplies, waitForSave, send } = harness();
    const first = send("a", "full-access");
    await waitForSave();
    snapshot.sequence = 3;
    saveReplies.shift()?.();
    expect((await first)._tag).toBe("Failure");
    expect(log).toEqual(["save full-access"]);
  });

  it("keeps the message unsent when the save is missing its dispatch receipt", async () => {
    const { log, saveReplies, waitForSave, send } = harness({ omitReceipt: true });
    const first = send("a", "full-access");
    await waitForSave();
    saveReplies.shift()?.();
    expect((await first)._tag).toBe("Failure");
    expect(log).toEqual(["save full-access"]);
  });

  it("does not send when the server rejects the permission change", async () => {
    const { log, send } = harness();
    const result = await send("a", "full-access", true);

    expect(result).toEqual(failure);
    expect(log).toEqual(["save full-access"]);
  });

  it("saves an overlapping send's pick against the mode the earlier send saved", async () => {
    const { log, saveReplies, waitForSave, send } = harness();
    const first = send("a", "full-access");
    const second = send("b", "approval-required");
    await Promise.resolve();
    expect(log).toEqual(["save full-access"]);

    saveReplies.shift()?.();
    await first;
    await waitForSave();
    saveReplies.shift()?.();
    await second;

    expect(log).toEqual([
      "save full-access",
      "a full-access",
      "save approval-required",
      "b approval-required",
    ]);
  });

  it("keeps a newer mode from another client when a send has no pick", async () => {
    const { log, snapshot, saveReplies, waitForSave, send } = harness();
    const first = send("a", "full-access");
    await waitForSave();
    saveReplies.shift()?.();
    await first;
    // Another client downgraded the thread after the save, and the snapshot caught up.
    snapshot.sequence = 5;
    snapshot.runtimeMode = "approval-required";
    await send("b", undefined);

    expect(log).toEqual(["save full-access", "a full-access", "b approval-required"]);
  });
});

describe("runtimeModePickReleaseOutcome", () => {
  const mode = "approval-required" as const;
  const base = {
    current: { runtimeMode: mode, runtimeModePickId: "pick-1" },
    saved: { runtimeMode: mode, runtimeModePickId: "pick-1" },
    shellLive: true,
    snapshotSequence: 10,
    pendingThread: false,
    threadRuntimeMode: mode,
    acknowledgedSequence: 9,
  } as const;

  it("leaves a newer pick intact even when its value is identical", () => {
    expect(
      runtimeModePickReleaseOutcome({
        ...base,
        current: { runtimeMode: mode, runtimeModePickId: "pick-2" },
      }),
    ).toBe("superseded");
  });

  it("releases the recovered creation's owned pick once the existing thread is authoritative", () => {
    expect(
      runtimeModePickReleaseOutcome({
        ...base,
        threadRuntimeMode: "full-access",
        acknowledgedSequence: undefined,
      }),
    ).toBe("saved");
  });

  it("keeps an acknowledged existing-thread save pending until its sequence is observed", () => {
    expect(
      runtimeModePickReleaseOutcome({
        ...base,
        snapshotSequence: 8,
      }),
    ).toBe("pending");
  });

  it("reconciles an obsolete creation acknowledgement against the live thread", () => {
    const session = {} as RpcSession;
    const history = { rewind: { generation: 2, session, bootstrap: false } };
    const input = {
      ...base,
      createdThread: true,
      snapshotSequence: 8,
      dispatched: { session, history: undefined },
      commandHistory: history,
    };
    expect(runtimeModePickReleaseOutcome({ ...input, shellLive: false })).toBe("pending");
    expect(runtimeModePickReleaseOutcome({ ...input, threadRuntimeMode: undefined })).toBe(
      "pending",
    );
    expect(runtimeModePickReleaseOutcome({ ...input, threadRuntimeMode: "full-access" })).toBe(
      "saved",
    );
  });

  it("stops waiting for obsolete acknowledgements without consuming the current pick", () => {
    const session = {} as RpcSession;
    expect(
      runtimeModePickReleaseOutcome({
        ...base,
        snapshotSequence: 8,
        dispatched: { session, history: undefined },
        commandHistory: { rewind: { generation: 2, session, bootstrap: false } },
      }),
    ).toBe("invalidated");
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
