import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useRouterState } from "@tanstack/react-router";
import { useLayoutEffect, useRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { useTimelineRewind } from "./useTimelineRewind";

const mocks = vi.hoisted(() => ({
  waitForThreadShell: vi.fn<(threadRef: ScopedThreadRef) => Promise<boolean>>(),
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  waitForThreadShell: mocks.waitForThreadShell,
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success" }),
}));

const environmentId = EnvironmentId.make("fork-environment");
const sourceThreadId = ThreadId.make("source");
const otherThreadId = ThreadId.make("other");
const sourcePath = `/${environmentId}/${sourceThreadId}`;
const otherPath = `/${environmentId}/${otherThreadId}`;

function ForkButton({ onFinished }: { onFinished: () => void }) {
  // Like ChatView, the rendered thread follows the committed match, not a pending navigation.
  const pathname = useRouterState({
    select: (state) => (state.resolvedLocation ?? state.location).pathname,
  });
  const routeThreadRef = {
    environmentId,
    threadId: pathname === sourcePath ? sourceThreadId : otherThreadId,
  };
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(routeThreadKey);
  useLayoutEffect(() => {
    currentRouteThreadKeyRef.current = routeThreadKey;
    return () => {
      currentRouteThreadKeyRef.current = null;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- mirrors ChatView: publishes the committed route thread key for async handlers
  }, [routeThreadKey]);
  const { onForkFromRunStable } = useTimelineRewind({
    environmentId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread: makeThreadFixture({ ...routeThreadRef, title: "Source chat" }),
    serverProjection: null,
    timelineMessages: [],
    phase: "ready",
    isSendBusy: false,
    isRevertingCheckpoint: false,
    supportsConversationRollback: true,
    activeEnvironmentUnavailable: false,
    activeEnvironmentUnavailableLabel: null,
    promptRef: { current: "" },
    composerRef: { current: null },
    composerDraftTarget: routeThreadRef,
    setThreadError: () => {},
  });
  return (
    <button
      type="button"
      onClick={() =>
        void onForkFromRunStable({ sourceThreadId, runId: RunId.make("reply") }).then(onFinished)
      }
    >
      Fork from this response
    </button>
  );
}

it("stays in the chat the user is opening when a response fork syncs first", async () => {
  const otherLoaded = Promise.withResolvers<void>();
  const waitingForShell = Promise.withResolvers<void>();
  const shellReady = Promise.withResolvers<boolean>();
  const finished = Promise.withResolvers<void>();
  mocks.waitForThreadShell.mockImplementation(() => {
    waitingForShell.resolve();
    return shellReady.promise;
  });
  await using screen = await render(<ForkButton onFinished={finished.resolve} />, {
    router: sourcePath,
  });
  const router = screen.router!;
  router.routeTree.update({
    loader: ({ location }: { location: { pathname: string } }) =>
      location.pathname === otherPath ? otherLoaded.promise : undefined,
  });
  await screen.getByRole("button", { name: "Fork from this response" }).click();
  await waitingForShell.promise;
  const opening = router.navigate({ to: otherPath });

  await act(() => shellReady.resolve(true));
  await finished.promise;
  await act(async () => {
    otherLoaded.resolve();
    await opening;
  });

  expect(router.state.location.pathname).toBe(otherPath);
});

it("opens the response fork when the user stays in its source chat", async () => {
  const finished = Promise.withResolvers<void>();
  mocks.waitForThreadShell.mockResolvedValue(true);
  await using screen = await render(<ForkButton onFinished={finished.resolve} />, {
    router: sourcePath,
  });
  await screen.getByRole("button", { name: "Fork from this response" }).click();
  await finished.promise;

  const [forkRef] = mocks.waitForThreadShell.mock.lastCall!;
  expect(screen.router!.state.location.pathname).toBe(
    `/${forkRef.environmentId}/${forkRef.threadId}`,
  );
});
