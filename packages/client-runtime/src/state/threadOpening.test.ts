import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentThreadShell } from "./models.ts";
import { v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { createThreadCatchingUpAtom } from "./threadOpening.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

const ref = { environmentId: EnvironmentId.make("environment"), threadId: v2ThreadId };

function open(listed: { readonly runId: string; readonly seconds: number }) {
  const run = { id: RunId.make("kept"), completedAt: v2Projection.updatedAt };
  const kept: EnvironmentThreadState = {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    sequence: 7,
    data: Option.some({
      ...v2Projection,
      runs: [run],
    } as unknown as OrchestrationV2ThreadProjection),
  };
  const state = Atom.make(kept);
  const row = Atom.make<Pick<EnvironmentThreadShell, "latestRun" | "updatedAt"> | null>({
    updatedAt: DateTime.formatIso(DateTime.add(v2Projection.updatedAt, listed)),
    latestRun: {
      runId: RunId.make(listed.runId),
      status: "completed",
      requestedAt: null,
      startedAt: null,
      completedAt: null,
    } as EnvironmentThreadShell["latestRun"],
  });
  const registry = AtomRegistry.make();
  const catchingUp = createThreadCatchingUpAtom({
    stateAtom: () => state,
    threadShellAtom: () => row,
  })(ref);
  registry.mount(catchingUp);
  return {
    catchingUp: () => registry.get(catchingUp),
    receive: (sequence: number) => registry.set(state, { ...kept, sequence }),
  };
}

describe("createThreadCatchingUpAtom", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("holds a thread that missed a run until its catch-up lands (#67330)", () => {
    const thread = open({ runId: "missed", seconds: 1 });
    vi.advanceTimersByTime(900);
    expect(thread.catchingUp()).toBe(true);
    thread.receive(8);
    expect(thread.catchingUp()).toBe(false);
  });

  it("shows the kept messages when the catch-up does not come", () => {
    const thread = open({ runId: "missed", seconds: 1 });
    vi.advanceTimersByTime(1_500);
    expect(thread.catchingUp()).toBe(false);
  });

  it("never holds a thread that only gained a newer title", () => {
    expect(open({ runId: "kept", seconds: 1 }).catchingUp()).toBe(false);
    expect(open({ runId: "kept", seconds: 0 }).catchingUp()).toBe(false);
  });
});
