import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Slot, state } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  state: {
    launches: [] as ReadonlyArray<{ environmentId: string; id: string; title: string }>,
    subagents: undefined as
      | ReadonlyArray<{ remoteChild?: { environmentId: string; threadId: string } }>
      | undefined,
    open: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: Slot,
  View: Slot,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (_atom: unknown, select: (thread: unknown) => unknown) =>
    select({ projection: { subagents: state.subagents } }),
}));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../state/entities", () => ({ useDelegatedThreadShells: () => state.launches }));
vi.mock("../../state/threads", () => ({ environmentThreadDetails: { threadAtom: () => ({}) } }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThread: () => state.open }));

import { ThreadLinkedLaunchesRow } from "./ThreadLinkedLaunchesRow";

it("opens a thread launched on a linked environment that the parent has no task for", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const launch = { environmentId: "remote-env", id: "remote-launch", title: "Remote launch" };
  const task = { environmentId: "remote-env", id: "remote-task", title: "Remote task" };
  state.launches = [launch, task];
  state.subagents = [{ remoteChild: { environmentId: task.environmentId, threadId: task.id } }];
  const container = document.createElement("div");
  const root = createRoot(container);
  const row = (
    <ThreadLinkedLaunchesRow
      environmentId={EnvironmentId.make("local-env")}
      threadId={ThreadId.make("parent")}
    />
  );
  await act(async () => root.render(row));

  // The parent's feed already lists its task, so only the bare launch appears here.
  const buttons = [...container.querySelectorAll("button")];
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "Open Remote launch",
  ]);
  await act(async () => buttons[0]!.click());
  expect(state.open).toHaveBeenCalledWith({
    environmentId: launch.environmentId,
    threadId: launch.id,
  });
  await act(async () => root.unmount());
});
