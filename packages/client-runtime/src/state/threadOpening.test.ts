import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import { v2Projection, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { SYNCING_SHOW_DELAY_MS } from "./steadyShells.ts";
import { createThreadOpeningHoldAtom } from "./threadOpening.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const ref = { environmentId: EnvironmentId.make("environment"), threadId: v2ThreadShell.id };
const LEFT_AT = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const GAINED_AT = DateTime.makeUnsafe("2026-01-01T00:01:00.000Z");

const threadAt = (
  updatedAt: DateTime.Utc,
  status: EnvironmentThreadState["status"] = "live",
): EnvironmentThreadState => ({
  ...EMPTY_ENVIRONMENT_THREAD_STATE,
  status,
  data: Option.some({ ...v2Projection, updatedAt }),
});

function reopen(shellUpdatedAt: DateTime.Utc) {
  const state = Atom.make(threadAt(LEFT_AT)).pipe(Atom.keepAlive);
  const shell = presentThreadShell(ref.environmentId, {
    ...v2ThreadShell,
    updatedAt: shellUpdatedAt,
  });
  const holdAtom = createThreadOpeningHoldAtom({
    stateAtom: () => state,
    threadShellAtom: () => Atom.make(shell),
  })(ref);
  const registry = AtomRegistry.make();
  registry.mount(holdAtom);
  return {
    held: () => registry.get(holdAtom),
    publish: (next: EnvironmentThreadState) => registry.set(state, next),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

it("holds a reopened thread's old end until its new messages land, then never again", () => {
  using thread = reopen(GAINED_AT);
  expect(thread.held()).toBe(true);
  // The stream first publishes the kept messages again.
  thread.publish(threadAt(LEFT_AT));
  thread.publish(threadAt(LEFT_AT, "synchronizing"));
  expect(thread.held()).toBe(true);
  thread.publish(threadAt(GAINED_AT));
  expect(thread.held()).toBe(false);
  thread.publish(threadAt(LEFT_AT));
  expect(thread.held()).toBe(false);
});

it("shows the kept messages when nothing is new, the host is lost or it answers late", () => {
  using unchanged = reopen(LEFT_AT);
  expect(unchanged.held()).toBe(false);

  using disconnected = reopen(GAINED_AT);
  disconnected.publish(threadAt(LEFT_AT, "cached"));
  expect(disconnected.held()).toBe(false);

  using slow = reopen(GAINED_AT);
  vi.advanceTimersByTime(SYNCING_SHOW_DELAY_MS);
  expect(slow.held()).toBe(false);
});
