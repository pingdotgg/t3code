import { deriveThreadActiveSteps } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { NodeId, PlanId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ActiveTaskSteps } from "./ActiveTaskSteps";

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel: string;
    accessibilityState: { expanded: boolean };
    onPress: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      aria-expanded={props.accessibilityState.expanded}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

const run = RunId.make("run");
const nextRun = RunId.make("next");
const thread = ThreadId.make("thread");
const started = DateTime.makeUnsafe("2026-11-29T00:00:00Z");
const inspect = { id: "1", text: "Inspect", status: "running" } as const;
const verify = { id: "2", text: "Verify", status: "pending" } as const;
const first = {
  kind: "todo_list",
  id: PlanId.make("plan"),
  nodeId: NodeId.make("node"),
  status: "active",
  runId: run,
  threadId: thread,
  steps: [inspect, verify],
} as const;
const updated = {
  ...first,
  steps: [
    { ...inspect, status: "completed" },
    { ...verify, status: "running" },
  ],
} as const;
const cleared = { ...first, id: PlanId.make("clear"), runId: nextRun, steps: [] } as const;

function Fixture({
  items,
  activeRun = run,
  selectedThread = thread,
  newerStarted = false,
}: {
  items: ReadonlyArray<typeof first | typeof updated | typeof cleared>;
  activeRun?: RunId | null;
  selectedThread?: ThreadId;
  newerStarted?: boolean;
}) {
  const progress = deriveThreadActiveSteps(
    {
      thread: { id: selectedThread },
      plans: items,
      runs: [
        { id: run, ordinal: 1, startedAt: started },
        { id: nextRun, ordinal: 2, startedAt: newerStarted ? started : null },
      ],
      visibleTurnItems: [],
    },
    activeRun,
  );
  return progress ? <ActiveTaskSteps key={progress.id} progress={progress} /> : null;
}

it("renders native progress, resyncs a snapshot, and hides cleared or foreign progress", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const button = () => container.querySelector("button");
  try {
    act(() => root.render(<Fixture items={[]} />));
    expect(button()).toBeNull();
    act(() => root.render(<Fixture items={[first]} />));
    expect(button()?.getAttribute("aria-label")).toBe("Step 1 of 2: Inspect");
    act(() => button()?.click());
    expect(button()?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("VerifyPending");
    act(() => root.render(<Fixture items={[updated]} />));
    expect(button()?.getAttribute("aria-label")).toBe("Step 2 of 2: Verify");
    expect(container.textContent).toContain("InspectCompleted");
    act(() => button()?.click());
    expect(button()?.getAttribute("aria-expanded")).toBe("false");
    act(() => root.render(<Fixture items={[updated]} activeRun={null} newerStarted />));
    expect(button()).toBeNull();
    act(() => root.render(<Fixture items={[updated]} activeRun={nextRun} />));
    expect(button()).toBeNull();
    act(() =>
      root.render(
        <Fixture items={[updated]} activeRun={null} selectedThread={ThreadId.make("foreign")} />,
      ),
    );
    expect(button()).toBeNull();
    act(() => root.render(<Fixture items={[updated]} activeRun={null} />));
    expect(button()?.getAttribute("aria-label")).toBe("Step 2 of 2: Verify");
    expect(button()?.getAttribute("aria-expanded")).toBe("false");
    // An older plan can be in the history payload after the newest plan's clear.
    act(() => root.render(<Fixture items={[cleared, updated]} activeRun={null} />));
    expect(button()).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
