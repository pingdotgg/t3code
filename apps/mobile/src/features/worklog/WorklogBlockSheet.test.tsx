import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { mergeEnvironmentWorklogs } from "@t3tools/client-runtime/state/worklog";
import { EnvironmentId, type AgentWorklogEntry } from "@t3tools/contracts";

const state = vi.hoisted(() => ({
  view: null as ReturnType<typeof mergeEnvironmentWorklogs> | null,
  dispatch: vi.fn(),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ dispatch: state.dispatch }),
  StackActions: {
    replace: (name: string, params: unknown) => ({ type: "REPLACE", payload: { name, params } }),
  },
}));
vi.mock("react-native", () => ({
  View: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  ScrollView: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: React.PropsWithChildren) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
vi.mock("./useWorklogDay", () => ({ useWorklogDay: () => ({ view: state.view }) }));
import { WorklogBlockSheet } from "./WorklogBlockSheet";

it("opens a backfilled block in the queried connection on Mobile", () => {
  state.dispatch.mockReset();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const entry = {
    id: "shared",
    source: "t3_run",
    environmentId: "env-b",
    projectId: null,
    threadId: "shared-thread",
    runId: "shared-run",
    threadRole: "standard",
    provider: "codex",
    title: "Backfilled",
    status: "completed",
    startedAt: "2026-12-03T13:00:00.000Z",
    endedAt: "2026-12-03T13:30:00.000Z",
    durationMs: 1800000,
    turnCount: 1,
    stats: {
      changedFilesCount: 0,
      commandsCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      estimatedCostUsd: 0,
    },
  } as AgentWorklogEntry;
  state.view = mergeEnvironmentWorklogs({
    entriesByEnvironment: [{ environmentId: EnvironmentId.make("env-a"), entries: [entry] }],
    timeZone: "UTC",
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <WorklogBlockSheet
          route={{ params: { anchorMs: 0, blockId: state.view!.blocks[0]!.id } }}
        />,
      ),
    );
    act(() => container.querySelector("button")!.click());
    expect(state.dispatch).toHaveBeenCalledWith({
      type: "REPLACE",
      payload: { name: "Thread", params: { environmentId: "env-a", threadId: "shared-thread" } },
    });
  } finally {
    act(() => root.unmount());
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  }
});
