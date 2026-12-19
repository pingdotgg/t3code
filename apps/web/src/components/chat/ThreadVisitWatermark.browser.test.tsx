import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  visitRun: vi.fn(),
}));

const shellKey = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: ((ref: ScopedThreadRef) => shellAtom(shellKey(ref))) as never,
    },
    threadEnvironment: {
      ...actual.threadEnvironment,
      visit: { label: "visit", run: mocks.visitRun } as never,
    },
  };
});

import { HiddenThreadContext } from "./backgroundThread";
import { ThreadVisitWatermark } from "./ThreadVisitWatermark";

// Kept alive so a shell set before its tracker mounts is still there when it does.
const shellAtom = Atom.family((_key: string) => Atom.make<unknown>(null).pipe(Atom.keepAlive));

const NOW = Date.parse("2026-01-04T00:00:00.000Z");
const ENVIRONMENT = EnvironmentId.make("environment-visit-watermark");

function setShell(ref: ScopedThreadRef, updatedAt: string) {
  appAtomRegistry.set(shellAtom(shellKey(ref)), {
    environmentId: ref.environmentId,
    id: ref.threadId,
    updatedAt,
    lastVisitedAt: "2026-01-01T00:00:00.000Z",
    latestRun: null,
  });
}

function visitInputs() {
  return mocks.visitRun.mock.calls.map(
    ([, value]) =>
      (value as { input: { threadId: string; visitedAt: string; opened?: true } }).input,
  );
}

function visitedThreadIds() {
  return visitInputs().map((input) => input.threadId);
}

it("does not mark a run that finishes in a background window as seen", async () => {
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
});

it("does not mark a thread kept out of sight under the bot pane or Settings as seen", async () => {
  mocks.visitRun.mockReset();
  mocks.visitRun.mockReturnValue(Effect.void);
  const threadD: ScopedThreadRef = { environmentId: ENVIRONMENT, threadId: ThreadId.make("d") };
  const shownAt = "2026-01-02T00:00:00.000Z";
  setShell(threadD, shownAt);
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  const page = (hidden: boolean) => (
    <AppAtomRegistryProvider>
      <HiddenThreadContext value={hidden}>
        <ThreadVisitWatermark threadRef={threadD} />
      </HiddenThreadContext>
    </AppAtomRegistryProvider>
  );

  // Settings was open before the page mounted under it: nothing counts until the user sees it.
  await using screen = await render(page(true));
  vi.advanceTimersByTime(60_000);
  expect(visitInputs()).toEqual([]);

  await screen.rerender(page(false));
  expect(visitInputs()).toEqual([{ threadId: "d", visitedAt: shownAt, opened: true }]);

  // The bot pane covers the page while its run fails.
  await screen.rerender(page(true));
  const failedAt = "2026-01-03T00:00:00.000Z";
  appAtomRegistry.set(shellAtom(shellKey(threadD)), {
    environmentId: threadD.environmentId,
    id: threadD.threadId,
    updatedAt: failedAt,
    lastVisitedAt: shownAt,
    latestRun: { completedAt: failedAt },
  });
  vi.advanceTimersByTime(60_000);
  expect(visitInputs()).toHaveLength(1);

  // Closing the pane shows the failure: a visit, not another open.
  await screen.rerender(page(false));
  expect(visitInputs()).toEqual([
    { threadId: "d", visitedAt: shownAt, opened: true },
    { threadId: "d", visitedAt: failedAt },
  ]);
});

it("counts a thread as viewed while any of its views is in sight", async () => {
  mocks.visitRun.mockReset();
  mocks.visitRun.mockReturnValue(Effect.void);
  const threadE: ScopedThreadRef = { environmentId: ENVIRONMENT, threadId: ThreadId.make("e") };
  const shownAt = "2026-01-02T00:00:00.000Z";
  setShell(threadE, shownAt);
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);

  // The covered view reports after the shown one, as a covered screen does when another opens.
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadVisitWatermark threadRef={threadE} />
      <HiddenThreadContext value>
        <ThreadVisitWatermark threadRef={threadE} />
      </HiddenThreadContext>
    </AppAtomRegistryProvider>,
  );
  const doneAt = "2026-01-03T00:00:00.000Z";
  appAtomRegistry.set(shellAtom(shellKey(threadE)), {
    environmentId: threadE.environmentId,
    id: threadE.threadId,
    updatedAt: doneAt,
    lastVisitedAt: shownAt,
    latestRun: { completedAt: doneAt },
  });

  expect(visitInputs()).toEqual([
    { threadId: "e", visitedAt: shownAt, opened: true },
    { threadId: "e", visitedAt: doneAt },
  ]);
});
