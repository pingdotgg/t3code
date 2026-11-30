import { expect, it } from "@effect/vitest";
import type { WorkflowBeat } from "@t3tools/client-runtime/workflows";
import type { WorkflowRun, WorkflowRunDetail } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

import { BeatCard } from "./WorkflowStepCard";
import { WorkflowStepSheet } from "./WorkflowStepSheet";

const screenState = vi.hoisted(() => ({
  detail: null as WorkflowRunDetail | null,
  dispatch: vi.fn(),
}));

vi.mock("react-native", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Platform: { OS: "ios" },
    Pressable: Container,
    Text: Container,
    View: Container,
    ScrollView: Container,
  };
});
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: () => undefined }));
vi.mock("../../components/RelativeTime", () => ({
  RelativeTime: (props: { readonly timestamp: string }) => <time>{props.timestamp}</time>,
}));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/peerLinks", () => ({ useLinkedEnvironments: () => new Map() }));
vi.mock("../threads/useOpenLinkedThread", () => ({ useOpenLinkedThreadRead: () => undefined }));

vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ dispatch: screenState.dispatch }),
  StackActions: { replace: (name: string, params: unknown) => ({ name, params }) },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../state/session", () => ({ useEnvironmentSessionId: () => null }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    workflowsLive: () => "live",
    workflowRun: ({ input }: { input: { includeRelatedRuns?: true } }) =>
      input.includeRelatedRuns ? "relatedDetail" : "detail",
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (source: string) => ({
    data:
      source === "live"
        ? { workflows: [], runs: [], questions: [] }
        : source === "relatedDetail"
          ? screenState.detail
          : { ...screenState.detail, relatedRuns: undefined },
    error: null,
  }),
}));

const asked = (result: WorkflowBeat["result"]): WorkflowBeat => ({
  kind: "ask",
  name: "wanted",
  status: "completed",
  attempts: 1,
  detail: null,
  result,
  said: null,
  ahead: undefined,
  startMs: 0,
  endMs: 1000,
  thread: null,
  childRun: null,
  parallel: false,
});

it("shows who answered a question and when", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const card = (result: WorkflowBeat["result"], sessionId: string | null = "this-phone") =>
    act(() =>
      root.render(
        <BeatCard
          beat={asked(result)}
          sessionId={sessionId}
          onOpenThread={null}
          onOpenRun={() => {}}
        />,
      ),
    );
  try {
    card({
      choice: "No",
      answeredBy: "t3 workflow signal",
      answeredAt: "2026-11-24T10:00:00.000Z",
    });
    expect(container.textContent).toContain("Answered No");
    expect(container.textContent).toContain("by t3 workflow signal, 2026-11-24T10:00:00.000Z");
    // This phone's own answer is yours; another phone the server names the same is not.
    const fromPhone = {
      choice: "No",
      answeredBy: "T3 Code Mobile",
      answeredAt: "2026-11-24T10:00:00.000Z",
    };
    card({ ...fromPhone, answeredBySession: "this-phone" });
    expect(container.textContent).toContain("by you, 2026-11-24T10:00:00.000Z");
    expect(container.textContent).not.toContain("T3 Code Mobile");
    card({ ...fromPhone, answeredBySession: "another-phone" });
    expect(container.textContent).toContain("by T3 Code Mobile, 2026-11-24T10:00:00.000Z");
    // An answer kept before answers recorded a session names who gave it, as before.
    card(fromPhone);
    expect(container.textContent).toContain("by T3 Code Mobile, 2026-11-24T10:00:00.000Z");
    // An answer kept before answers recorded this says nothing about it.
    card({ choice: "No" });
    expect(container.textContent).not.toContain("2026");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("opens the invoked run from a historical step sheet", () => {
  const startedAt = "2026-11-24T10:00:00.000Z";
  const endedAt = "2026-11-24T10:01:00.000Z";
  const parent: WorkflowRun = {
    runId: "older",
    workflow: "release",
    title: "Older release",
    version: 1,
    status: "completed",
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt,
    updatedAt: endedAt,
    endedAt,
  };
  screenState.detail = {
    run: parent,
    steps: [
      {
        name: "check",
        kind: "wait",
        status: "completed",
        attempts: 1,
        detail: null,
        threadId: null,
        environmentId: null,
        result: null,
        said: null,
        startedAt,
        endedAt,
      },
    ],
    references: [],
    relatedRuns: [
      {
        ...parent,
        runId: "child",
        title: "Check release artifacts",
        parentRunId: parent.runId,
        parentStep: "check",
      },
    ],
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <WorkflowStepSheet
          route={{ params: { environmentId: "phone", runId: parent.runId, step: "check" } }}
        />,
      ),
    );
    expect(container.textContent).toContain("Check release artifacts");
    const open = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Open run",
    );
    expect(open).toBeDefined();
    act(() => open?.click());
    expect(screenState.dispatch).toHaveBeenCalledWith({
      name: "WorkflowRun",
      params: { environmentId: "phone", runId: "child" },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    screenState.detail = null;
  }
});
