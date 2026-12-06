import "~/index.css";
import type { ContextAgentAttention } from "@t3tools/contracts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("environment");

const state = vi.hoisted(() => ({
  toasts: [] as Array<{
    readonly title: string;
    readonly description: string;
    readonly actionProps: { readonly onClick: () => void };
  }>,
  inApp: true,
}));

const attentionAtom = Atom.make<AsyncResult.AsyncResult<ContextAgentAttention>>(
  AsyncResult.initial(),
).pipe(Atom.keepAlive);

vi.mock(import("../../state/contextAgentBoard"), () => ({
  contextAgentBoardEnvironment: { attention: (() => attentionAtom) as never } as never,
}));
vi.mock(import("../../state/presentation"), () => ({
  environmentSummaries: {
    environmentIdsAtom: Atom.make([EnvironmentId.make("environment")]),
  } as never,
}));
vi.mock(import("../../state/threads"), () => ({
  environmentThreadShells: {
    hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
  } as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  getClientSettings: (() => ({
    notificationMode: "off",
    inAppNotificationsEnabled: state.inApp,
  })) as never,
  subscribeClientSettings: () => () => {},
}));
vi.mock(import("../ui/toast"), async (original) => ({
  ...(await original()),
  toastManager: {
    add: (toast: (typeof state.toasts)[number]) => {
      state.toasts.push(toast);
      return "toast";
    },
    close: () => {},
  } as never,
}));

import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { startContextAgentGoalNotifications } from "./goalNotifications";

const attention = (key: string, reason: ContextAgentAttention["reason"]) => ({
  threadId: ThreadId.make("thread"),
  threadTitle: "Ship the parser",
  reason,
  key,
});

/** The notifications running in a focused window, stopped when the test's `using` ends. */
function startInFocusedWindow() {
  state.toasts = [];
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const registry = AtomRegistry.make();
  const navigate = vi.fn(() => Promise.resolve());
  const stop = startContextAgentGoalNotifications(registry, { navigate } as never);
  return {
    registry,
    navigate,
    [Symbol.dispose]: () => {
      stop();
      focus.mockRestore();
    },
  };
}

it("tells each new wait of a Goal once, and opens the thread's board from the toast", () => {
  using app = startInFocusedWindow();
  const { registry, navigate } = app;

  registry.set(attentionAtom, AsyncResult.success(attention("decision:r1", "decision")));
  expect(state.toasts.map((toast) => [toast.title, toast.description])).toEqual([
    ["Decision needed", "Ship the parser"],
  ]);
  // The subscription reads its last value again after a reconnect: nothing new is told.
  registry.set(attentionAtom, AsyncResult.success(attention("decision:r1", "decision")));
  registry.set(attentionAtom, AsyncResult.success(attention("goal:goal-1:failed", "failed")));
  expect(state.toasts.map((toast) => toast.title)).toEqual(["Decision needed", "Goal failed"]);

  state.toasts[0]?.actionProps.onClick();
  expect(navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId, threadId: "thread" },
  });
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, {
      environmentId,
      threadId: ThreadId.make("thread"),
    }),
  ).toEqual({ id: "context-agent:board", kind: "context-agent" });
});
