import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  visitRun: vi.fn(),
  childThreadInputsAtom: vi.fn(),
}));

const shellKey = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: ((ref: ScopedThreadRef) => shellAtom(shellKey(ref))) as never,
      childThreadInputsAtom: mocks.childThreadInputsAtom,
    },
    threadEnvironment: {
      ...actual.threadEnvironment,
      visit: { label: "visit", run: mocks.visitRun } as never,
    },
  };
});

import { ThreadVisitWatermark } from "./ThreadVisitWatermark";

// Kept alive so a shell set before its tracker mounts is still there when it does.
const shellAtom = Atom.family((_key: string) => Atom.make<unknown>(null).pipe(Atom.keepAlive));

const NOW = Date.parse("2026-01-04T00:00:00.000Z");
const ENVIRONMENT = EnvironmentId.make("environment-visit-watermark");

function setShell(ref: ScopedThreadRef, updatedAt: string, pendingSubagentRequest?: "approval") {
  appAtomRegistry.set(shellAtom(shellKey(ref)), {
    environmentId: ref.environmentId,
    id: ref.threadId,
    updatedAt,
    pendingSubagentRequest,
    lastVisitedAt: "2026-01-01T00:00:00.000Z",
    latestRun: null,
  });
}

function visitedThreadIds() {
  return mocks.visitRun.mock.calls.map(
    ([, input]) => (input as { input: { threadId: string } }).input.threadId,
  );
}

it("does not mark a run that finishes in a background or idle window as seen", async () => {
  mocks.visitRun.mockReset();
  mocks.visitRun.mockReturnValue(Effect.void);
  const threadC: ScopedThreadRef = { environmentId: ENVIRONMENT, threadId: ThreadId.make("c") };
  setShell(threadC, "2026-01-02T00:00:00.000Z");
  let focused = true;
  let visibility: DocumentVisibilityState = "visible";
  using _focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  using _visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockImplementation(() => visibility);
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  window.dispatchEvent(new Event("focus"));

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadVisitWatermark threadRef={threadC} />
    </AppAtomRegistryProvider>,
  );
  expect(visitedThreadIds()).toEqual(["c"]);

  // The user switches to another app while the run is still working.
  focused = false;
  visibility = "hidden";
  window.dispatchEvent(new Event("blur"));
  document.dispatchEvent(new Event("visibilitychange"));

  const completedAt = "2026-01-03T00:00:00.000Z";
  appAtomRegistry.set(shellAtom(shellKey(threadC)), {
    environmentId: threadC.environmentId,
    id: threadC.threadId,
    updatedAt: completedAt,
    lastVisitedAt: "2026-01-02T00:00:00.000Z",
    latestRun: { completedAt },
  });
  vi.advanceTimersByTime(60_000);

  expect(visitedThreadIds()).toEqual(["c"]);

  focused = true;
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));

  expect(visitedThreadIds()).toEqual(["c", "c"]);

  vi.advanceTimersByTime(121_000);
  setShell(threadC, "2026-01-04T00:00:00.000Z");
  expect(visitedThreadIds()).toEqual(["c", "c"]);
  window.dispatchEvent(new Event("pointermove"));
  expect(visitedThreadIds()).toEqual(["c", "c", "c"]);

  const child = { environmentId: ENVIRONMENT, threadId: ThreadId.make("child") };
  const approvalAt = "2026-01-04T00:00:01.000Z";
  setShell(child, approvalAt);
  mocks.childThreadInputsAtom.mockReturnValue(
    Atom.make([{ environmentId: ENVIRONMENT, id: child.threadId }]),
  );
  setShell(threadC, "2026-01-04T00:00:00.000Z", "approval");
  expect(mocks.visitRun.mock.calls.at(-1)?.[1].input).toEqual({
    threadId: "c",
    visitedAt: approvalAt,
  });

  const questionAt = "2026-01-04T00:00:02.000Z";
  appAtomRegistry.set(shellAtom(shellKey(threadC)), {
    environmentId: ENVIRONMENT,
    id: threadC.threadId,
    updatedAt: questionAt,
    lastVisitedAt: approvalAt,
    hasPendingApprovals: true,
    source: { pendingRuntimeRequest: { createdAt: DateTime.makeUnsafe(approvalAt) } },
    pendingUserInputAt: questionAt,
  });
  expect(mocks.visitRun.mock.calls.at(-1)?.[1].input.visitedAt).toBe(questionAt);
});
