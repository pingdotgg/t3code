import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { presentThreadShell } from "./models.ts";
import { v2Projection, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createThreadOpeningHoldAtom, OPENING_HOLD_LIMIT_MS } from "./threadOpening.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const ref = { environmentId: EnvironmentId.make("environment"), threadId: v2ThreadShell.id };
const LEFT_AT = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const GAINED_AT = DateTime.makeUnsafe("2026-01-01T00:01:00.000Z");

const RUN = {
  ...v2Projection.runs[0]!,
  id: RunId.make("kept-run"),
  status: "completed" as const,
  completedAt: LEFT_AT,
};
const KEPT: EnvironmentThreadState = {
  ...EMPTY_ENVIRONMENT_THREAD_STATE,
  status: "live",
  data: Option.some({ ...v2Projection, runs: [RUN], updatedAt: LEFT_AT }),
  sequence: 1,
};

function reopen(
  shell: Partial<typeof v2ThreadShell>,
  kept = KEPT,
  phase: EnvironmentConnectionPhase = "connected",
) {
  const state = Atom.make(kept).pipe(Atom.keepAlive);
  const row = presentThreadShell(ref.environmentId, { ...v2ThreadShell, ...shell });
  const holdAtom = createThreadOpeningHoldAtom({
    stateAtom: () => state,
    threadShellAtom: () => Atom.make(row),
    connectionPhaseAtom: () => Atom.make(phase),
  })(ref);
  const registry = AtomRegistry.make();
  registry.mount(holdAtom);
  return {
    held: () => registry.get(holdAtom),
    publish: (next: Partial<EnvironmentThreadState>) => registry.set(state, { ...kept, ...next }),
    [Symbol.dispose]: () => registry.dispose(),
  };
}
const GAINED_RUN = { latestRunId: RunId.make("gained-run"), updatedAt: GAINED_AT };

it("holds a reopened thread's old end until its catch-up lands, however slow", () => {
  using thread = reopen(GAINED_RUN);
  expect(thread.held()).toBe(true);
  // The stream first publishes the kept messages again.
  thread.publish({});
  vi.advanceTimersByTime(OPENING_HOLD_LIMIT_MS - 1);
  thread.publish({ status: "synchronizing" });
  vi.advanceTimersByTime(OPENING_HOLD_LIMIT_MS);
  expect(thread.held()).toBe(true);
  thread.publish({ sequence: 2 });
  expect(thread.held()).toBe(false);
});

it("holds a thread left while its run was still working", () => {
  const working = { ...RUN, status: "running" as const, completedAt: null };
  using thread = reopen(
    { latestRunId: RUN.id, updatedAt: GAINED_AT },
    { ...KEPT, data: Option.some({ ...v2Projection, runs: [working], updatedAt: LEFT_AT }) },
  );
  expect(thread.held()).toBe(true);
});

it("never keeps a thread hidden without messages on their way", () => {
  using unchanged = reopen({ latestRunId: RUN.id, updatedAt: LEFT_AT });
  expect(unchanged.held()).toBe(false);

  using renamed = reopen({ latestRunId: RUN.id, updatedAt: GAINED_AT });
  expect(renamed.held()).toBe(false);

  using disconnected = reopen(GAINED_RUN);
  disconnected.publish({ status: "cached" });
  expect(disconnected.held()).toBe(false);

  using failedLate = reopen(GAINED_RUN);
  failedLate.publish({ status: "synchronizing" });
  vi.advanceTimersByTime(OPENING_HOLD_LIMIT_MS);
  failedLate.publish({ status: "cached" });
  expect(failedLate.held()).toBe(false);

  // Connecting reads as synchronizing too, before any catch-up has started.
  using connecting = reopen(GAINED_RUN, KEPT, "connecting");
  connecting.publish({ status: "synchronizing" });
  vi.advanceTimersByTime(OPENING_HOLD_LIMIT_MS);
  expect(connecting.held()).toBe(false);

  using silent = reopen(GAINED_RUN);
  vi.advanceTimersByTime(OPENING_HOLD_LIMIT_MS);
  expect(silent.held()).toBe(false);
});
